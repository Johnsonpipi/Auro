import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import JSZip from 'jszip';
import type { AgentMessage, AgentToolSpec, AgentTurnOptions, AgentTurnResult } from './llm-agent';
import * as styles from './ppt-styles';
import {
  customStylesRoot,
  deleteCustomStylePackage,
  getStyleCatalog,
  saveCustomStylePackage,
  setCustomStylesRoot,
} from './ppt-styles';
import { runStudioAgent, type StudioAgentHost } from './studio-agent';
import {
  allocateUniquePlaybookId,
  analyzeReferenceForPlaybook,
  customPlaybooksRoot,
  deleteCustomDeckPlaybook,
  exportCustomPlaybookToZipBuffer,
  getDeckPlaybook,
  importCustomPlaybookFromZipBuffer,
  isStandalonePlaybookZipBuffer,
  listDeckPlaybookCatalogItems,
  recommendDeckPlaybook,
  renameCustomDeckPlaybook,
  saveCustomDeckPlaybook,
  setCustomPlaybooksRoot,
} from './studio-playbooks';
import {
  assembleDeckForPptx,
  type DeckExportData,
  writeDeckPptxFile,
} from './studio-pptx-export';
import {
  exportCustomStyleToZipBuffer,
  importCustomStyleFromZipBuffer,
} from './style-archive';
import { ingestDesignSource, isDesignSourceExtension } from './template-source';
import type { StudioProject } from './types';

async function withTempCustomRoots<T>(
  fn: (dirs: { tmpDir: string; playbooksDir: string; stylesDir: string }) => Promise<T>,
): Promise<T> {
  const prevPlaybooks = customPlaybooksRoot();
  const prevStyles = customStylesRoot();
  const prevEnvPb = process.env.STUDIO_CUSTOM_PLAYBOOKS_ROOT;
  delete process.env.STUDIO_CUSTOM_PLAYBOOKS_ROOT;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'auro-pb-extract-'));
  const playbooksDir = path.join(tmpDir, 'playbooks');
  const stylesDir = path.join(tmpDir, 'styles');
  setCustomPlaybooksRoot(playbooksDir);
  setCustomStylesRoot(stylesDir);
  try {
    return await fn({ tmpDir, playbooksDir, stylesDir });
  } finally {
    if (prevEnvPb !== undefined) process.env.STUDIO_CUSTOM_PLAYBOOKS_ROOT = prevEnvPb;
    setCustomPlaybooksRoot(prevPlaybooks);
    setCustomStylesRoot(prevStyles);
    await rm(tmpDir, { recursive: true, force: true });
  }
}

