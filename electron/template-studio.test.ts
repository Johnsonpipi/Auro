import { discoverStudioTools } from './test-support/mcp-discovery';
import { writeNodeCliMockSync } from './test-support/cli-mock';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import type { DeckInspectionResult } from './html-deck-inspector';
import { setUiLocale, uiLocale } from './i18n';
import { PDF_PAGE_IMAGE_JPEG_QUALITY, PDF_PAGE_IMAGE_MAX_EDGE } from './pdf-image';
import {
  buildGeneratingSlideSection,
  buildStandardPageShell,
  checkSampleResidue,
  collectImageSlotIds,
  deleteCustomStylePackage,
  extractLayoutSection,
  extractSlotsFromSections,
  isValidStyleId,
  listStyleCatalogs,
  normalizeTemplateImageSlotIds,
  pickSurfaceColorForPageBg,
  readStyleDetail,
  reconcileDeckChrome,
  reconcileTemplateSections,
  renameCustomStylePackage,
  resolveDeckThemeTokens,
  sanitizeSectionHtml,
  saveCustomStylePackage,
  setCustomStylesRoot,
  slugifyStyleId,
  BUILTIN_STYLE_IDS,
} from './ppt-styles';
import { studioAgentSettings, updateSettings } from './settings';
import {
  buildCliSystemPrompt,
  buildInitialUserContextParts,
  buildTurnModeDirective,
  getActiveStudioAgentTools,
  parseTemplateBatchLayoutsInput,
  runStudioAgent,
  StudioAgentHost,
  TurnRecorder,
} from './studio-agent';
import {
  convertClaudeDesignHtml,
  importHtmlResources,
  ingestDesignSource,
  isClaudeDesignHtml,
  parseTemplateSlashCommand,
  publishableTemplateSlides,
  readHtmlDesignSourcePage,
} from './template-source';
import { StudioProject, StudioSlide } from './types';
import { StudioService } from './studio-service';
import { extractTemplateThemeOverrides, loadStudioProject, renderDeckHtmlFromProject, studioDeckHtmlPath } from './studio-store';

