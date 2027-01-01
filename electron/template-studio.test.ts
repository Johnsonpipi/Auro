import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { setUiLocale, uiLocale } from './i18n';
import {
  buildGeneratingSlideSection,
  buildStandardPageShell,
  checkSampleResidue,
  deleteCustomStylePackage,
  extractLayoutSection,
  isValidStyleId,
  listStyleCatalogs,
  readStyleDetail,
  reconcileDeckChrome,
  renameCustomStylePackage,
  saveCustomStylePackage,
  setCustomStylesRoot,
  slugifyStyleId,
  BUILTIN_STYLE_IDS,
} from './ppt-styles';
import { runStudioAgent, StudioAgentHost } from './studio-agent';
import {
  convertClaudeDesignHtml,
  ingestDesignSource,
  isClaudeDesignHtml,
  isTemplateCreationIntent,
  parseTemplateSlashCommand,
  publishableTemplateSlides,
  readHtmlDesignSourcePage,
} from './template-source';
import { StudioProject } from './types';
import { StudioService } from './studio-service';
import { loadStudioProject, studioDeckHtmlPath } from './studio-store';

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

test('parseTemplateSlashCommand & isTemplateCreationIntent strictly require explicit /template slash commands', () => {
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
  assert.equal(isTemplateCreationIntent('/template 提取设计系统'), true);

  // Regular prompts without slash command must NEVER accidentally enter template mode
  assert.equal(isTemplateCreationIntent('帮我把这份文档提取成一个新的 PPT 模板'), false);
  assert.equal(isTemplateCreationIntent('用这个模板做一份 15 分钟售前汇报方案'), false);
  assert.equal(isTemplateCreationIntent('/templates'), false);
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