test('ingestDesignSource(.pptx) + analyzeReferenceForPlaybook extract slide titles, step signals, speaker notes, and 5-8 representative pages', async () => {
  await withTempCustomRoots(async ({ tmpDir }) => {
    assert.equal(isDesignSourceExtension('sample-sop.pptx'), true);

    // Build a realistic 6-slide operational SOP .pptx with Speaker Notes
    const pptxData: DeckExportData = {
      patches: [],
      notes: {},
      warnings: [],
      slides: [
        {
          slideId: 's1',
          label: '封面',
          bg: 'FFFFFF',
          items: [
            {
              t: 'text',
              x: 120,
              y: 300,
              w: 1200,
              h: 90,
              align: 'left',
              paras: [{ L: 72, runs: [{ text: '临床检验设备标准操作手册', font: 'Noto Sans SC', weight: 700, size: 56, color: '0F172A', alpha: 1 }] }],
              name: 'cover-title',
            },
          ],
        },
        {
          slideId: 's2',
          label: '目录',
          bg: 'FFFFFF',
          items: [
            {
              t: 'text',
              x: 120,
              y: 120,
              w: 600,
              h: 60,
              align: 'left',
              paras: [{ L: 48, runs: [{ text: '目录 CONTENTS', font: 'Noto Sans SC', weight: 700, size: 40, color: '0F172A', alpha: 1 }] }],
              name: 'toc',
            },
          ],
        },
        ...[1, 2, 3].map((stepNo) => ({
          slideId: `step-${stepNo}`,
          label: `步骤 ${stepNo}`,
          bg: 'FFFFFF',
          items: [
            {
              t: 'text' as const,
              x: 80,
              y: 80,
              w: 1200,
              h: 56,
              align: 'left' as const,
              paras: [
                {
                  L: 44,
                  runs: [
                    {
                      text: `步骤 ${stepNo}：进入质控菜单并点击校准按钮`,
                      font: 'Noto Sans SC',
                      weight: 700,
                      size: 34,
                      color: '0F172A',
                      alpha: 1,
                    },
                  ],
                },
              ],
              name: 'title',
            },
            {
              t: 'text' as const,
              x: 80,
              y: 220,
              w: 1400,
              h: 220,
              align: 'left' as const,
              paras: [
                {
                  L: 34,
                  runs: [
                    {
                      text: `1. 打开 主菜单 ▸ 质控管理 ▸ 每日校准（快捷键 Ctrl + Shift + C） 2. 点击【开始自检】确认指示灯常绿`,
                      font: 'Noto Sans SC',
                      weight: 400,
                      size: 22,
                      color: '334155',
                      alpha: 1,
                    },
                  ],
                },
              ],
              name: 'body',
            },
          ],
        })),
        {
          slideId: 's6',
          label: '尾页',
          bg: 'FFFFFF',
          items: [
            {
              t: 'text',
              x: 120,
              y: 360,
              w: 800,
              h: 80,
              align: 'center',
              paras: [{ L: 60, runs: [{ text: 'THANK YOU', font: 'Noto Sans SC', weight: 700, size: 48, color: '0F172A', alpha: 1 }] }],
              name: 'closing',
            },
          ],
        },
      ],
    };

    const pptxPath = path.join(tmpDir, 'clinical-sop.pptx');
    await writeDeckPptxFile(pptxData, new Map(), pptxPath, {
      slidesMeta: [
        { id: 's1', cards: { guidance: { headline: '开场', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '欢迎参加设备实操培训。' } } },
        { id: 's2' },
        { id: 'step-1', cards: { guidance: { headline: '第一步校准', flow: [], keyFacts: ['等待自检 10 秒'], transition: '' }, verbatim: { script: '请大家先按 Ctrl+Shift+C 进入每日校准面板。' } } },
        { id: 'step-2', cards: { guidance: { headline: '第二步核对', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '确认试剂批号无误后点击开始自检。' } } },
        { id: 'step-3', cards: { guidance: { headline: '第三步归档', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '核对质控曲线达标后保存记录。' } } },
        { id: 's6' },
      ],
      playbookId: 'user-manual',
      deliveryMode: 'training',
    });

    const projDir = path.join(tmpDir, 'proj-1');
    const assetsDir = path.join(projDir, 'deck', 'assets');
    const source = await ingestDesignSource(pptxPath, projDir, assetsDir);
    assert.equal(source.kind, 'pptx');
    assert.equal(source.pageCount, 6);
    assert.ok(source.pagesSummary?.some((p) => p.notesSnippet?.includes('Ctrl+Shift+C')));

    const project: StudioProject = {
      id: 'proj-1',
      kind: 'template',
      title: '临床SOP模板',
      phase: 'intake',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
      deckVersion: 0,
      brief: { background: '', notes: '', files: [] },
      designSources: [source],
      slides: [],
      messages: [],
      revisions: {},
    };

    const analysis = analyzeReferenceForPlaybook(project);
    assert.equal(analysis.sourceSummary.origin, 'design-sources');
    assert.equal(analysis.sourceSummary.totalPages, 6);
    assert.equal(analysis.densityStats.hasSpeakerNotes, true);
    assert.ok(analysis.structureStats.numberedStepSlideRatio >= 0.5);
    assert.ok(analysis.structureStats.breadcrumbOrKeycapSlideRatio >= 0.5);
    assert.equal(analysis.inferredDefaults.defaultDeliveryMode, 'training');
    assert.equal(analysis.inferredDefaults.defaultChromeMode, 'compact');
    assert.equal(analysis.inferredDefaults.copyPolicy.allowActionStepList, true);
    assert.equal(analysis.inferredDefaults.copyPolicy.allowBreadcrumbArrows, true);
    assert.ok(analysis.inferredDefaults.recommendedArchetypes.includes('ui-walkthrough'));
    assert.ok(analysis.representativePages.length >= 5 && analysis.representativePages.length <= 8);
    assert.equal(analysis.representativePages[0].role, 'cover');
    assert.equal(analysis.representativePages.at(-1)?.role, 'closing');
  });
});