function withTempCustomStylesRoot<T>(fn: (root: string) => Promise<T> | T): Promise<T> | T {
  const dir = mkdtempSync(path.join(tmpdir(), 'aside-custom-styles-'));
  setCustomStylesRoot(dir);
  const cleanup = () => {
    setCustomStylesRoot(null);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const res = fn(dir);
    if (res && typeof (res as Promise<T>).then === 'function') {
      return (res as Promise<T>).finally(cleanup);
    }
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test('parseTemplateSlashCommand strictly requires explicit /template slash commands', () => {
  assert.deepEqual(parseTemplateSlashCommand('/template'), {
    isTemplate: true,
    command: '/template',
    body: '',
  });
  assert.deepEqual(parseTemplateSlashCommand('/template 保留暖纸白和深蓝，去掉右上角 Logo'), {
    isTemplate: true,
    command: '/template',
    body: '保留暖纸白和深蓝，去掉右上角 Logo',
  });
  assert.deepEqual(parseTemplateSlashCommand('/模板 参考这份 PDF 提取 12 个版式'), {
    isTemplate: true,
    command: '/模板',
    body: '参考这份 PDF 提取 12 个版式',
  });
  assert.deepEqual(parseTemplateSlashCommand('/tpl'), {
    isTemplate: true,
    command: '/tpl',
    body: '',
  });
  assert.equal(parseTemplateSlashCommand('/template 提取设计系统').isTemplate, true);

  // Regular prompts without slash command must NEVER accidentally enter template mode
  assert.equal(parseTemplateSlashCommand('帮我把这份文档提取成一个新的 PPT 模板').isTemplate, false);
  assert.equal(parseTemplateSlashCommand('用这个模板做一份 15 分钟售前汇报方案').isTemplate, false);
  assert.equal(parseTemplateSlashCommand('/templates').isTemplate, false);
});

test('convertClaudeDesignHtml & ingestDesignSource normalize .dc.html and extract local assets', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'aside-tpl-src-'));
  try {
    const srcDir = path.join(workDir, 'incoming');
    const srcAssets = path.join(srcDir, 'assets');
    mkdirSync(srcAssets, { recursive: true });
    // Minimal 1x1 PNG
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    writeFileSync(path.join(srcAssets, 'bg-grid.png'), pngBytes);

    const dcHtml = `<helmet><meta charset="utf-8"><title>Demo Deck</title><script src="./image-slot.js"></script></helmet>
<x-import component-from-global-scope="deck-stage" width="1920" height="1080">
  <section data-label="01 封面" style="background:#0F172A;color:#fff">
    <img src="assets/bg-grid.png" alt="">
    <h1>源方案封面标题</h1>
    <x-import component-from-global-scope="image-slot" from="x" id="hero" hint-size="800x600"></x-import>
  </section>
  <section data-label="02 架构" style="background:#F8FAFC">
    <sc-if cond="true"><h2>系统三层架构</h2></sc-if>
  </section>
</x-import>`;

    assert.equal(isClaudeDesignHtml(dcHtml), true);
    const plain = convertClaudeDesignHtml(dcHtml);
    assert.match(plain, /<html lang="zh-CN">/);
    const english = convertClaudeDesignHtml(dcHtml.replace('源方案封面标题', 'Annual report').replace('系统三层架构', 'System architecture'));
    assert.match(english, /<html lang="en">/);
    assert.ok(plain.includes('<deck-stage width="1920" height="1080">'));
    assert.ok(plain.includes('<image-slot id="hero"></image-slot>'));
    assert.equal(plain.includes('<sc-if'), false);

    const dcPath = path.join(srcDir, 'demo.dc.html');
    writeFileSync(dcPath, dcHtml, 'utf8');

    const projDir = path.join(workDir, 'project');
    const deckAssetsDir = path.join(projDir, 'deck', 'assets');
    const source = await ingestDesignSource(dcPath, projDir, deckAssetsDir);
    assert.equal(source.kind, 'html');
    assert.equal(source.isClaudeDesign, true);
    assert.equal(source.pageCount, 2);
    assert.equal(source.extractedAssets?.length, 1);
    assert.ok(existsSync(path.join(projDir, 'deck', source.extractedAssets![0])));

    const page1 = await readHtmlDesignSourcePage(projDir, source, 1);
    assert.equal(page1.totalPages, 2);
    assert.ok(page1.sectionHtml.includes('源方案封面标题'));
    assert.ok(page1.sectionHtml.includes(source.extractedAssets![0]));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('custom style package lifecycle: save, list, shell, semantic chrome reconciliation, rename, delete', () =>
  withTempCustomStylesRoot(() => {
    const shellHtml = `<section data-label="{{PAGE_NUM}} {{TITLE}}" data-layout="auto" style="background:#F4FBF8;color:#0F2A24;position:relative;display:flex;flex-direction:column;padding:60px 90px 96px">
  <div>
    <div style="font-size:24px;color:#0F766E">{{CHAPTER}}</div>
    <h2 style="font-size:48px;color:#0F2A24">{{TITLE}}</h2>
  </div>
  <div style="flex:1;min-height:0"><!-- CONTENT_AREA --></div>
  <div data-studio-role="conclusion-bar" style="padding:16px 24px;background:#CCFBF1">{{CONCLUSION}}</div>
  <div style="position:absolute;left:90px;right:90px;bottom:24px;display:flex;justify-content:space-between">
    <div><div data-studio-role="brand-logo" style="width:28px;height:28px;background:#0F766E"></div><span data-studio-role="brand-name">{{BRAND}}</span> · <span data-studio-role="project-name">{{PROJECT}}</span></div>
    <div data-studio-role="page-fraction">{{PAGE_NUM}} / {{PAGE_TOTAL}}</div>
  </div>
</section>`;

    const coverHtml = `<section data-label="L01 封面" data-layout="cover" style="background:#0F2A24;color:#fff;padding:80px 100px">
  <div data-studio-role="brand-logo" style="width:40px;height:40px;background:#14B8A6"></div>
  <span data-studio-role="brand-name">品牌名称</span>
  <h1>智能运营平台解决方案</h1>
  <image-slot id="hero" shape="rect" fit="cover" placeholder="主视觉" data-prompt="翡翠绿玻璃等轴测"></image-slot>
</section>`;

    const chapterHtml = `<section data-label="L02 章节页" data-layout="chapter" style="background:#0F766E;color:#fff;padding:80px 100px">
  <div data-studio-role="chapter-num">01</div>
  <div data-studio-role="chapter-label">第一章</div>
  <div data-studio-role="chapter-bar" style="display:flex;gap:8px"></div>
  <div data-studio-role="page-num">02</div>
</section>`;

    const created = saveCustomStylePackage({
      styleId: 'custom-emerald-test',
      name: '翡翠绿 · 智算蓝图',
      vibe: '清新专业 · 校园与数据中台',
      suitableFor: '数据治理与智算平台方案',
      accentColor: '#0F766E',
      pageBg: '#F4FBF8',
      palette: ['#0F766E', '#14B8A6', '#CCFBF1', '#F4FBF8'],
      dnaSummary: '浅翡翠底 #F4FBF8 + 翡翠绿主色 #0F766E',
      styleMd: '# 翡翠绿 · 智算蓝图设计规范\n\n主色 #0F766E，底色 #F4FBF8。',
      shellHtml,
      sourceProjectId: 'proj-tpl-01',
      layouts: [
        {
          meta: { id: 'cover', name: '封面', usage: '开篇封面', capacity: '标题≤18字', images: '主视觉' },
          sectionHtml: coverHtml,
        },
        {
          meta: { id: 'chapter', name: '章节页', usage: '章节过渡', capacity: '章名≤14字', images: '无' },
          sectionHtml: chapterHtml,
        },
      ],
    });

    assert.equal(created.id, 'custom-emerald-test');
    assert.equal(created.source, 'custom');
    assert.equal(created.layouts.length, 2);
    assert.equal(isValidStyleId('custom-emerald-test'), true);

    const all = listStyleCatalogs();
    assert.ok(all.some((c) => c.id === 'custom-emerald-test' && c.source === 'custom'));

    const detail = readStyleDetail('custom-emerald-test');
    assert.ok(detail?.styleMd.includes('翡翠绿'));

    // Standard page shell & generating skeleton render cleanly from custom shell.html
    const shell = buildStandardPageShell('custom-emerald-test', 2, 10, {
      brandName: '星海阅读',
      projectName: '教学数据底座',
      chapter: '总体架构',
      title: '四层解耦支撑全校数据协同',
      conclusion: '核心指标提效 40%',
    });
    assert.ok(shell.includes('星海阅读'));
    assert.ok(shell.includes('教学数据底座'));
    assert.ok(shell.includes('03 / 10'));
    assert.ok(shell.includes('<!-- CONTENT_AREA -->'));

    const gen = buildGeneratingSlideSection('custom-emerald-test', 1, 8, {
      chapter: '痛点',
      title: '数据孤岛严重',
      pointsMarkdown: '- 系统割裂\n- 人工汇总',
    });
    assert.ok(gen.includes('data-studio-generating="1"'));
    assert.ok(gen.includes('data-aura-orb="1"'));
    assert.ok(gen.includes('data-label="02 数据孤岛严重"'));

    // Semantic chrome reconciliation updates brand, logo, page numbers, and chapter bar automatically
    const sec1 = extractLayoutSection('custom-emerald-test', 'cover');
    const sec2 = extractLayoutSection('custom-emerald-test', 'chapter');
    const sec3 = extractLayoutSection('custom-emerald-test', 'chapter');
    const rec = reconcileDeckChrome([sec1, sec2, sec3], 'custom-emerald-test', {
      brandName: '星海阅读',
      projectName: '教学数据底座',
      logoAsset: 'assets/my-logo.png',
    });
    assert.ok(rec[0].includes('星海阅读'));
    assert.ok(rec[0].includes('data-studio-logo="1"'));
    assert.ok(rec[0].includes('assets/my-logo.png'));
    assert.ok(rec[2].includes('>02</div>'));
    assert.ok(rec[2].includes('>第二章</div>'));
    assert.ok(rec[2].includes('width:120px;height:8px;background:#0F766E'));

    // Rename & delete
    const renamed = renameCustomStylePackage('custom-emerald-test', '翡翠绿 · 升级版');
    assert.equal(renamed?.name, '翡翠绿 · 升级版');
    assert.equal(deleteCustomStylePackage('custom-emerald-test'), true);
    assert.equal(isValidStyleId('custom-emerald-test'), false);
  }));

test('Template Authoring Agent executes inspect -> spec -> batch layouts -> check (no residue fail) -> publish', async () =>
  withTempCustomStylesRoot(async () => {
    const project: StudioProject = {
      id: 'tpltest01',
      kind: 'template',
      title: '新建自定义模板',
      phase: 'intake',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deckVersion: 0,
      brief: { background: '', notes: '', files: [] },
      designSources: [
        {
          id: 'ds-1',
          kind: 'pdf',
          name: '参考设计稿.pdf',
          relPath: 'design-sources/ds-1.pdf',
          pageCount: 6,
          pagesSummary: [
            { page: 1, title: '封面页', snippet: '公司战略方案' },
            { page: 2, title: '目录页', snippet: '四大部分' },
          ],
          createdAt: new Date().toISOString(),
        },
      ],
      slides: [],
      messages: [],
      revisions: {},
    };

    let publishedCatalogId = '';
    const host: StudioAgentHost = {
      project,
      saveProject: async () => {},
      writeDeckAndSyncCanvas: async () => {},
      pushRevision: () => {},
      focusSlide: () => {},
      setProgress: () => {},
      emitStateChanged: async () => {},
      inspectDeck: async () => ({
        report: {
          checkedAt: new Date().toISOString(),
          total: project.slides.length,
          ok: false, // raw report has residue (which template mode must ignore!)
          problems: [],
          residue: [{ slide: 1, label: 'L01 封面', why: '残留模板占位词「品牌名称」', text: '品牌名称' }],
          warnings: [],
        },
        slotSizes: {},
      }),
      captureSlideScreenshot: async () => ({
        base64Jpeg: '',
        mimeType: 'image/jpeg',
        width: 1280,
        height: 720,
        slideLabel: 'L01',
      }),
      generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
      generateSingleSlideFromSpec: async () => {
        throw new Error('not used in template mode');
      },
      inspectDesignSource: async (sourceId, pageNumber) => ({
        output: { ok: true, sourceId, sourceName: '参考设计稿.pdf', pageNumber, totalPages: 6 },
        image: { mimeType: 'image/jpeg', data: 'ZmFrZQ==' },
      }),
      generateTemplateLayout: async ({ layout, slideIndex }) =>
        `<section data-layout="${layout.id}" data-label="L0${slideIndex + 1} ${layout.name}" style="background:#FAF8F5;color:#1F2937;padding:64px 96px"><span data-studio-role="brand-name">品牌名称</span><h2>${layout.name}</h2></section>`,
      publishTemplate: async () => {
        const cat = saveCustomStylePackage({
          styleId: 'custom-warm-stone',
          name: project.templateDraft!.name,
          vibe: project.templateDraft!.vibe,
          suitableFor: project.templateDraft!.suitableFor,
          accentColor: project.templateDraft!.accentColor,
          pageBg: project.templateDraft!.pageBg,
          palette: project.templateDraft!.palette,
          dnaSummary: project.templateDraft!.dnaSummary,
          styleMd: project.templateDraft!.styleMd,
          shellHtml: project.templateDraft!.shellHtml,
          sourceProjectId: project.id,
          layouts: project.slides.map((s) => ({
            meta: s.templateMeta!,
            sectionHtml: s.sectionHtml,
          })),
        });
        publishedCatalogId = cat.id;
        project.templateDraft!.styleId = cat.id;
        project.templateDraft!.publishedAt = cat.updatedAt;
        return cat;
      },
    };

    let round = 0;
    const msg = await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '请提取这份 PDF 的设计系统做成新模板并直接发布',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      disableSessionReuse: true,
      turnRunner: async (_sys, _msgs, tools) => {
        round += 1;
        // Confirm template tools are exposed instead of deck outline tools
        assert.ok(tools.some((t) => t.name === 'inspect_design_source'));
        assert.ok(tools.some((t) => t.name === 'generate_template_layouts_batch'));
        assert.equal(tools.some((t) => t.name === 'write_outline'), false);

        if (round === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'c1', name: 'list_design_sources', args: {} },
              { id: 'c2', name: 'inspect_design_source', args: { sourceId: 'ds-1', pageNumber: 1 } },
            ],
          };
        }
        if (round === 2) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'c3',
                name: 'save_template_spec',
                args: {
                  name: '暖岩灰 · 战略咨询',
                  vibe: '温润高级 · 咨询级战略叙事',
                  suitableFor: '高管汇报、战略规划',
                  accentColor: '#9A3412',
                  pageBg: '#FAF8F5',
                  palette: ['#9A3412', '#1F2937', '#F3EFEA', '#FAF8F5'],
                  dnaSummary: '暖岩底 #FAF8F5 + 陶土红 #9A3412',
                  styleMd: '# 暖岩灰 · 战略咨询\n主色 #9A3412',
                  shellHtml:
                    '<section style="background:#FAF8F5"><h2>{{TITLE}}</h2><!-- CONTENT_AREA --><span data-studio-role="page-num">{{PAGE_NUM}}</span></section>',
                },
              },
              {
                id: 'c4',
                name: 'generate_template_layouts_batch',
                args: {
                  layouts: [
                    { id: 'cover', name: '封面', usage: '开篇封面', capacity: '主标题≤18字', structureNotes: '居中大图封面' },
                    { id: 'cards-3', name: '三栏卡片', usage: '三列并列要点', capacity: '3张卡', structureNotes: '三列等宽卡片' },
                    { id: 'closing', name: '尾页', usage: '致谢与答辩', capacity: '主标题≤12字', structureNotes: '深色收尾页' },
                  ],
                },
              },
            ],
          };
        }
        if (round === 3) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'c5', name: 'check_deck_layout', args: {} },
              { id: 'c6', name: 'publish_template', args: {} },
            ],
          };
        }
        return {
          text: '已提取设计系统、制作 3 个模板版式并通过质检，现已发布到模板库！',
          thinking: '',
          toolCalls: [],
        };
      },
    });

    assert.equal(msg.runStatus, 'done');
    assert.equal(project.slides.length, 3);
    // Template mode check_deck_layout ignored sample residue and marked ok = true!
    assert.equal(project.checkReport?.ok, true);
    assert.equal(project.checkReport?.residue.length, 0);
    assert.equal(publishedCatalogId, 'custom-warm-stone');
    assert.equal(isValidStyleId('custom-warm-stone'), true);

    const original = structuredClone(project.slides);
    for (const interrupt of ['cancel', 'second-page-error']) {
      const controller = new AbortController();
      let calls = 0;
      let asked = false;
      await runStudioAgent({
        host: {
          ...host,
          generateTemplateLayout: async () => {
            calls += 1;
            if (interrupt === 'cancel') controller.abort();
            controller.signal.throwIfAborted();
            if (calls === 2) throw new Error('生成暂时失败');
            return '<section>新页面</section>';
          },
        },
        mode: 'chat', userPrompt: '重新生成整套版式', signal: controller.signal,
        disableSessionReuse: true, onTurnUpdate: () => {},
        turnRunner: async () => {
          const toolCalls = asked ? [] : [{
            id: 'batch', name: 'generate_template_layouts_batch',
            args: { layouts: [{ id: 'cover', name: '新版封面' }, { id: 'new-layout', name: '新增版式' }] },
          }];
          asked = true;
          return { text: toolCalls.length ? '' : '批次结束', thinking: '', toolCalls };
        },
      }).catch(error => { if (!controller.signal.aborted) throw error; });
      assert.equal(calls, interrupt === 'cancel' ? 1 : 2);
      assert.deepEqual(project.slides, original);
    }

    const svc = new StudioService();
    svc.project = project;
    const before = readStyleDetail(publishedCatalogId);
    project.slides[1].status = 'error';
    await assert.rejects(svc.publishTemplate(project.id), /第 2 个版式/);
    assert.deepEqual(readStyleDetail(publishedCatalogId), before);
  }));