test('saveCustomDeckPlaybook, custom router triggerKeywords, rename, delete, and standalone .playbook.zip export/import', async () => {
  await withTempCustomRoots(async () => {
    // Built-in IDs cannot be overwritten
    await assert.rejects(
      () =>
        saveCustomDeckPlaybook({
          id: 'solution-pitch',
          name: '非法覆盖',
          summary: '测试内置保护',
          playbookMd: '## 规范正文\n- 第一章：背景与目标\n- 第二章：执行路径与量化指标要求',
        }),
      /不可覆盖内置体裁包/,
    );

    const saved = await saveCustomDeckPlaybook({
      id: 'quarterly-qbr',
      name: 'SaaS 季度经营复盘',
      summary: '面向管理层季度经营复盘（QBR）：核心指标达成对账、漏斗归因拆解与下季 OKR 资源取舍。',
      defaultDeliveryMode: 'live-talk',
      defaultChromeMode: 'standard',
      recommendedArchetypes: ['data-chart', 'comparison', 'argument'],
      triggerKeywords: ['季度复盘', '经营复盘', 'QBR'],
      copyPolicy: {
        requireConclusion: true,
        allowActionStepList: false,
        allowBreadcrumbArrows: false,
        titleMaxChars: 18,
      },
      playbookMd:
        '## 体裁规范：SaaS 季度经营复盘\n<script>alert(1)</script>\n- 第一章：北极星指标达成红绿灯总览\n- 第二章：增长与留存漏斗正负向归因\n- 第三章：下季度关键战役与资源配置',
    });

    assert.equal(saved.id, 'quarterly-qbr');
    assert.equal(saved.source, 'custom');
    assert.doesNotMatch(saved.playbookMd, /<script>/i);

    // Custom triggerKeywords route deterministically in 0ms!
    const route = recommendDeckPlaybook({
      userPrompt: '请帮我根据这份财报数据做一份 Q3 季度复盘 PPT',
    });
    assert.equal(route.playbookId, 'quarterly-qbr');
    assert.equal(route.confidence, 'explicit');

    // Export to standalone .playbook.zip
    const exported = await exportCustomPlaybookToZipBuffer('quarterly-qbr');
    assert.match(exported.defaultFileName, /\.playbook\.zip$/);
    assert.equal(await isStandalonePlaybookZipBuffer(exported.buffer), true);

    // Conflict detection ('ask') when playbook already exists
    const conflict = await importCustomPlaybookFromZipBuffer(exported.buffer, {
      conflictStrategy: 'ask',
      filePath: '/tmp/qbr.playbook.zip',
    });
    assert.equal(conflict.status, 'conflict');

    // 'copy' creates a second distinct custom playbook
    const copied = await importCustomPlaybookFromZipBuffer(exported.buffer, {
      conflictStrategy: 'copy',
    });
    assert.equal(copied.status, 'imported');
    if (copied.status === 'imported') {
      assert.notEqual(copied.playbook.id, 'quarterly-qbr');
      assert.match(copied.playbook.name, /导入/);
      await deleteCustomDeckPlaybook(copied.playbook.id);
    }

    // Rename & delete
    const renamed = await renameCustomDeckPlaybook('quarterly-qbr', '年度与季度经营复盘');
    assert.equal(renamed.name, '年度与季度经营复盘');
    assert.ok(listDeckPlaybookCatalogItems().some((i) => i.id === 'quarterly-qbr' && i.name === '年度与季度经营复盘'));

    // Reject zip-slip traversal inside playbook zip
    const evilZip = new JSZip();
    evilZip.file('../escape.txt', 'evil');
    evilZip.file('manifest.json', '{}');
    evilZip.file('playbook.md', 'test');
    const evilBuf = await evilZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(() => importCustomPlaybookFromZipBuffer(evilBuf), /路径穿越/);

    assert.equal(await deleteCustomDeckPlaybook('quarterly-qbr'), true);
    // Deleted custom ID silently falls back to solution-pitch
    assert.equal(getDeckPlaybook('quarterly-qbr').id, 'solution-pitch');
  });
});

test('bundled Visual Template + Companion Playbook .zip shares both visual design system & narrative genre across machines', async () => {
  await withTempCustomRoots(async () => {
    const pb = await saveCustomDeckPlaybook({
      id: 'hardware-launch',
      name: '旗舰硬件发布会',
      summary: '超大字金句、实机特写与 Bento 参数拼图体裁。',
      defaultDeliveryMode: 'live-talk',
      defaultChromeMode: 'no-conclusion',
      recommendedArchetypes: ['hero-feature', 'bento-grid'],
      triggerKeywords: ['硬件发布', '旗舰发布'],
      playbookMd:
        '## 旗舰硬件发布会体裁规范\n- 一页一核心突破，标题 ≤12 字高记忆点短句，核心参数用 Bento 拼图收口。',
    });

    const style = saveCustomStylePackage({
      styleId: 'aurora-keynote',
      name: '极光暗夜发布会',
      vibe: '深邃暗夜底色配电光青渐变高光',
      suitableFor: '智能硬件与旗舰新品发布会',
      accentColor: '#00E5FF',
      pageBg: '#070B14',
      palette: ['#00E5FF', '#070B14'],
      dnaSummary: '暗夜科技风',
      styleMd: '# 极光暗夜设计规范\n- 深色画布 #070B14',
      shellHtml:
        '<section style="width:1920px;height:1080px;background:#070B14;color:#FFFFFF;"><header>{{TITLE}}</header><!-- CONTENT_AREA --></section>',
      defaultPlaybookId: pb.id,
      layouts: [
        {
          meta: { id: 'cover', name: '发布会封面', usage: '开场页', capacity: '主副标题', images: '无' },
          sectionHtml: '<section style="width:1920px;height:1080px;background:#070B14;"><h1>品牌名称</h1></section>',
        },
      ],
    });
    assert.equal(style.defaultPlaybookId, 'hardware-launch');

    // Router automatically selects paired custom playbook when user picks this custom visual template!
    const pairedRoute = recommendDeckPlaybook({
      userPrompt: '帮我做一份新款智能手表介绍 PPT',
      preferredStyleId: 'aurora-keynote',
    });
    // Note: "介绍 PPT" doesn't hit EXPLICIT_PRODUCT_RE unless "产品介绍" is written; so preferredStyleId pairing wins!
    assert.equal(pairedRoute.playbookId, 'hardware-launch');

    // Export style .zip -> verify `playbook/manifest.json` & `playbook/playbook.md` are bundled inside!
    const exportedStyleZip = await exportCustomStyleToZipBuffer('aurora-keynote');
    const inspectedZip = await JSZip.loadAsync(exportedStyleZip.buffer);
    assert.ok(inspectedZip.file('playbook/manifest.json'), 'expected bundled playbook/manifest.json');
    assert.ok(inspectedZip.file('playbook/playbook.md'), 'expected bundled playbook/playbook.md');
    assert.equal(await isStandalonePlaybookZipBuffer(exportedStyleZip.buffer), false);

    // Simulate clean machine: delete BOTH visual template and custom playbook
    assert.equal(deleteCustomStylePackage('aurora-keynote'), true);
    assert.equal(await deleteCustomDeckPlaybook('hardware-launch'), true);
    assert.equal(getStyleCatalog('aurora-keynote'), null);
    assert.equal(getDeckPlaybook('hardware-launch').id, 'solution-pitch');

    // Import the single style .zip -> restores BOTH visual template AND companion playbook!
    const imported = await importCustomStyleFromZipBuffer(exportedStyleZip.buffer, {
      conflictStrategy: 'overwrite',
    });
    assert.equal(imported.status, 'imported');
    if (imported.status === 'imported') {
      assert.equal(imported.catalog.id, 'aurora-keynote');
      assert.equal(imported.catalog.defaultPlaybookId, 'hardware-launch');
      const restoredPb = getDeckPlaybook('hardware-launch');
      assert.equal(restoredPb.id, 'hardware-launch');
      assert.equal(restoredPb.source, 'custom');
      assert.equal(restoredPb.pairedStyleId, 'aurora-keynote');
    }
  });
});