test('design sources keep local linked CSS, its imports and assets inside the selected directory', async () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'aside-css-source-'));
  try {
    const incoming = path.join(temp, 'input');
    const styles = path.join(incoming, 'styles');
    const dest = path.join(temp, 'project');
    const assets = path.join(dest, 'deck/assets');
    mkdirSync(styles, { recursive: true });
    writeFileSync(path.join(incoming, 'logo.svg'), '<svg/>');
    writeFileSync(path.join(temp, 'outside.png'), 'unrelated file');
    symlinkSync(path.join(temp, 'outside.png'), path.join(incoming, 'link.png'));
    writeFileSync(path.join(styles, 'theme.css'), '@import "palette.css"; .logo{background:url(../logo.svg)}');
    writeFileSync(path.join(styles, 'palette.css'), ':root{--ink:#123456}');
    const entry = path.join(incoming, 'source.html');
    writeFileSync(entry, '<head><link rel=stylesheet href=styles/theme.css></head><body><section><img src="link.png"><img src="../outside.png"></section></body>');
    const source = await ingestDesignSource(entry, dest, assets);
    assert.equal(source.extractedAssets?.length, 3);
    assert.ok(source.extractedAssets?.every(asset => !asset.endsWith('.png')));
    const html = readFileSync(path.join(dest, source.relPath), 'utf8');
    const cssName = html.match(/href="\.\.\/deck\/assets\/([^"]+\.css)"/)?.[1];
    assert.ok(cssName);
    const css = readFileSync(path.join(assets, cssName), 'utf8');
    for (const match of css.matchAll(/(src-[\w-]+\.(?:svg|css))/g)) {
      assert.ok(existsSync(path.join(assets, match[1])));
    }
    assert.match(css, /url\(src-logo-/);
    assert.match(css, /@import "src-palette-/);
    const page = await readHtmlDesignSourcePage(dest, source, 1);
    assert.match(page.headCss, /--ink:#123456/);
    assert.match(page.headCss, /url\(assets\/src-logo-/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('published layouts must be complete; a skipped failed page does not block release', () => {
  const done: StudioProject['slides'][number] = {
    id: 'page', layoutId: 'cover', status: 'done', title: '封面', chapter: '', conclusion: '',
    budgetSec: 30, sectionHtml: '<section>封面</section>',
  };
  const waiting = { ...done, sectionHtml: '<section data-studio-generating="1">制作中</section>' };
  assert.throws(() => publishableTemplateSlides([done, waiting, { ...done, status: 'error' }]), /第 2、3/);
  assert.throws(() => publishableTemplateSlides([{ ...done, sectionHtml: '' }]), /第 1/);
  assert.deepEqual(publishableTemplateSlides([done, { ...waiting, skip: true }]), [done]);
});

test('English copies keep their language and do not flag common labels in unrelated decks', () =>
  withTempCustomStylesRoot(async root => {
    const previous = process.env.STUDIO_TEST_ROOT;
    const locale = uiLocale();
    process.env.STUDIO_TEST_ROOT = path.join(root, 'studio');
    try {
      setUiLocale('en');
      const service = new StudioService();
      for (const id of BUILTIN_STYLE_IDS) {
        const copy = await service.forkStyleToTemplate(id);
        assert.ok(copy);
        const project = await loadStudioProject(copy.projectId);
        assert.ok(project?.templateDraft);
        assert.match(project.title, /^Copy of /);
        const frame = project.templateDraft.shellHtml.replace(/<!--[\s\S]*?-->/g, '');
        assert.doesNotMatch(frame, /\p{Script=Han}/u, id);
        assert.match(frame, /\{\{TITLE\}\}/, id);
        const html = readFileSync(studioDeckHtmlPath(project.id), 'utf8');
        assert.match(html, /<html lang="en"/);
        assert.doesNotMatch(html.replace(/<!--[\s\S]*?-->/g, ''), /\p{Script=Han}/u, id);
        assert.doesNotMatch(JSON.stringify(project.slides.map(s => s.templateMeta)), /\p{Script=Han}/u);
        saveCustomStylePackage({
          ...project.templateDraft,
          styleId: 'copy-' + id,
          layouts: project.slides.map(s => ({ meta: s.templateMeta!, sectionHtml: s.sectionHtml })),
        });
      }
      setUiLocale('zh-CN');
      assert.match(readStyleDetail('copy-cobalt-white')!.styleMd, /^# Cobalt White/);
      const check = (texts: string[]) => checkSampleResidue(
        [{ slide: 1, label: 'Overview', texts }], 'Brand guidelines', '',
      );
      assert.deepEqual(check([
        'Brand strategy', 'Customer support', 'Data integration', 'Applications', 'Autonomous AI',
        'Smart operations', 'Strategy team', 'Tech brief',
      ]), { fatal: [], minor: [] });
      assert.equal(check(['BRAND NAME', 'contact@example.com', 'Stellar Consulting',
        'How CloudLink grew from a pilot to a platform for everyday operations.']).fatal.length, 4);
    } finally {
      setUiLocale(locale);
      if (previous === undefined) delete process.env.STUDIO_TEST_ROOT;
      else process.env.STUDIO_TEST_ROOT = previous;
    }
  }));

test('forked built-in page frames stay dynamic and publish only to their owning project', () =>
  withTempCustomStylesRoot(() => {
    const owner = 'abcd12345678';
    assert.notEqual(slugifyStyleId('深蓝', owner), slugifyStyleId('青白', 'abcd87654321'));
    for (const builtin of BUILTIN_STYLE_IDS) {
      const detail = readStyleDetail(builtin)!;
      const styleId = 'custom-' + builtin;
      const pack = {
        ...detail, name: '副本', styleId, sourceProjectId: owner, styleMd: '', shellHtml: detail.shellHtml,
        layouts: [{ meta: detail.layouts[0], sectionHtml: '<section>封面</section>' }],
      };
      saveCustomStylePackage(pack);
      assert.throws(() => saveCustomStylePackage({ ...pack, name: '另一份模板', sourceProjectId: 'abcd87654321' }), /另一个/);
      assert.equal(readStyleDetail(styleId)?.name, '副本');
      for (const shellHtml of [detail.shellHtml, buildStandardPageShell(builtin, 1, 10)]) {
        saveCustomStylePackage({ ...pack, shellHtml });
        const page = buildStandardPageShell(styleId, 4, 8, { title: '业绩概览', brandName: '星海', conclusion: '年度增长' });
        const body = page.slice(page.indexOf('>') + 1);
        assert.match(body, /业绩概览/);
        assert.match(body, /星海/);
        assert.match(body, /年度增长/);
        assert.match(body, />05(?:<| \/ 08<)/);
      }
    }
  }));

// ── Template Authoring P1 Regressions, Source Limits & Deck Checks ───────────

function makeTemplateProjectFixture(overrides: Partial<StudioProject> = {}): StudioProject {
  const now = new Date().toISOString();
  return {
    id: `tpl-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    kind: 'template',
    title: '埃森哲紫色极简模板',
    createdAt: now,
    updatedAt: now,
    deckVersion: 0,
    phase: 'outline',
    brief: { background: '', notes: '', files: [] },
    slides: [],
    messages: [],
    revisions: {},
    templateDraft: {
      name: '埃森哲紫色极简模板',
      vibe: '纯白底色、克制紫色几何极简',
      suitableFor: '咨询汇报、战略洞察、高管沟通',
      accentColor: '#A100FF',
      pageBg: '#FFFFFF',
      palette: ['#A100FF', '#7500C0', '#000000', '#F4F4F5', '#FFFFFF'],
      dnaSummary: '纯白底色 + 电光紫 #A100FF 主强调 + 零圆角极简排版',
      styleMd: '# Style Spec\n- 主色: #A100FF\n- 底色: #FFFFFF\n',
      shellHtml:
        '<section style="width:1920px;height:1080px;background:#FFFFFF;position:relative;"><header>{{TITLE}}</header><!-- CONTENT_AREA --><footer><span data-studio-role="brand-name">{{BRAND}}</span><span data-studio-role="page-num">{{PAGE_NUM}}</span></footer></section>',
      sampleTextTokens: ['品牌名称', '智能运营平台'],
      keepTextTokens: ['目录', 'CONTENTS'],
    },
    ...overrides,
  };
}

function makeTemplateMockHost(project: StudioProject, overrides: Partial<StudioAgentHost> = {}): StudioAgentHost {
  return {
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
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
      slideIndex: 0,
      mimeType: 'image/jpeg',
      base64Jpeg: '',
      width: 1920,
      height: 1080,
      slideLabel: 'L01',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({ sectionHtml: '<section>slide</section>' }),
    generateTemplateLayout: async ({ layout }) =>
      `<section style="width:1920px;height:1080px;background:#FFFFFF;"><h1>${layout.name}</h1><image-slot shape="rect" placeholder="主视觉" data-prompt="minimal abstract"></image-slot></section>`,
    ...overrides,
  };
}

test('parseTemplateBatchLayoutsInput rejects null/non-object items gracefully and parses layoutsJson & string items', () => {
  const allNull = parseTemplateBatchLayoutsInput({ layouts: [null, null, null] });
  assert.equal(allNull.ok, false);
  if (!allNull.ok) {
    assert.equal(allNull.nullCount, 3);
    assert.equal(allNull.totalCount, 3);
    assert.match(allNull.error, /layoutsJson/);
    assert.match(allNull.error, /save_template_layout/);
  }

  const partialNull = parseTemplateBatchLayoutsInput({
    layouts: [{ id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', structureNotes: '居中' }, null],
  });
  assert.equal(partialNull.ok, false);
  if (!partialNull.ok) {
    assert.equal(partialNull.nullCount, 1);
    assert.equal(partialNull.totalCount, 2);
  }

  const fromJson = parseTemplateBatchLayoutsInput({
    layoutsJson: JSON.stringify([
      { id: 'cover', name: '封面', usage: '开篇封面', capacity: '主副标题', images: '主视觉 1 张', structureNotes: '左文右图' },
      { id: 'closing', name: '尾页', usage: '致谢收尾', capacity: '一句标语', structureNotes: '居中大字' },
    ]),
  });
  assert.equal(fromJson.ok, true);
  if (fromJson.ok) {
    assert.equal(fromJson.layouts.length, 2);
    assert.equal(fromJson.layouts[0].id, 'cover');
    assert.equal(fromJson.layouts[1].id, 'closing');
  }

  const fromStringItems = parseTemplateBatchLayoutsInput({
    layouts: [
      JSON.stringify({ id: 'toc', name: '目录', usage: '章节导航', capacity: '4-6 项', structureNotes: '两列清单' }),
    ],
  });
  assert.equal(fromStringItems.ok, true);
  if (fromStringItems.ok) {
    assert.equal(fromStringItems.layouts[0].id, 'toc');
  }

  const dupIds = parseTemplateBatchLayoutsInput({
    layoutsJson: JSON.stringify([
      { id: 'cards-3', name: '三栏', usage: 'u', capacity: 'c', structureNotes: 'n' },
      { id: 'cards-3', name: '三栏重复', usage: 'u', capacity: 'c', structureNotes: 'n' },
    ]),
  });
  assert.equal(dupIds.ok, false);
  if (!dupIds.ok) {
    assert.match(dupIds.error, /唯一/);
    assert.match(dupIds.error, /cards-3/);
  }
});

test('generate_template_layouts_batch survives [null, null] without throwing, succeeds via layoutsJson, retries transient errors once, and accounts failures honestly', async () => {
  const project = makeTemplateProjectFixture();
  const attemptsByLayout = new Map<string, number>();
  const toolOutputs: Array<Record<string, unknown>> = [];

  const host = makeTemplateMockHost(project, {
    generateTemplateLayout: async ({ layout }) => {
      const next = (attemptsByLayout.get(layout.id) ?? 0) + 1;
      attemptsByLayout.set(layout.id, next);
      if (layout.id === 'cover' && next === 1) {
        throw new Error('503 Service Unavailable: transient backend timeout');
      }
      if (layout.id === 'cards-3') {
        throw new Error('模型输出缺少合法 section 结构');
      }
      return `<section style="width:1920px;height:1080px;background:#FFFFFF;"><h1>${layout.name}</h1><image-slot data-slot="hero-img" placeholder="配图"></image-slot><image-slot placeholder="次图"></image-slot></section>`;
    },
  });

  let turn = 0;
  const reply = await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '生成模板版式',
    signal: new AbortController().signal,
    disableSessionReuse: true,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      const lastToolMsg = [...messages].reverse().find((m) => m.role === 'tool');
      if (lastToolMsg && lastToolMsg.role === 'tool') {
        for (const item of lastToolMsg.results) {
          toolOutputs.push(item.output);
        }
      }
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'call-null', name: 'generate_template_layouts_batch', args: { layouts: [null, null] } }],
        };
      }
      if (turn === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'call-json',
              name: 'generate_template_layouts_batch',
              args: {
                layoutsJson: JSON.stringify([
                  { id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', structureNotes: '极简大标题' },
                  { id: 'cards-3', name: '三栏卡片', usage: '对比', capacity: '3 卡', structureNotes: '三列卡片' },
                ]),
              },
            },
          ],
        };
      }
      return { text: '已完成批次生成并记录失败项。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(toolOutputs[0]?.ok, false);
  assert.match(String(toolOutputs[0]?.error || ''), /layoutsJson/);
  assert.match(String(toolOutputs[0]?.error || ''), /save_template_layout/);
  assert.equal(attemptsByLayout.get('cover'), 2);
  assert.equal(attemptsByLayout.get('cards-3'), 1);
  assert.equal(toolOutputs[1]?.succeeded, 1);
  assert.equal(toolOutputs[1]?.total, 2);
  assert.equal(toolOutputs[1]?.failedCount, 1);
  assert.deepEqual(toolOutputs[1]?.failedLayoutIds, ['cards-3']);
  assert.match(String(toolOutputs[1]?.nextStep || ''), /save_template_layout/);

  const batchSteps = (reply.steps ?? []).filter(
    (s): s is Extract<NonNullable<typeof reply.steps>[number], { kind: 'tool' }> =>
      s.kind === 'tool' && s.toolName === 'generate_template_layouts_batch',
  );
  assert.equal(batchSteps[1]?.progressDone, 1, 'progressDone must reflect actual succeeded count, not total');
  assert.equal(batchSteps[1]?.progressTotal, 2);
  assert.match(project.slides[0].sectionHtml, /<image-slot\b[^>]*\s+id="hero-img"/);
  assert.match(project.slides[0].sectionHtml, /<image-slot\b[^>]*\s+id="tpl-cover-slot-2"/);
  assert.deepEqual(collectImageSlotIds(project.slides[0].sectionHtml), ['hero-img', 'tpl-cover-slot-2']);
});

test('save_template_layout recovery & post-batch edit_slide succeed on "继续" resume turn with activeSlideIndex=0 after partial batch failure', async () => {
  const project = makeTemplateProjectFixture();
  const toolOutputs: Record<string, Record<string, unknown>> = {};
  const host = makeTemplateMockHost(project, {
    generateTemplateLayout: async ({ layout }) => {
      if (layout.id === 'cards-3') {
        throw new Error('模型输出格式错误');
      }
      return `<section style="width:1920px;height:1080px;background:#FFFFFF;"><h1>${layout.name}</h1><p>待微调文案</p></section>`;
    },
  });

  let turn = 0;
  await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '继续',
    activeSlideIndex: 0,
    signal: new AbortController().signal,
    disableSessionReuse: true,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      const lastTool = [...messages].reverse().find((m) => m.role === 'tool');
      if (lastTool && lastTool.role === 'tool') {
        for (const item of lastTool.results) {
          toolOutputs[item.callId] = item.output;
        }
      }
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'batch-1',
              name: 'generate_template_layouts_batch',
              args: {
                layoutsJson: JSON.stringify([
                  { id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', structureNotes: '居中' },
                  { id: 'toc', name: '目录', usage: '导航', capacity: '4 项', structureNotes: '双列' },
                  { id: 'cards-3', name: '三栏卡片', usage: '要点对比', capacity: '3 卡', structureNotes: '三列卡片' },
                ]),
              },
            },
          ],
        };
      }
      if (turn === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'recover-l03',
              name: 'save_template_layout',
              args: {
                layoutId: 'cards-3',
                layoutName: '三栏卡片',
                usage: '要点对比',
                capacity: '3 卡',
                sectionHtml:
                  '<section style="width:1920px;height:1080px;background:#FFFFFF;"><h1>三栏卡片补齐</h1><image-slot slot-id="cards-hero" placeholder="插图"></image-slot></section>',
              },
            },
            {
              id: 'qa-edit-l02',
              name: 'edit_slide',
              args: {
                slideNumber: 2,
                edits: [{ oldString: '待微调文案', newString: '已精简目录文案' }],
              },
            },
          ],
        };
      }
      return { text: '已补齐失败版式并完成 QA 修复。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(toolOutputs['batch-1']?.succeeded, 2);
  assert.deepEqual(toolOutputs['batch-1']?.failedLayoutIds, ['cards-3']);
  assert.equal(toolOutputs['recover-l03']?.ok, true, `save_template_layout recovery must not be blocked: ${JSON.stringify(toolOutputs['recover-l03'])}`);
  assert.equal(toolOutputs['qa-edit-l02']?.ok, true, `post-batch QA edit_slide must not be blocked: ${JSON.stringify(toolOutputs['qa-edit-l02'])}`);
  assert.equal(project.slides[2].status, 'done');
  assert.match(project.slides[2].sectionHtml, /\s+id="cards-hero"/);
  assert.match(project.slides[1].sectionHtml, /已精简目录文案/);
});

test('template prompts, context snapshot, history tail, CLI rules, and tool descriptions match zero-rework design', () => {
  const project = makeTemplateProjectFixture({
    designSources: [
      {
        id: 'src-1',
        kind: 'html',
        name: 'reference.html',
        relPath: 'design-sources/src-1.html',
        pageCount: 6,
        createdAt: new Date().toISOString(),
        importWarnings: ['检测到宽目录，已跳过 2 个外部相对图片素材'],
      },
    ],
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        kind: 'chat',
        text: '上一轮触发了异常',
        createdAt: new Date().toISOString(),
        steps: [
          { id: 's1', kind: 'tool', toolName: 'list_design_sources', title: '读取设计源文档目录', status: 'done', startedAt: 1 },
          { id: 's2', kind: 'tool', toolName: 'inspect_design_source', title: '分析设计源第 1 页', status: 'done', startedAt: 2 },
          { id: 's3', kind: 'tool', toolName: 'inspect_design_source', title: '分析设计源第 2 页', status: 'done', startedAt: 3 },
          { id: 's4', kind: 'tool', toolName: 'inspect_design_source', title: '分析设计源第 3 页', status: 'done', startedAt: 4 },
          { id: 's5', kind: 'tool', toolName: 'inspect_design_source', title: '分析设计源第 4 页', status: 'done', startedAt: 5 },
          { id: 's6', kind: 'tool', toolName: 'save_template_spec', title: '写入模板设计规范《埃森哲紫色极简模板》', status: 'done', startedAt: 6 },
        ],
      },
    ],
  });

  const params = {
    host: makeTemplateMockHost(project),
    mode: 'chat' as const,
    userPrompt: '继续',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  };

  const directive = buildTurnModeDirective(params);
  assert.match(directive, /零返工/);
  assert.match(directive, /严禁重复调用 `inspect_design_source`.*`save_template_spec`/);
  assert.match(directive, /layoutsJson/);

  const ctx = buildInitialUserContextParts(params);
  assert.match(ctx.staticPrefix, /导入提示：检测到宽目录，已跳过 2 个外部相对图片素材/);
  assert.match(ctx.dynamicSuffix, /style\.md 已保存（\d+ 字）｜shell\.html 已保存（\d+ 字）/);
  assert.match(ctx.dynamicSuffix, /… → .*写入模板设计规范《埃森哲紫色极简模板》/);

  const cliPrompt = buildCliSystemPrompt(params, 'Antigravity CLI', true);
  assert.match(cliPrompt, /4～5 页/);
  assert.match(cliPrompt, /layoutsJson/);

  const tplTools = getActiveStudioAgentTools(project);
  const batchTool = tplTools.find((t) => t.name === 'generate_template_layouts_batch');
  assert.ok(batchTool?.parameters.properties?.layoutsJson, 'generate_template_layouts_batch should expose layoutsJson');
  assert.deepEqual(batchTool?.parameters.required, []);
  const tplSlotTool = tplTools.find((t) => t.name === 'generate_slot_images');
  assert.match(tplSlotTool?.description || '', /模板制作模式下/);

  const deckProject = makeTemplateProjectFixture({ kind: 'deck', templateDraft: undefined });
  const deckSlotTool = getActiveStudioAgentTools(deckProject).find((t) => t.name === 'generate_slot_images');
  assert.match(deckSlotTool?.description || '', /常规生成幻灯片时不要主动调用/);
});

test('antigravity-cli template mode auto-retries once after save_template_spec + 400 with fresh context, and settles persistent 400 honestly as runStatus=error without fake-completing todos', async () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'aside-tpl-400-retry-'));
  const prevBin = process.env.AGY_BIN;
  const prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  const logPath = path.join(tmpRoot, 'log.jsonl');

  const mockBin = writeNodeCliMockSync(
    path.join(tmpRoot, 'mock-agy-tpl-400.mjs'),
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.MOCK_TPL_LOG;
const mode = process.env.MOCK_TPL_MODE || 'recover';
const stateFile = process.env.MOCK_TPL_STATE;
let mcpUrl = '';
let sid = '';

function nextSeq() {
  let n = 0;
  try { n = Number(fs.readFileSync(stateFile, 'utf8')) || 0; } catch {}
  n += 1;
  fs.writeFileSync(stateFile, String(n), 'utf8');
  return n;
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

async function callMcp(id, name, args) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  return res.json();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    const seq = nextSeq();
    sid = 'tpl-sid-' + seq;
    mcpUrl = msg.params?.mcpServers?.[0]?.url || '';
    ${discoverStudioTools}
    fs.appendFileSync(logPath, JSON.stringify({ event: 'new', mode, sid }) + '\\n');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: 'thinking_effort',
            category: 'thought_level',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
  } else if (msg.method === 'session/set_config_option') {
    fs.appendFileSync(
      logPath,
      JSON.stringify({
        event: 'set_config_option',
        mode,
        sid: msg.params?.sessionId || sid,
        configId: msg.params?.configId,
        value: msg.params?.value,
      }) + '\\n',
    );
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    const promptText = (msg.params?.prompt || []).map((p) => p.text || '').join('\\n');
    fs.appendFileSync(logPath, JSON.stringify({
      event: 'prompt',
      mode,
      sid,
      hasSavedSpecSnapshot: promptText.includes('style.md 已保存'),
      hasZeroReworkDirective: promptText.includes('严禁重跑') || promptText.includes('严禁重复调用'),
    }) + '\\n');

    if (sid.endsWith('-1')) {
      await callMcp(1, 'update_todos', {
        todos: [
          { id: 't1', content: '写入设计规范', status: 'done' },
          { id: 't2', content: '批量生成模板版式', status: 'running' },
          { id: 't3', content: '执行版面质检', status: 'pending' },
        ],
      });
      await callMcp(2, 'save_template_spec', {
        name: '极简紫模板',
        vibe: '纯白极简',
        suitableFor: '高管汇报',
        accentColor: '#A100FF',
        pageBg: '#FFFFFF',
        palette: ['#A100FF', '#7500C0', '#000000', '#F4F4F5', '#FFFFFF'],
        dnaSummary: '纯白底色 + 紫色强调',
        styleMd: '# Style Spec\\n纯白极简设计规范内容足够长。',
        shellHtml: '<section style="width:1920px;height:1080px;background:#FFFFFF;"><!-- CONTENT_AREA --><span data-studio-role="page-num">{{PAGE_NUM}}</span></section>',
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.' },
          },
        },
      });
    } else if (mode === 'recover') {
      await callMcp(3, 'generate_template_layouts_batch', {
        layoutsJson: JSON.stringify([
          { id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', structureNotes: '居中大字' },
        ]),
      });
      await callMcp(4, 'check_deck_layout', {});
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '模板版式已完成并质检通过。' } },
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠ INVALID_ARGUMENT (code 400): persistent 400 on retry' },
          },
        },
      });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
}
`,
  );

  process.env.AGY_BIN = mockBin;
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.MOCK_TPL_LOG = logPath;
  await updateSettings({ studioAgent: { engine: 'antigravity-cli', agyEffort: 'high' } });

  try {
    const stateA = path.join(tmpRoot, 'state-a.txt');
    process.env.MOCK_TPL_MODE = 'recover';
    process.env.MOCK_TPL_STATE = stateA;
    const projA = makeTemplateProjectFixture({ templateDraft: undefined });
    const replyA = await runStudioAgent({
      engine: 'antigravity-cli',
      host: makeTemplateMockHost(projA),
      mode: 'chat',
      userPrompt: '/template 提取设计系统',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });

    assert.equal(replyA.runStatus, 'done');
    assert.equal(projA.slides.length, 1);
    assert.doesNotMatch(replyA.text, /INVALID_ARGUMENT|code 400/);
    assert.match(replyA.text, /模板版式已完成/);
    assert.equal(studioAgentSettings().agyEffort, 'high', 'temporary retry downgrade must not mutate settings');

    const logsA = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const retryPromptA = logsA.find((e) => e.event === 'prompt' && e.mode === 'recover' && e.sid === 'tpl-sid-2');
    assert.equal(retryPromptA?.hasSavedSpecSnapshot, true, 'retry prompt must rebuild fresh workspace snapshot with saved style.md');
    assert.equal(retryPromptA?.hasZeroReworkDirective, true, 'retry prompt must tell agent not to re-run spec');
    const effortSid1 = logsA.find(
      (e) => e.event === 'set_config_option' && e.mode === 'recover' && e.sid === 'tpl-sid-1' && e.configId === 'thinking_effort',
    );
    const effortSid2 = logsA.find(
      (e) => e.event === 'set_config_option' && e.mode === 'recover' && e.sid === 'tpl-sid-2' && e.configId === 'thinking_effort',
    );
    assert.equal(effortSid1?.value, 'high', 'initial session must honor configured high effort');
    assert.equal(effortSid2?.value, 'medium', '400 retry session must downgrade effort to medium');

    const stateB = path.join(tmpRoot, 'state-b.txt');
    process.env.MOCK_TPL_MODE = 'always-fail';
    process.env.MOCK_TPL_STATE = stateB;
    const projB = makeTemplateProjectFixture({ templateDraft: undefined });
    const replyB = await runStudioAgent({
      engine: 'antigravity-cli',
      host: makeTemplateMockHost(projB),
      mode: 'chat',
      userPrompt: '/template 提取设计系统',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });

    assert.equal(replyB.runStatus, 'error');
    assert.match(replyB.errorText || '', /INVALID_ARGUMENT/);
    assert.ok(replyB.todos && replyB.todos.length === 3);
    assert.equal(replyB.todos[0].status, 'completed', 'todo status "done" must normalize to "completed"');
    assert.equal(replyB.todos[1].status, 'in_progress', 'unfinished todo must NOT be force-marked completed on error');
    assert.equal(replyB.todos[2].status, 'pending', 'pending todo must NOT be force-marked completed on error');
  } finally {
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
    delete process.env.MOCK_TPL_LOG;
    delete process.env.MOCK_TPL_MODE;
    delete process.env.MOCK_TPL_STATE;
    await updateSettings({ studioAgent: { engine: 'builtin', agyEffort: 'medium' } }).catch(() => {});
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('list_design_sources and read_template_spec stay strictly within mcpToolMaxChars and support pagination', async () => {
  const bigPages = Array.from({ length: 67 }, (_, i) => ({
    page: i + 1,
    title: `第 ${i + 1} 页战略数字化转型与AI架构演进报告`,
    snippet: '这是非常长的一段摘录内容用于模拟真实67页PDF文档每页140字的摘要文本，如果不做紧凑化会导致MCP返回体超过16KB并落盘到临时文件。'.repeat(2),
  }));
  const project = makeTemplateProjectFixture({
    designSources: [
      {
        id: 'pdf-67',
        kind: 'pdf',
        name: 'accenture-67p.pdf',
        relPath: 'design-sources/pdf-67.pdf',
        pageCount: 67,
        createdAt: new Date().toISOString(),
        pagesSummary: bigPages,
        importWarnings: ['测试警告：某项提示'],
      },
    ],
    templateDraft: {
      ...makeTemplateProjectFixture().templateDraft!,
      styleMd: Array.from({ length: 120 }, (_, i) => `## 规则章节 ${i + 1}\n详细排版与配色细则说明文字内容示例。`).join('\n'),
      shellHtml: `<section style="width:1920px;height:1080px;">${'<div class="chrome">标准外框装饰区块</div>\n'.repeat(120)}<!-- CONTENT_AREA --></section>`,
    },
  });

  const outputs = new Map<string, Record<string, unknown>>();
  let step = 0;
  await runStudioAgent({
    engine: 'builtin',
    host: makeTemplateMockHost(project),
    mode: 'chat',
    userPrompt: '查看设计源和规范',
    mcpToolMaxChars: 3_400,
    signal: new AbortController().signal,
    disableSessionReuse: true,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      const lastTool = [...messages].reverse().find((m) => m.role === 'tool');
      if (lastTool && lastTool.role === 'tool') {
        for (const item of lastTool.results) {
          outputs.set(item.callId, item.output);
        }
      }
      step += 1;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'list-compact', name: 'list_design_sources', args: {} },
            { id: 'list-paged', name: 'list_design_sources', args: { pageOffset: 60, pageLimit: 7 } },
            { id: 'spec-compact', name: 'read_template_spec', args: {} },
            { id: 'spec-style-slice', name: 'read_template_spec', args: { section: 'styleMd', offset: 0, maxChars: 600 } },
            { id: 'spec-meta-only', name: 'read_template_spec', args: { includeBody: false } },
          ],
        };
      }
      return { text: '读取完成', thinking: '', toolCalls: [] };
    },
  });

  const listCompact = outputs.get('list-compact')!;
  assert.ok(JSON.stringify(listCompact).length <= 3_400, `list_design_sources exceeded cap: ${JSON.stringify(listCompact).length}`);
  const src0 = (listCompact.sources as Array<Record<string, unknown>>)[0];
  assert.equal(src0.pagesCompacted, true);
  assert.deepEqual(src0.importWarnings, ['测试警告：某项提示']);
  const firstPage = (src0.pagesSummary as Array<Record<string, unknown>>)[0];
  assert.equal('snippet' in firstPage, false, 'compacted pagesSummary must drop bulky snippets');

  const listPaged = outputs.get('list-paged')!;
  const pagedSrc0 = (listPaged.sources as Array<Record<string, unknown>>)[0];
  assert.equal((pagedSrc0.pagesSummary as unknown[]).length, 7);

  const specCompact = outputs.get('spec-compact')!;
  assert.ok(JSON.stringify(specCompact).length <= 3_400, `read_template_spec exceeded cap: ${JSON.stringify(specCompact).length}`);
  assert.equal(specCompact.truncated, true);
  assert.equal(specCompact.hasStyleMd, true);
  assert.equal(specCompact.hasShellHtml, true);
  assert.ok(Number(specCompact.styleMdChars) > 3000);
  assert.ok(Number(specCompact.shellHtmlChars) > 3000);

  const specStyleSlice = outputs.get('spec-style-slice')!;
  assert.equal(specStyleSlice.section, 'styleMd');
  assert.equal((specStyleSlice.draft as { shellHtml: string }).shellHtml, '');
  assert.ok((specStyleSlice.draft as { styleMd: string }).styleMd.length <= 600);

  const specMetaOnly = outputs.get('spec-meta-only')!;
  assert.equal(specMetaOnly.bodyOmitted, true);
  assert.equal((specMetaOnly.draft as { styleMd: string }).styleMd, '');

  const rec = new TurnRecorder('antigravity-cli', () => {});
  rec.setTodos([
    { id: 'a', content: '步骤1', status: 'done' as unknown as 'completed' },
    { id: 'b', content: '步骤2', status: 'running' as unknown as 'in_progress' },
    { id: 'c', content: '步骤3', status: 'skip' as unknown as 'skipped' },
    { id: 'd', content: '步骤4', status: 'pending' },
  ]);
  assert.equal(rec.msg.todos?.[0].status, 'completed');
  assert.ok(typeof rec.msg.todos?.[0].finishedAt === 'number');
  assert.equal(rec.msg.todos?.[1].status, 'in_progress');
  assert.ok(typeof rec.msg.todos?.[1].startedAt === 'number');
  assert.equal(rec.msg.todos?.[2].status, 'skipped');
  assert.equal(rec.msg.todos?.[3].status, 'pending');
});

interface MockRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface MockNode {
  nodeType: number;
  tagName?: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  rect: MockRect;
  parentElement: MockNode | null;
  childNodes: MockNode[];
  children: MockNode[];
  nodeValue?: string;
  textContent: string;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): MockRect;
  closest(selector: string): MockNode | null;
  querySelector(selector: string): MockNode | null;
  querySelectorAll(selector: string): MockNode[];
  contains(other: MockNode): boolean;
  remove(): void;
}

function makeMockRect(left: number, top: number, width: number, height: number): MockRect {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

function matchesSimpleSelector(el: MockNode, sel: string): boolean {
  for (const part of sel.split(',').map((s) => s.trim())) {
    if (part === '*') return el.nodeType === 1;
    const roleMatch = part.match(/^\[data-studio-role="([^"]+)"\]$/);
    if (roleMatch) {
      if (el.getAttribute('data-studio-role') === roleMatch[1]) return true;
      continue;
    }
    if (el.tagName && el.tagName.toLowerCase() === part.toLowerCase()) return true;
  }
  return false;
}

function createMockElement(
  tagName: string,
  rect: MockRect,
  attrs: Record<string, string> = {},
  style: Record<string, string> = {},
): MockNode {
  const el: MockNode = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    attrs,
    style: {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflowX: 'visible',
      overflowY: 'visible',
      backgroundColor: 'transparent',
      backgroundImage: 'none',
      color: 'rgb(0, 0, 0)',
      fontSize: '20px',
      fontFamily: 'sans-serif',
      position: 'static',
      borderTopWidth: '0px',
      borderRightWidth: '0px',
      borderBottomWidth: '0px',
      borderLeftWidth: '0px',
      borderTopStyle: 'none',
      borderRightStyle: 'none',
      borderBottomStyle: 'none',
      borderLeftStyle: 'none',
      borderTopColor: 'transparent',
      borderRightColor: 'transparent',
      borderBottomColor: 'transparent',
      borderLeftColor: 'transparent',
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      ...style,
    },
    rect,
    parentElement: null,
    childNodes: [],
    children: [],
    get textContent() {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue || '' : c.textContent)).join('');
    },
    scrollWidth: rect.width,
    clientWidth: rect.width,
    scrollHeight: rect.height,
    clientHeight: rect.height,
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name);
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    getBoundingClientRect() {
      return this.rect;
    },
    closest(selector: string) {
      let cur: MockNode | null = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector: string) {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      const found: MockNode[] = [];
      const walk = (node: MockNode) => {
        for (const ch of node.children) {
          if (matchesSimpleSelector(ch, selector)) found.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return found;
    },
    contains(other: MockNode) {
      let cur: MockNode | null = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    remove() {},
  };
  return el;
}

function appendMockChild(parent: MockNode, child: MockNode): MockNode {
  child.parentElement = parent;
  parent.childNodes.push(child);
  if (child.nodeType === 1) parent.children.push(child);
  return child;
}

function appendMockText(parent: MockNode, text: string): MockNode {
  const tn: MockNode = {
    nodeType: 3,
    attrs: {},
    style: {},
    rect: parent.rect,
    parentElement: parent,
    childNodes: [],
    children: [],
    nodeValue: text,
    textContent: text,
    scrollWidth: 0,
    clientWidth: 0,
    scrollHeight: 0,
    clientHeight: 0,
    hasAttribute: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => parent.rect,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    remove: () => {},
  };
  parent.childNodes.push(tn);
  return tn;
}

function runDeckChecksInVm(slides: MockNode[]): {
  total: number;
  problems: Array<{ slide: number; why: string; text: string }>;
  warnings: Array<{ slide: number; why: string; text: string }>;
} {
  const scriptSrc = readFileSync(path.join(process.cwd(), 'resources/ppt-studio/runtime/deck_checks.js'), 'utf8');
  let selectedTextNode: MockNode | null = null;
  const documentMock = {
    querySelectorAll(sel: string) {
      if (sel === 'deck-stage > section') return slides;
      return [];
    },
    createRange() {
      return {
        selectNodeContents(n: MockNode) {
          selectedTextNode = n;
        },
        setStart(n: MockNode) {
          selectedTextNode = n;
        },
        setEnd() {},
        getClientRects() {
          return selectedTextNode ? [selectedTextNode.parentElement!.rect] : [];
        },
        getBoundingClientRect() {
          return selectedTextNode ? selectedTextNode.parentElement!.rect : makeMockRect(0, 0, 0, 0);
        },
      };
    },
    createTreeWalker(root: MockNode) {
      const list: MockNode[] = [];
      const walk = (n: MockNode) => {
        for (const ch of n.childNodes) {
          if (ch.nodeType === 3) list.push(ch);
          else walk(ch);
        }
      };
      walk(root);
      let idx = 0;
      return {
        nextNode() {
          return idx < list.length ? list[idx++] : null;
        },
      };
    },
    createElement(tag: string) {
      return createMockElement(tag, makeMockRect(0, 0, 100, 20));
    },
    body: { appendChild() {} },
  };

  const sandbox = {
    document: documentMock,
    NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: (el: MockNode) => el.style,
  };
  const fn = vm.runInNewContext(`(${scriptSrc})`, sandbox) as (opts?: Record<string, unknown>) => {
    total: number;
    problems: Array<{ slide: number; why: string; text: string }>;
    warnings: Array<{ slide: number; why: string; text: string }>;
  };
  return fn({});
}

test('deck_checks.js prioritizes explicit data-studio-role page numbers, ignores column badge 03 on slide 4, and still catches real mismatches', () => {
  const makeSlide = (n: number, items: Array<{ text: string; rect: MockRect; role?: string }>) => {
    const sec = createMockElement('section', makeMockRect(0, 0, 1920, 1080), { 'data-label': `L0${n}` }, { backgroundColor: 'rgb(255, 255, 255)' });
    for (const it of items) {
      const span = createMockElement('span', it.rect, it.role ? { 'data-studio-role': it.role } : {});
      appendMockText(span, it.text);
      appendMockChild(sec, span);
    }
    return sec;
  };

  const explicitSlides = [
    makeSlide(1, [{ text: '01', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(2, [{ text: '02', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(3, [{ text: '03', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(4, [
      { text: '03', rect: makeMockRect(1600, 120, 40, 28) },
      { text: '04', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' },
    ]),
  ];
  const res1 = runDeckChecksInVm(explicitSlides);
  assert.equal(res1.problems.length, 0, `unexpected problems: ${JSON.stringify(res1.problems)}`);

  for (const order of [
    [
      { text: '04', rect: makeMockRect(1820, 40, 40, 24) },
      { text: '03', rect: makeMockRect(1600, 120, 40, 24) },
    ],
    [
      { text: '03', rect: makeMockRect(1600, 120, 40, 24) },
      { text: '04', rect: makeMockRect(1820, 40, 40, 24) },
    ],
  ]) {
    const heuristicSlides = [
      makeSlide(1, [{ text: '01', rect: makeMockRect(1820, 40, 40, 24) }]),
      makeSlide(2, [{ text: '02', rect: makeMockRect(1820, 40, 40, 24) }]),
      makeSlide(3, [{ text: '03', rect: makeMockRect(1820, 40, 40, 24) }]),
      makeSlide(4, order),
    ];
    const res2 = runDeckChecksInVm(heuristicSlides);
    assert.equal(res2.problems.length, 0, `unexpected heuristic false positive: ${JSON.stringify(res2.problems)}`);
  }

  const wrongNumSlides = [
    makeSlide(1, [{ text: '01', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(2, [{ text: '02', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(3, [{ text: '03', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(4, [{ text: '05', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
  ];
  const res3 = runDeckChecksInVm(wrongNumSlides);
  assert.ok(res3.problems.some((p) => p.slide === 4 && /shows 5.*slide 4/.test(p.why)));

  const splitFracSlides = [
    makeSlide(1, [{ text: '01', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(2, [{ text: '02', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(3, [{ text: '03', rect: makeMockRect(1800, 1010, 40, 24), role: 'page-num' }]),
  ];
  const slide4 = createMockElement('section', makeMockRect(0, 0, 1920, 1080), { 'data-label': 'L04' }, { backgroundColor: 'rgb(255, 255, 255)' });
  const fracWrap = createMockElement('div', makeMockRect(1750, 1010, 120, 24), { 'data-studio-role': 'page-fraction' });
  const numSpan = createMockElement('span', makeMockRect(1750, 1010, 36, 24), { 'data-studio-role': 'page-num' });
  appendMockText(numSpan, '04');
  const slashSpan = createMockElement('span', makeMockRect(1790, 1010, 16, 24));
  appendMockText(slashSpan, '/');
  const totalSpan = createMockElement('span', makeMockRect(1810, 1010, 36, 24), { 'data-studio-role': 'page-total' });
  appendMockText(totalSpan, '12');
  appendMockChild(fracWrap, numSpan);
  appendMockChild(fracWrap, slashSpan);
  appendMockChild(fracWrap, totalSpan);
  appendMockChild(slide4, fracWrap);
  splitFracSlides.push(slide4);

  const res4 = runDeckChecksInVm(splitFracSlides);
  assert.ok(res4.problems.some((p) => p.slide === 4 && /page total shows 12.*4 slides/.test(p.why)));
  assert.equal(res4.problems.some((p) => /page number shows 12/.test(p.why)), false);
});

test('check_deck_layout passes skipResidue=true in template mode and filters residual sample warnings', async () => {
  const slide: StudioSlide = {
    id: 's1',
    layoutId: 'cover',
    chapter: '模板版式',
    title: '封面',
    conclusion: '',
    status: 'done',
    sectionHtml: '<section>封面</section>',
    budgetSec: 60,
  };
  const tplProject = makeTemplateProjectFixture({ slides: [slide] });
  let receivedOpts: { onlyVisibleSlides?: number[]; skipResidue?: boolean } | undefined;

  let ran = false;
  await runStudioAgent({
    engine: 'builtin',
    host: makeTemplateMockHost(tplProject, {
      inspectDeck: async (opts): Promise<DeckInspectionResult> => {
        receivedOpts = opts;
        return {
          report: {
            checkedAt: new Date().toISOString(),
            total: 1,
            ok: false,
            problems: [],
            residue: [{ slide: 1, label: 'L01', why: '未替换模板示例词', text: '品牌名称' }],
            warnings: [
              { slide: 1, label: 'L01', why: '短标签与模板示例一致（请确认是否需按当前项目改写）', text: '目录' },
              { slide: 1, label: 'L01', why: 'image slot is empty', text: 'tpl-cover-slot-1' },
            ],
          },
          slotSizes: {},
        };
      },
    }),
    mode: 'chat',
    userPrompt: '执行版面质检',
    signal: new AbortController().signal,
    disableSessionReuse: true,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      if (ran) return { text: '质检完成', thinking: '', toolCalls: [] };
      ran = true;
      return { text: '', thinking: '', toolCalls: [{ id: 'chk', name: 'check_deck_layout', args: {} }] };
    },
  });

  assert.equal(receivedOpts?.skipResidue, true);
  assert.equal(tplProject.checkReport?.ok, true);
  assert.equal(tplProject.checkReport?.residue.length, 0);
  assert.equal(tplProject.checkReport?.warnings.length, 1);
  assert.match(tplProject.checkReport?.warnings[0].why || '', /image slot is empty/);
});

test('renderDeckHtmlFromProject & reconcileTemplateSections auto-normalize template image-slot IDs and page markers while keeping sample copy intact', () => {
  const project = makeTemplateProjectFixture({
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '模板版式',
        title: '封面',
        conclusion: '',
        status: 'done',
        sectionHtml:
          '<section><span data-studio-role="brand-name">品牌名称</span><image-slot data-slot="cover-hero" placeholder="主图"></image-slot><span data-studio-role="page-num">99</span></section>',
        budgetSec: 60,
        templateMeta: { id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', images: '1张' },
      },
      {
        id: 's2',
        layoutId: 'cards-3',
        chapter: '模板版式',
        title: '三栏卡片',
        conclusion: '',
        status: 'done',
        sectionHtml:
          '<section><image-slot placeholder="图1"></image-slot><image-slot id="cover-hero" placeholder="重复ID"></image-slot><span data-studio-role="page-fraction">09 / 99</span></section>',
        budgetSec: 60,
        templateMeta: { id: 'cards-3', name: '三栏卡片', usage: '三栏', capacity: '3卡', images: '2张' },
      },
    ],
  });

  const { fullHtml: html } = renderDeckHtmlFromProject(project);
  assert.match(html, /<image-slot\b[^>]*\s+id="cover-hero"/);
  assert.match(html, /<image-slot\b[^>]*\s+id="tpl-cards-3-slot-1"/);
  assert.match(html, /<image-slot\b[^>]*\s+id="tpl-cards-3-cover-hero"/);
  assert.match(html, /data-studio-role="page-num">01</);
  assert.match(html, /data-studio-role="page-fraction">02 \/ 02</);
  assert.match(html, /品牌名称/, 'template sample brand placeholder must NOT be overwritten');

  const used = new Set<string>();
  const norm = normalizeTemplateImageSlotIds(
    '<section><image-slot slot-id="arch-main" placeholder="架构图"></image-slot></section>',
    'arch',
    used,
  );
  assert.match(norm, /<image-slot\b[^>]*\s+id="arch-main"/);
  assert.match(norm, /slot-id="arch-main"/, 'original slot-id attribute must remain intact while real id is inserted');
  assert.equal(extractSlotsFromSections([norm])[0]?.slotId, 'arch-main');
  assert.deepEqual(collectImageSlotIds(norm), ['arch-main']);

  const normDupAndDataSlotId = normalizeTemplateImageSlotIds(
    '<section><image-slot slot-id="arch-main" placeholder="重复位"></image-slot><image-slot data-slot-id="arch-sub" placeholder="子图"></image-slot></section>',
    'arch',
    used,
  );
  assert.match(normDupAndDataSlotId, /<image-slot\b[^>]*slot-id="arch-main"[^>]*\s+id="tpl-arch-arch-main"/);
  assert.match(normDupAndDataSlotId, /<image-slot\b[^>]*data-slot-id="arch-sub"[^>]*\s+id="arch-sub"/);
  assert.deepEqual(
    extractSlotsFromSections([normDupAndDataSlotId]).map((s) => s.slotId),
    ['tpl-arch-arch-main', 'arch-sub'],
  );
  assert.deepEqual(collectImageSlotIds(normDupAndDataSlotId), ['tpl-arch-arch-main', 'arch-sub']);
  assert.deepEqual(
    collectImageSlotIds('<section><image-slot slot-id="only-alias" data-id="other"></image-slot></section>'),
    [],
  );

  const [keptGen] = reconcileTemplateSections(
    ['<section data-studio-generating="1"><span data-studio-role="page-num">09</span></section>'],
    [{ id: 'gen' }],
  );
  assert.match(keptGen, />09</);
});

test('pickSurfaceColorForPageBg, extractTemplateThemeOverrides, and resolveDeckThemeTokens never assign dark surface to light canvas', () => {
  const accenturePalette = ['#A100FF', '#7500C0', '#000000', '#F4F4F5', '#FFFFFF'];
  assert.equal(pickSurfaceColorForPageBg('#FFFFFF', accenturePalette, '#A100FF'), '#F4F4F5');

  const tpl = makeTemplateProjectFixture();
  const overrides = extractTemplateThemeOverrides(tpl.templateDraft!);
  assert.equal(overrides['--bg'], '#FFFFFF');
  assert.equal(overrides['--accent'], '#A100FF');
  assert.equal(overrides['--surface'], '#F4F4F5', '--surface must pick light neutral #F4F4F5 instead of black #000000');

  const monochromeFallback = pickSurfaceColorForPageBg('#FFFFFF', ['#A100FF', '#7500C0', '#000000', '#FFFFFF'], '#A100FF');
  assert.notEqual(monochromeFallback.toUpperCase(), '#000000');
  assert.equal(monochromeFallback, '#F4F5F7');

  const darkSurface = pickSurfaceColorForPageBg('#0B0F19', ['#38BDF8', '#0284C7', '#1E293B', '#F8FAFC'], '#38BDF8');
  assert.equal(darkSurface, '#1E293B');

  const tokens = resolveDeckThemeTokens('azure-white', { '--bg': '#FFFFFF', '--accent': '#A100FF', '--surface': '#F4F4F5' });
  assert.equal(tokens['--surface'], '#F4F4F5');
});

test('sanitizeSectionHtml preserves benign inline layout CSS when neutralizing dangerous data:image/svg+xml or external URLs', () => {
  const input =
    '<section style="display:flex;padding:60px;background-image:url(\'data:image/svg+xml,<svg xmlns=http://www.w3.org/2000/svg></svg>\');background-color:#FFFFFF;"><div style="width:800px;background:url(https://evil.example/bg.png);color:#111111;">OK</div><span style="behavior:url(evil.htc);-moz-binding:url(x);">Safe</span></section>';
  const clean1 = sanitizeSectionHtml(input);
  const clean2 = sanitizeSectionHtml(clean1);

  assert.equal(clean1, clean2, 'sanitizeSectionHtml must be idempotent');
  assert.match(clean1, /display:\s*flex/i);
  assert.match(clean1, /padding:\s*60px/i);
  assert.match(clean1, /background-color:\s*#FFFFFF/i);
  assert.match(clean1, /width:\s*800px/i);
  assert.match(clean1, /color:\s*#111111/i);
  assert.doesNotMatch(clean1, /data:image\/svg\+xml/i);
  assert.doesNotMatch(clean1, /evil\.example/i);
  assert.doesNotMatch(clean1, /behavior\s*:/i);
  assert.doesNotMatch(clean1, /-moz-binding/i);
});

test('PDF page JPEG defaults are tuned to 960px / 0.72 quality', () => {
  assert.equal(PDF_PAGE_IMAGE_MAX_EDGE, 960);
  assert.equal(PDF_PAGE_IMAGE_JPEG_QUALITY, 0.72);
});

test('P1-8 & P2: template-source enforces asset/byte/CSS depth caps, broad-dir warnings, relPath traversal guards, and SVG sanitization', async () => {
  const work = mkdtempSync(path.join(tmpdir(), 'aside-tpl-source-guards-'));
  try {
    // 1. Asset count cap & total byte cap
    const srcDir = path.join(work, 'src');
    const destDir = path.join(work, 'dest');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(destDir, { recursive: true });
    const imgTags: string[] = [];
    for (let i = 0; i < 6; i++) {
      writeFileSync(path.join(srcDir, `p${i}.png`), Buffer.alloc(600, i + 1));
      imgTags.push(`<img src="p${i}.png">`);
    }
    const cappedCount = await importHtmlResources(imgTags.join(''), srcDir, destDir, { maxAssets: 3 });
    assert.equal(cappedCount.assets.length, 3);

    const destBytes = path.join(work, 'dest-bytes');
    mkdirSync(destBytes, { recursive: true });
    const cappedBytes = await importHtmlResources(imgTags.join(''), srcDir, destBytes, { maxTotalBytes: 1500 });
    assert.equal(cappedBytes.assets.length, 2, 'only 2x600=1200 bytes fit within 1500 byte budget');

    // 2. CSS @import recursion depth cap + sanitization
    const cssDir = path.join(work, 'css-depth');
    const cssDest = path.join(work, 'css-dest');
    mkdirSync(cssDir, { recursive: true });
    mkdirSync(cssDest, { recursive: true });
    writeFileSync(
      path.join(cssDir, 'l1.css'),
      '/* secret prompt injection */ @import "l2.css"; @im/**/port "https://evil.example/x.css"; .a{background:\\75 rl(https://evil.example/b.png);color:#111}',
    );
    writeFileSync(path.join(cssDir, 'l2.css'), '@import "l3.css"; .b{color:#222}');
    writeFileSync(path.join(cssDir, 'l3.css'), '@import "l4.css"; .c{color:#333}');
    writeFileSync(path.join(cssDir, 'l4.css'), '.d{color:#444}');
    const depthRes = await importHtmlResources(
      '<head><link rel="stylesheet" href="l1.css"></head><body><section>hi</section></body>',
      cssDir,
      cssDest,
      { maxCssDepth: 2 },
    );
    assert.equal(depthRes.assets.length, 2);
    assert.doesNotMatch(depthRes.agentReadable, /secret prompt injection|evil\.example|@import/i);
    assert.match(depthRes.agentReadable, /color:#111/);
    assert.match(depthRes.agentReadable, /color:#222/);
    assert.doesNotMatch(depthRes.agentReadable, /color:#333/);

    // 3. Broad user directory guard + explicit skipped-asset warnings
    const broadDir = path.join(work, 'Downloads');
    const companionDir = path.join(broadDir, 'deck_files');
    const otherDir = path.join(broadDir, 'other');
    const broadDest = path.join(work, 'broad-dest');
    mkdirSync(companionDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    mkdirSync(broadDest, { recursive: true });
    writeFileSync(path.join(companionDir, 'ok.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
    writeFileSync(path.join(broadDir, 'sibling-banner.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(path.join(otherDir, 'leak.css'), 'body{color:red}');

    const rawHtml =
      '<head><link rel="stylesheet" href="other/leak.css"></head><body><section><img src="./deck_files/ok.png"><img src="./sibling-banner.png"></section></body>';
    const broadRes = await importHtmlResources(rawHtml, broadDir, broadDest, {
      forceBroadRoot: true,
      htmlFileName: 'deck.html',
    });
    assert.equal(broadRes.assets.length, 1);
    assert.match(broadRes.assets[0], /src-ok-/);
    assert.doesNotMatch(broadRes.agentReadable, /color:red|src-sibling-banner|src-leak/);
    assert.equal(readdirSync(broadDest).length, 1);
    assert.deepEqual(broadRes.skippedBroadDirAssets, ['other/leak.css', './sibling-banner.png']);
    assert.ok(broadRes.warnings.length > 0);
    assert.match(broadRes.warnings[0], /sibling-banner\.png/);

    const cleanRes = await importHtmlResources(
      '<!doctype html><html><body><section><img src="./deck_files/ok.png"></section></body></html>',
      broadDir,
      broadDest,
      { forceBroadRoot: true, htmlFileName: 'deck.html' },
    );
    assert.equal(cleanRes.assets.length, 1);
    assert.equal(cleanRes.skippedBroadDirAssets.length, 0);
    assert.equal(cleanRes.warnings.length, 0);

    // 4. readHtmlDesignSourcePage rejects relPath traversal & ingestDesignSource sanitizes referenced .svg files
    const projDir = path.join(work, 'tpl-proj');
    const deckAssetsDir = path.join(projDir, 'deck', 'assets');
    mkdirSync(deckAssetsDir, { recursive: true });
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

    const normalDir = path.join(work, 'my-template-pack');
    mkdirSync(normalDir, { recursive: true });
    writeFileSync(
      path.join(normalDir, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>pwn()</script><circle cx="8" cy="8" r="6"/></svg>',
      'utf8',
    );
    const normalHtmlPath = path.join(normalDir, 'index.html');
    writeFileSync(
      normalHtmlPath,
      '<!doctype html><html><body><section><img src="./icon.svg"><h1>Design</h1></section></body></html>',
      'utf8',
    );
    const ingested = await ingestDesignSource(normalHtmlPath, projDir, deckAssetsDir);
    assert.equal(ingested.importWarnings, undefined);
    assert.equal(ingested.extractedAssets?.length, 1);
    const importedAssetSvg = readFileSync(path.join(projDir, 'deck', ingested.extractedAssets![0]), 'utf8');
    assert.doesNotMatch(importedAssetSvg, /<script|onload/i);
    assert.match(importedAssetSvg, /<circle\b/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