test('bundled imports reject empty sanitized rules and roll back both directories on verification failure', async (t) => {
  await withTempCustomRoots(async ({ playbooksDir, stylesDir }) => {
    const makeBundle = (name: string, markdown?: string) => {
      const zip = new JSZip();
      zip.file('manifest.json', JSON.stringify({ id: 'paired-style', name, defaultPlaybookId: 'paired-rules' }));
      zip.file('layouts.html', '<!-- @layout cover | 封面 | 开场 --><section><h1>' + name + '</h1></section>');
      zip.file('playbook/manifest.json', JSON.stringify({ id: 'paired-rules', name, summary: '配套体裁' }));
      zip.file('playbook/playbook.md', markdown ?? '# ' + name + '\n' + '演示每个步骤时注明操作入口、按钮原文以及操作后的界面变化。'.repeat(2));
      return zip.generateAsync({ type: 'nodebuffer' });
    };
    const overwrite = { conflictStrategy: 'overwrite' as const };
    await importCustomStyleFromZipBuffer(await makeBundle('原版'), overwrite);
    const readPair = () => Promise.all([
      readFile(path.join(stylesDir, 'paired-style', 'manifest.json'), 'utf8'),
      readFile(path.join(stylesDir, 'paired-style', 'layouts.html'), 'utf8'),
      readFile(path.join(playbooksDir, 'paired-rules', 'manifest.json'), 'utf8'),
      readFile(path.join(playbooksDir, 'paired-rules', 'playbook.md'), 'utf8'),
    ]);
    const before = await readPair();
    const invalid = await makeBundle('无效', '<!-- This comment is deliberately longer than forty characters. -->');
    await assert.rejects(importCustomStyleFromZipBuffer(invalid, overwrite), /过短/);
    assert.deepEqual(await readPair(), before);

    const incoming = await makeBundle('新版');
    const realCatalog = styles.getStyleCatalog;
    const verify = t.mock.method(styles, 'getStyleCatalog', (id: string) => {
      assert.equal(realCatalog(id)?.name, '新版');
      assert.equal(getDeckPlaybook('paired-rules').name, '新版');
      return null;
    });
    await assert.rejects(importCustomStyleFromZipBuffer(incoming, overwrite), /读取失败/);
    verify.mock.restore();
    assert.deepEqual(await readPair(), before);
    assert.equal(getStyleCatalog('paired-style')?.name, '原版');
    assert.equal(getDeckPlaybook('paired-rules').name, '原版');
    assert.deepEqual(await readdir(stylesDir), ['paired-style']);
    assert.deepEqual(await readdir(playbooksDir), ['paired-rules']);

    const copied = await importCustomStyleFromZipBuffer(incoming, { conflictStrategy: 'copy' });
    assert.equal(copied.status, 'imported');
    assert.notEqual(copied.catalog.id, 'paired-style');
    assert.notEqual(copied.catalog.defaultPlaybookId, 'paired-rules');
    assert.equal(getDeckPlaybook(copied.catalog.defaultPlaybookId).pairedStyleId, copied.catalog.id);
    assert.deepEqual(await readPair(), before);
  });
});

test('Agent dual-extraction loop: extract_deck_playbook + save_deck_playbook in Template Workshop auto-binds templateDraft.defaultPlaybookId', async () => {
  await withTempCustomRoots(async () => {
    const project: StudioProject = {
      id: 'tpl-dual-1',
      kind: 'template',
      title: '医疗临床SOP样稿',
      phase: 'intake',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
      deckVersion: 0,
      brief: { background: '', notes: '', files: [] },
      designSources: [
        {
          id: 'ds-1',
          kind: 'pdf',
          name: '院感护理SOP标杆.pdf',
          relPath: 'design-sources/ds-1.pdf',
          pageCount: 5,
          createdAt: '2026-12-26T00:00:00.000Z',
          pagesSummary: [
            { page: 1, title: '重症护理标准作业程序', snippet: '适用科室与岗位资质要求' },
            { page: 2, title: '步骤 1：核对无菌包有效期与封条', snippet: '1. 检查指示卡变色均匀 2. 记录批号' },
            { page: 3, title: '步骤 2：执行七步洗手法与穿戴防护', snippet: '1. 佩戴护目镜 2. 检查气密性' },
            { page: 4, title: '异常情况应急处置流程', snippet: '如遇破损立即更换并上报质控组' },
            { page: 5, title: '培训考核签字确认', snippet: '考核人签字归档' },
          ],
        },
      ],
      templateDraft: {
        styleId: 'clinical-blue',
        name: '医疗洁净蓝模板',
        vibe: '医疗级高对比洁净蓝白规范',
        suitableFor: '医院临床培训与医疗 SOP',
        accentColor: '#0284C7',
        pageBg: '#FFFFFF',
        palette: ['#0284C7', '#FFFFFF'],
        dnaSummary: '洁净医疗蓝白卡片',
        styleMd: '# 医疗洁净蓝',
        shellHtml: '<section><!-- CONTENT_AREA --></section>',
        sampleTextTokens: ['品牌名称'],
        keepTextTokens: ['目录'],
        extractPlaybookRequested: true,
      },
      slides: [],
      messages: [],
      revisions: {},
    };

    let savedProjectCount = 0;
    const host: StudioAgentHost = {
      project,
      saveProject: async () => {
        savedProjectCount += 1;
      },
      emitStateChanged: async () => {},
      setProgress: () => {},
      writeDeckAndSyncCanvas: async () => {},
      focusSlide: () => {},
      pushRevision: () => {},
      inspectDeck: async () => ({
        report: { ok: true, total: 0, problems: [], residue: [], warnings: [], checkedAt: new Date().toISOString() },
        slotSizes: {},
      }),
      captureSlideScreenshot: async () => ({
        width: 1920,
        height: 1080,
        mimeType: 'image/jpeg',
        base64Jpeg: '',
        slideLabel: '01',
      }),
      generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
      generateSingleSlideFromSpec: async () => ({ sectionHtml: '<section>ok</section>' }),
    };

    let turn = 0;
    const fakeRunner = async (
      _sys: string,
      messages: AgentMessage[],
      tools: AgentToolSpec[],
      _opts: AgentTurnOptions,
    ): Promise<AgentTurnResult> => {
      assert.ok(tools.some((t) => t.name === 'extract_deck_playbook'));
      assert.ok(tools.some((t) => t.name === 'save_deck_playbook'));
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'c1', name: 'extract_deck_playbook', args: { sourceId: 'ds-1' } }],
        };
      }
      if (turn === 2) {
        const lastTool = messages.filter((m) => m.role === 'tool').at(-1)!;
        const out = lastTool.results[0].output;
        assert.equal(out.ok, true);
        assert.equal((out.sourceSummary as { totalPages: number }).totalPages, 5);
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'c2',
              name: 'save_deck_playbook',
              args: {
                id: 'clinical-nursing-sop',
                name: '医疗临床标准操作 SOP',
                summary: '面向医疗护理与临床实操培训：前置资质核查、编号无菌步骤与应急处置闭环。',
                defaultDeliveryMode: 'training',
                defaultChromeMode: 'compact',
                recommendedArchetypes: ['prereq-checklist', 'ui-walkthrough', 'troubleshoot-faq'],
                triggerKeywords: ['临床SOP', '护理培训', '医疗操作手册'],
                allowActionStepList: true,
                requireConclusion: false,
                titleMaxChars: 18,
                playbookMd:
                  '## 医疗临床标准操作 SOP 体裁规范\n- 第一章：适用岗位与无菌物资前置核查\n- 第二章：分步标准操作规程与核对点\n- 第三章：不良事件应急处置与考核确认',
              },
            },
          ],
        };
      }
      return {
        text: '已同步提取并保存配套叙事体裁包《医疗临床标准操作 SOP》，并自动绑定至当前医疗模板。',
        thinking: '',
        toolCalls: [],
      };
    };

    const reply = await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '同时提取这套文档的叙事体裁并保存',
      turnRunner: fakeRunner,
      onTurnUpdate: () => {},
      signal: new AbortController().signal,
    });

    assert.match(reply.text, /医疗临床标准操作 SOP/);
    assert.equal(project.templateDraft?.defaultPlaybookId, 'clinical-nursing-sop');
    assert.ok(savedProjectCount >= 1);
    const loadedPb = getDeckPlaybook('clinical-nursing-sop');
    assert.equal(loadedPb.id, 'clinical-nursing-sop');
    assert.equal(loadedPb.pairedStyleId, 'clinical-blue');
  });
});

test('Regression (P2 #3, #4, #5, #6): archive atomicity & formatVersion guard, Deck-mode PPTX brief notes split, and 0ms image dimension prefill + dual-extract propagation', async () => {
  await withTempCustomRoots(async ({ tmpDir }) => {
    // 1. P2 #4a: Reject future formatVersion in standalone playbook .zip
    const futureZip = new JSZip();
    futureZip.file(
      'manifest.json',
      JSON.stringify({
        id: 'future-pb',
        formatVersion: 99,
        name: '未来版本体裁',
        summary: '用于测试版本上限拦截',
      }),
    );
    futureZip.file('playbook.md', '## 未来体裁规范正文\n- 第一章：背景与目标定义\n- 第二章：核心原则与版面要求');
    const futureBuf = await futureZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(() => importCustomPlaybookFromZipBuffer(futureBuf), /不支持的体裁包版本/);

    // 2. P2 #4b: Reject half-present `playbook/` directory AND ensure failed style import leaves zero orphan playbook
    const halfPbStyleZip = new JSZip();
    halfPbStyleZip.file('manifest.json', JSON.stringify({ id: 'half-style', name: '半残包模板' }));
    halfPbStyleZip.file(
      'layouts.html',
      '<!-- @layout id="cover" name="封面" usage="开场" capacity="标题" images="无" --><section><h1>封面</h1></section>',
    );
    halfPbStyleZip.file('playbook/manifest.json', JSON.stringify({ id: 'orphan-pb', name: '孤儿体裁', summary: '简介' }));
    const halfBuf = await halfPbStyleZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(() => importCustomStyleFromZipBuffer(halfBuf), /playbook\/ 目录不完整/);

    const badLayoutsWithValidPbZip = new JSZip();
    badLayoutsWithValidPbZip.file('manifest.json', JSON.stringify({ id: 'bad-style', name: '损坏版式模板' }));
    badLayoutsWithValidPbZip.file('layouts.html', '<div>缺少合法 layout section</div>');
    badLayoutsWithValidPbZip.file(
      'playbook/manifest.json',
      JSON.stringify({ id: 'should-not-install', name: '不应残留体裁', summary: '测试回滚原子性' }),
    );
    badLayoutsWithValidPbZip.file(
      'playbook/playbook.md',
      '## 不应残留的体裁规范\n- 第一章：当模板导入失败时绝不能在本地留下孤立体裁目录。',
    );
    const badStyleBuf = await badLayoutsWithValidPbZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(() => importCustomStyleFromZipBuffer(badStyleBuf), /未解析到有效版式/);
    assert.equal(
      listDeckPlaybookCatalogItems().some((p) => p.id === 'should-not-install'),
      false,
      'Failed style .zip import must never leave an orphan playbook installed',
    );

    // 3. P2 #6: Deck-mode PPTX brief format (`## P01 标题` + `### 页面正文` + `### 原演讲者备注`) splits speaker notes cleanly
    const pptxBriefMd = [
      '# 原 PPT 提取内容：季度经营复盘',
      '',
      '- 原文件：Q3复盘.pptx',
      '- 页数：共 4 页（可见 4 页）',
      '',
      '## P01 Q3 季度经营复盘',
      '',
      '### 页面正文',
      '核心指标与增长归因',
      '',
      '### 原演讲者备注',
      '各位管理层下午好，今天用十五分钟对齐三季度经营数据与四季度资源投放优先级。',
      '',
      '## P02 ARR 净增提升 38%，获客回收期压降至 7 个月',
      '> 本页包含原图：原PPT-P02-图1.png',
      '',
      '### 页面正文',
      '| 指标 | Q2 | Q3 |\n| ARR 增速 | 24% | 38% |',
      '',
      '### 原演讲者备注',
      '重点看华东大客户续费率拉动了整体净留存率，口播补充各行业客单价拆分。',
      '',
      '## P03 渠道漏斗归因与短板修复动作',
      '',
      '### 页面正文',
      '线索转化率提升 12%，试用激活仍需缩短首日配置链路',
      '',
      '## P04 下季度三大必赢战役与预算边界',
      '',
      '### 页面正文',
      '聚焦政企直客与自助激活闭环',
    ].join('\n');

    const briefProject: StudioProject = {
      id: 'proj-pptx-brief',
      title: 'Q3复盘',
      phase: 'intake',
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
      deckVersion: 0,
      brief: {
        background: '',
        notes: '',
        files: [{ name: '原PPT提取-季度经营复盘.md', chars: pptxBriefMd.length, text: pptxBriefMd }],
      },
      slides: [],
      messages: [],
      revisions: {},
    };
    const briefAnalysis = analyzeReferenceForPlaybook(briefProject);
    assert.equal(briefAnalysis.sourceSummary.origin, 'brief-files');
    assert.equal(briefAnalysis.sourceSummary.totalPages, 4);
    assert.equal(briefAnalysis.densityStats.hasSpeakerNotes, true);
    assert.equal(briefAnalysis.densityStats.notesCoverageRatio, 0.5);
    // Body snippet must NOT contain the speaker notes text or `### 原演讲者备注` header!
    for (const rep of briefAnalysis.representativePages) {
      assert.doesNotMatch(rep.snippet, /原演讲者备注|各位管理层下午好/);
    }

    // 4. P2 #3 & #5: StudioService pre-fills uploaded image dimensions in 0ms, propagates extractPlaybook with custom prompt, and preserves defaultPlaybookId on fork
    const { StudioService } = await import('./studio-service');
    const { encodePng } = await import('./studio-pptx-export');
    const prevStudioRoot = process.env.STUDIO_TEST_ROOT;
    process.env.STUDIO_TEST_ROOT = path.join(tmpDir, 'studio-projects');
    try {
      const tallPngBuf = encodePng(10, 25, Buffer.alloc(10 * 25 * 4, 180)); // H/W = 2.5 > 1.8!
      const tallDataUrl = `data:image/png;base64,${tallPngBuf.toString('base64')}`;

      const svc = new StudioService({
        agentRunner: async (p) => ({
          id: 'm-agent',
          role: 'assistant',
          text: `extractRequested=${Boolean(p.host.project.templateDraft?.extractPlaybookRequested)}`,
          createdAt: new Date().toISOString(),
        }),
      });

      // Custom prompt + extractPlaybook: true -> both custom prompt AND extractPlaybookRequested: true are preserved!
      const tplStarted = await svc.startTemplateProject({
        prompt: '请保持冷峻极简风',
        extractPlaybook: true,
        autoRunAgent: true,
      });
      assert.ok(tplStarted?.projectId);
      while ((await svc.state()).running) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const tplState = await svc.state();
      assert.equal(tplState.project?.templateDraft?.extractPlaybookRequested, true);

      // Forking a custom style with defaultPlaybookId preserves defaultPlaybookId on templateDraft
      await saveCustomDeckPlaybook({
        id: 'forked-sop-pb',
        name: '可继承SOP体裁',
        summary: '验证复制定制模板保留体裁绑定',
        playbookMd: '## 可继承 SOP 体裁规范\n- 第一章：前置检查清单\n- 第二章：分步操作与预期反馈',
      });
      saveCustomStylePackage({
        styleId: 'fork-src-style',
        name: '源定制模板',
        vibe: '简洁蓝白',
        suitableFor: '培训手册',
        accentColor: '#2563EB',
        pageBg: '#FFFFFF',
        styleMd: '# 规范',
        shellHtml: '<section><!-- CONTENT_AREA --></section>',
        defaultPlaybookId: 'forked-sop-pb',
        layouts: [
          {
            meta: { id: 'cover', name: '封面', usage: '封面', capacity: '标题', images: '无' },
            sectionHtml: '<section><h1>封面</h1></section>',
          },
        ],
      });
      const forked = await svc.forkStyleToTemplate('fork-src-style', '副本模板');
      assert.ok(forked?.projectId);
      const forkedState = await svc.state();
      assert.equal(forkedState.project?.templateDraft?.defaultPlaybookId, 'forked-sop-pb');

      // Uploading an image immediately records 0ms pixel dimensions (width=10, height=25) without inspect_uploaded_media!
      await svc.createProject('长图尺寸预填测试', 'cobalt-white');
      const attached = await svc.attachUploadedImages([{ name: 'tall-capture.png', dataUrl: tallDataUrl }]);
      assert.equal(attached.length, 1);
      assert.equal(attached[0].width, 10);
      assert.equal(attached[0].height, 25);

      // Custom playbook saving/allocation must protect all 4 new built-in IDs from hijacking
      for (const builtinId of ['work-review', 'industry-research', 'keynote-speech', 'tech-review'] as const) {
        const allocated = allocateUniquePlaybookId(builtinId);
        assert.notEqual(allocated, builtinId, `allocateUniquePlaybookId must not return built-in ID ${builtinId}`);
        await assert.rejects(
          () =>
            saveCustomDeckPlaybook({
              id: builtinId,
              name: '伪装内置体裁',
              summary: '尝试覆盖内置体裁 ID',
              playbookMd:
                '## 伪装体裁规范\n1. 这段文本长度超过四十个字符，用来测试内置体裁 ID 保护机制是否生效。',
            }),
          /不可覆盖内置/,
        );
      }
    } finally {
      if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
      else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
    }
  });
});
