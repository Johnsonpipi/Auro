import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import type { AgentMessage, AgentTurnOptions, AgentTurnResult } from './llm-agent';
import {
  assembleDeckHtml,
  buildStudioCoverHtml,
  BUILTIN_STYLE_IDS,
  extractLayoutSection,
  readStyleDetail,
  reconcileDeckChrome,
  sanitizeSvgContent,
  saveCustomStylePackage,
  setCustomStylesRoot,
  styleDir,
} from './ppt-styles';
import { runStudioAgent } from './studio-agent';
import { deriveHubProjectTitle, StudioService } from './studio-service';
import {
  exportCustomStyleToZipBuffer,
  importCustomStyleFromZipBuffer,
} from './style-archive';
import {
  listStudioProjects,
  loadStudioProject,
  saveStudioProject,
  studioDeckDir,
  studioDeckHtmlPath,
  summarizeStudioProject,
  writeDeckHtmlFromProject,
} from './studio-store';
import type { StudioChatMessage, StudioProject } from './types';

let tmpRoot = '';
let fixtureDir = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-hub-test-'));
  fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'studio-hub-fixtures-'));
  process.env.STUDIO_TEST_ROOT = tmpRoot;
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
  if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
});

function makeEmptyProject(id: string, title = '默认方案'): StudioProject {
  return {
    id,
    title,
    phase: 'intake',
    createdAt: '2026-11-15T06:00:00.000Z',
    updatedAt: '2026-11-15T06:00:00.000Z',
    deckVersion: 0,
    brief: { background: '', notes: '', files: [] },
    slides: [],
    messages: [],
    revisions: {},
  };
}

test('summarizeStudioProject extracts cover metadata for ready decks, outline drafts, and skipped slides', () => {
  // 1. Ready deck with slides (no separate outline slides needed, or both present)
  const readyProject: StudioProject = {
    ...makeEmptyProject('hubsumready01', '学校智能体建设方案'),
    phase: 'ready',
    deckVersion: 3,
    outline: {
      projectName: '学校智能体建设方案',
      audience: '分管校长',
      positioning: '校内私有化辅助教学底座',
      coreBase: '学科知识图谱',
      boundaries: [],
      styleId: 'azure-white',
      brandName: '墨屿书社',
      talkSec: 900,
      qaSec: 600,
      slides: [],
    },
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '汇报封面',
        title: '示范学校教学辅助智能体方案',
        conclusion: '分阶段赋能课堂与自习全流程质控',
        status: 'done',
        sectionHtml: '<section>1</section>',
        budgetSec: 45,
      },
      {
        id: 's2',
        layoutId: 'cards-3',
        chapter: '痛点评估',
        title: '三大业务断层制约质控效率',
        conclusion: '',
        status: 'done',
        sectionHtml: '<section>2</section>',
        budgetSec: 60,
      },
      {
        id: 's3',
        layoutId: 'cards-5',
        chapter: '总体架构',
        title: '非侵入式叠加总体架构',
        conclusion: '',
        skip: true,
        status: 'done',
        sectionHtml: '<section>3</section>',
        budgetSec: 60,
      },
      {
        id: 's4',
        layoutId: 'closing',
        chapter: '结语',
        title: '三阶段稳步上线计划',
        conclusion: '',
        status: 'done',
        sectionHtml: '<section>4</section>',
        budgetSec: 45,
      },
    ],
  };

  const readySummary = summarizeStudioProject(readyProject);
  assert.equal(readySummary.deckVersion, 3);
  assert.equal(readySummary.hasDeckHtml, false); // deck/index.html not written to disk yet
  assert.equal(readySummary.styleId, 'azure-white');
  assert.deepEqual(readySummary.cover, {
    kicker: '汇报封面',
    headline: '示范学校教学辅助智能体方案',
    conclusion: '分阶段赋能课堂与自习全流程质控',
    outlineTitles: ['示范学校教学辅助智能体方案', '三大业务断层制约质控效率', '三阶段稳步上线计划'],
  });

  // 2. Outline draft with 6 outline slides (1 skipped) -> caps outlineTitles at 4 visible titles
  const draftProject: StudioProject = {
    ...makeEmptyProject('hubsumdraft02', '集团数据治理三年行动规划'),
    phase: 'outline',
    outline: {
      projectName: '集团数据治理三年行动规划',
      audience: '数字化委员会',
      positioning: '盘活全域数据资产驱动业务增长',
      coreBase: '湖仓一体底座',
      boundaries: [],
      styleId: 'navy-red-paper',
      brandName: '数科集团',
      talkSec: 1200,
      qaSec: 600,
      slides: [
        {
          id: 'o1',
          chapter: '',
          title: '跳过备选封面',
          layoutId: 'cover',
          conclusion: '被跳过',
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 30,
          skip: true,
        },
        {
          id: 'o2',
          chapter: '',
          title: '数据治理三年总体蓝图',
          layoutId: 'cover',
          conclusion: '三年三步走实现主数据同源共享',
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 45,
        },
        {
          id: 'o3',
          chapter: '现状痛点',
          title: '跨板块口径不一导致决策滞后',
          layoutId: 'cards-3',
          conclusion: '',
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 60,
        },
        {
          id: 'o4',
          chapter: '平台架构',
          title: '湖仓一体与实时血缘治理底座',
          layoutId: 'cards-5',
          conclusion: '',
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 60,
        },
        {
          id: 'o5',
          chapter: '安全合规',
          title: '分级分类权限隔离与脱敏审计',
          layoutId: 'cards-3',
          conclusion: '',
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 60,
        },
        {
          id: 'o6',
          chapter: '收尾',
          title: '里程碑与价值闭环',
          layoutId: 'closing',
          conclusion: '',
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 45,
        },
      ],
    },
  };

  const draftSummary = summarizeStudioProject(draftProject);
  assert.equal(draftSummary.deckVersion, 0);
  assert.deepEqual(draftSummary.cover, {
    kicker: '盘活全域数据资产驱动业务增长', // firstOutline.chapter is empty -> falls back to outline.positioning
    headline: '数据治理三年总体蓝图', // first visible outline slide (o1 skipped -> o2)
    conclusion: '三年三步走实现主数据同源共享',
    outlineTitles: [
      '数据治理三年总体蓝图',
      '跨板块口径不一导致决策滞后',
      '湖仓一体与实时血缘治理底座',
      '分级分类权限隔离与脱敏审计',
    ],
  });

  // 3. Edge case: all slides marked skip -> firstSlide falls back to slides[0], visible outlineTitles is empty
  const allSkipped: StudioProject = {
    ...makeEmptyProject('hubsumskip03', '全跳过测试'),
    phase: 'ready',
    slides: [
      {
        id: 'sk1',
        layoutId: 'cover',
        chapter: '首章',
        title: '唯一隐藏封面',
        conclusion: '兜底结论',
        skip: true,
        status: 'done',
        sectionHtml: '<section data-deck-skip>1</section>',
        budgetSec: 30,
      },
    ],
  };
  const skipSummary = summarizeStudioProject(allSkipped);
  assert.deepEqual(skipSummary.cover, {
    kicker: '首章',
    headline: '唯一隐藏封面',
    conclusion: '兜底结论',
    outlineTitles: [],
  });
});

test('deriveHubProjectTitle handles book-title quotes, conversational sentences, doc attachments, and empty fallback', () => {
  // 1. 《...》 inner title takes top priority
  assert.equal(
    deriveHubProjectTitle('请帮我结合上传文档规划一份《智慧园区零碳微电网建设方案》，汇报时长 15 分钟'),
    '智慧园区零碳微电网建设方案',
  );

  // 2. Conversational prefix stripping + clause splitting + 28-char cap
  assert.equal(
    deriveHubProjectTitle('请帮我根据这份需求材料，准备一份示范学校研修全流程质控方案，面向信息中心主任'),
    '示范学校研修全流程质控方案',
  );
  assert.equal(
    deriveHubProjectTitle('麻烦替我制作一套政企云原生安全运营中心汇报。重点突出权限边界'),
    '政企云原生安全运营中心汇报',
  );
  const longClean = deriveHubProjectTitle(
    '国家级区域校园大数据互联互通与教学科研协同平台一期建设总体汇报方案，面向教育局领导',
  );
  assert.equal(longClean.length, 28);
  assert.equal(longClean, '国家级区域校园大数据互联互通与教学科研协同平台一期建设总');

  // 3. Doc-only attachment fallback when prompt is empty or purely a verb prefix
  assert.equal(
    deriveHubProjectTitle('   ', [
      { kind: 'image', name: 'logo.png' },
      { kind: 'doc', name: '2026年度智慧学校建设可行性研究报告.docx' },
    ]),
    '2026年度智慧学校建设可行性研究报告',
  );

  // 4. Empty / image-only fallback
  assert.equal(deriveHubProjectTitle('', [{ kind: 'image', name: 'screenshot.png' }]), '新建演示方案');
  assert.equal(deriveHubProjectTitle('   ', []), '新建演示方案');
});

test('StudioService.inspectHubPaths classifies docs and images with base64 dataUrls and warns on unsupported formats', async () => {
  const mdPath = path.join(fixtureDir, '方案背景.markdown');
  const pngPath = path.join(fixtureDir, 'arch.png');
  const svgPath = path.join(fixtureDir, '校徽标识.svg');
  const zipPath = path.join(fixtureDir, 'archive.zip');

  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fakeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>', 'utf8');

  await writeFile(mdPath, '# 背景说明\n核心建设目标：分阶段对接现有系统。', 'utf8');
  await writeFile(pngPath, fakePng);
  await writeFile(svgPath, fakeSvg);
  await writeFile(zipPath, 'PK\x03\x04');

  const svc = new StudioService();
  const warnings: string[] = [];
  svc.on('notice', (n: { kind: string; text: string }) => {
    if (n.kind === 'warning') warnings.push(n.text);
  });

  const inspected = await svc.inspectHubPaths([mdPath, pngPath, zipPath, svgPath]);
  assert.equal(inspected.length, 3);

  assert.equal(inspected[0].kind, 'doc');
  assert.equal(inspected[0].name, '方案背景.markdown');
  assert.equal(inspected[0].filePath, mdPath);
  assert.equal(inspected[0].dataUrl, undefined);

  assert.equal(inspected[1].kind, 'image');
  assert.equal(inspected[1].name, 'arch.png');
  assert.equal(inspected[1].dataUrl, `data:image/png;base64,${fakePng.toString('base64')}`);

  assert.equal(inspected[2].kind, 'image');
  assert.equal(inspected[2].name, '校徽标识.svg');
  assert.equal(inspected[2].dataUrl, `data:image/svg+xml;base64,${fakeSvg.toString('base64')}`);

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /不支持的文件格式已跳过：archive\.zip/);
});

test('StudioService.startFromHub attaches docs + local/base64 images + logo, exposes uploadedImages to Agent, and renameProject persists cleanly', async () => {
  const docPath = path.join(fixtureDir, '研修业务需求.md');
  const logoPath = path.join(fixtureDir, '墨屿书社-校徽Logo.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const pastedSvgContent = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="20" height="20"/></svg>';
  const pastedDataUrl = `data:image/svg+xml;base64,${Buffer.from(pastedSvgContent, 'utf8').toString('base64')}`;

  await writeFile(docPath, '# 智慧研修平台需求\n\n面向技术部汇报，不改动 LMS 库表。', 'utf8');
  await writeFile(logoPath, pngBytes);

  let releaseAgentGate!: () => void;
  const agentGate = new Promise<void>((resolve) => {
    releaseAgentGate = resolve;
  });

  const capturedContexts: string[] = [];
  let readBriefOutput: unknown = null;

  const svc = new StudioService({
    agentRunner: async (agentParams) => {
      await agentGate;
      let turn = 0;
      return runStudioAgent({
        ...agentParams,
        turnRunner: async (_sys: string, msgs: AgentMessage[], _tools: unknown, _opts: AgentTurnOptions): Promise<AgentTurnResult> => {
          turn += 1;
          if (turn === 1) {
            capturedContexts.push(msgs[0].role === 'user' ? msgs[0].text : '');
            return {
              text: '',
              thinking: '',
              toolCalls: [{ id: 'tb-1', name: 'read_brief', args: { action: 'overview' } }],
            };
          }
          const lastMsg = msgs[msgs.length - 1];
          if (lastMsg?.role === 'tool') {
            readBriefOutput = lastMsg.results[0]?.output;
          }
          const replyText: StudioChatMessage['text'] = '已结合您上传的资料与校徽图片整理好方案脉络。';
          return { text: replyText, thinking: '', toolCalls: [] };
        },
      });
    },
  });

  // Launch from Hub with empty prompt -> should derive title from doc attachment & synthesize effectivePrompt
  const startRes = await svc.startFromHub({
    prompt: '   ',
    styleId: 'teal-paper',
    attachments: [
      { id: 'hub-doc-1', kind: 'doc', name: '研修业务需求.md', filePath: docPath },
      { id: 'hub-img-logo', kind: 'image', name: '墨屿书社-校徽Logo.png', filePath: logoPath },
      { id: 'hub-img-paste', kind: 'image', name: '系统架构草图.svg', dataUrl: pastedDataUrl },
    ],
  });

  // Must return immediately while background sendChat is still in-flight
  assert.ok(startRes && startRes.projectId);
  assert.equal(svc.isRunning, true);

  // Starting another Hub session while running must return null
  const blockedStart = await svc.startFromHub({
    prompt: '并发测试',
    styleId: 'cobalt-white',
    attachments: [],
  });
  assert.equal(blockedStart, null);

  // Release the Agent gate and wait for background turn to settle
  releaseAgentGate();
  await svc.waitForIdle();
  assert.equal(svc.isRunning, false);

  const project = svc.project!;
  assert.equal(project.id, startRes.projectId);
  assert.equal(project.title, '研修业务需求');
  assert.equal(project.outline?.styleId, 'teal-paper');

  // Verify NO boilerplate welcome message: messages[0] is cleanly the synthesized user prompt!
  assert.equal(project.messages.length, 2);
  assert.equal(project.messages[0].role, 'user');
  assert.equal(project.messages[0].text, '请根据我上传的参考资料，制作完整的演示文稿 PPT。');
  assert.equal(project.messages[1].role, 'assistant');

  // Verify doc & uploaded images persisted on disk and logo auto-bound
  assert.equal(project.brief.files.length, 1);
  assert.equal(project.brief.files[0].name, '研修业务需求.md');
  assert.equal(project.uploadedImages?.length, 2);

  const [logoImg, pastedImg] = project.uploadedImages!;
  assert.equal(logoImg.isLogo, true);
  assert.match(logoImg.assetRelPath, /^assets\/user-\d+-1-logo\.png$/);
  assert.equal(project.outline?.logoAsset, logoImg.assetRelPath);
  assert.equal(existsSync(path.join(studioDeckDir(project.id), logoImg.assetRelPath)), true);

  assert.equal(pastedImg.isLogo, false);
  assert.match(pastedImg.assetRelPath, /^assets\/user-\d+-2-img\.svg$/);
  const savedSvg = await readFile(path.join(studioDeckDir(project.id), pastedImg.assetRelPath), 'utf8');
  assert.equal(savedSvg, sanitizeSvgContent(pastedSvgContent));

  // Verify Agent saw exact assets/... paths and original filenames in both initial context & read_brief tool
  assert.equal(capturedContexts.length, 1);
  assert.ok(capturedContexts[0].includes('墨屿书社-校徽Logo.png'));
  assert.ok(capturedContexts[0].includes(logoImg.assetRelPath));
  assert.ok(capturedContexts[0].includes('系统架构草图.svg'));
  assert.ok(capturedContexts[0].includes(pastedImg.assetRelPath));

  const briefObj = readBriefOutput as { uploadedImages?: { name: string; assetRelPath: string }[] };
  assert.equal(briefObj.uploadedImages?.length, 2);
  assert.equal(briefObj.uploadedImages?.[0].assetRelPath, logoImg.assetRelPath);

  // Verify renameProject on draft (no slides yet)
  await svc.renameProject(project.id, '  智慧研修全流程质控方案（正式版）  ');
  assert.equal(svc.project?.title, '智慧研修全流程质控方案（正式版）');
  assert.equal(svc.project?.outline?.projectName, '智慧研修全流程质控方案（正式版）');

  const reloadedDraft = await loadStudioProject(project.id);
  assert.equal(reloadedDraft?.title, '智慧研修全流程质控方案（正式版）');
  assert.equal(reloadedDraft?.outline?.projectName, '智慧研修全流程质控方案（正式版）');

  // Populate a slide, write deck HTML, then test renameProject on a ready deck (updates deck/index.html & emits canvas sync)
  project.phase = 'ready';
  project.slides = [
    {
      id: 'sl-cover',
      layoutId: 'cover',
      chapter: '封面',
      title: '智慧研修质控汇报',
      conclusion: '分阶段叠加增强',
      status: 'done',
      sectionHtml: extractLayoutSection('teal-paper', 'cover', { stripSlotSrc: true, slotPrefix: 'p01' }),
      budgetSec: 45,
    },
  ];
  await writeDeckHtmlFromProject(project);
  const versionBeforeRename = project.deckVersion;

  let canvasSynced = false;
  svc.once('rail-reconciled', () => {
    canvasSynced = true;
  });

  await svc.renameProject(project.id, '示范学校研修数字化升级汇报');
  assert.equal(canvasSynced, true);
  assert.equal(project.deckVersion, versionBeforeRename + 1);

  const deckHtml = await readFile(studioDeckHtmlPath(project.id), 'utf8');
  assert.ok(deckHtml.includes('示范学校研修数字化升级汇报'));

  const listed = await listStudioProjects();
  const found = listed.find((p) => p.id === project.id);
  assert.equal(found?.title, '示范学校研修数字化升级汇报');
  assert.equal(found?.deckVersion, project.deckVersion);
  assert.equal(found?.hasDeckHtml, true);
});

test('buildStudioCoverHtml renders faithful single-slide cover across all 3 style libraries and skips hidden first slides', async () => {
  for (const styleId of BUILTIN_STYLE_IDS) {
    const coverSec = extractLayoutSection(styleId, 'cover', { stripSlotSrc: false, slotPrefix: 'p01' });
    const secondSec = extractLayoutSection(styleId, 'toc', { stripSlotSrc: true, slotPrefix: 'p02' });
    const reconciled = reconcileDeckChrome(
      [
        coverSec.replace(/<\/section>/i, '<!-- COVER_MARKER_01 --></section>'),
        secondSec.replace(/<\/section>/i, '<!-- SECOND_SLIDE_MARKER_02 --></section>'),
      ],
      styleId,
      {
        brandName: '墨屿书社',
        projectName: `教学质控方案-${styleId}`,
        slideTitles: ['封面总览', '汇报目录'],
      },
    );

    const deckHtml = assembleDeckHtml(
      styleId,
      { title: `教学质控方案-${styleId}`, brandName: '墨屿书社', projectName: `教学质控方案-${styleId}` },
      reconciled,
    );

    const coverHtml = buildStudioCoverHtml(deckHtml);

    // Preserves style-specific <head> metadata & font fallback while stripping full-deck runtime scripts
    assert.ok(coverHtml.includes(`content="${styleId}"`), `${styleId}: should preserve deck-style meta`);
    assert.ok(coverHtml.includes('data-studio-fonts'), `${styleId}: should preserve font fallback style`);
    assert.ok(!coverHtml.includes('deck-stage.js'), `${styleId}: must not load deck-stage.js`);
    assert.ok(!coverHtml.includes('studio-guest.js'), `${styleId}: must not load studio-guest.js`);
    assert.ok(coverHtml.includes('<script src="./image-slot.js"></script>'), `${styleId}: loads ./image-slot.js`);

    // Uses non-upgraded <deck-stage id="studio-cover-stage"> with visibility override so deck-stage CSS matches
    assert.match(coverHtml, /<deck-stage id="studio-cover-stage" width="1920" height="1080">/);
    assert.match(coverHtml, /deck-stage:not\(:defined\)[\s\S]*?visibility:\s*visible\s*!important/);

    // Includes ONLY Slide 1 and marks it active
    assert.ok(coverHtml.includes('<!-- COVER_MARKER_01 -->'), `${styleId}: includes Slide 1`);
    assert.ok(!coverHtml.includes('<!-- SECOND_SLIDE_MARKER_02 -->'), `${styleId}: excludes Slide 2`);
    assert.equal((coverHtml.match(/<section\b/gi) ?? []).length, 1, `${styleId}: renders exactly 1 <section>`);
    assert.match(coverHtml, /<section\b[^>]*\bdata-deck-active=""/i);
  }

  // Skipped-first-slide handling: selects first visible slide when Slide 1 has data-deck-skip
  const skippedFirstDeck = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <style>.custom-theme { color: #1A56C2; }</style>
  <script src="deck-stage.js"></script>
  <script src="studio-guest.js"></script>
</head>
<body>
<deck-stage width="1920" height="1080">
  <section data-deck-skip data-label="01 隐藏备选封面"><div>HIDDEN_FIRST_COVER</div></section>
  <section data-label="01 正式汇报封面"><div>VISIBLE_SECOND_COVER</div></section>
  <section data-label="02 目录"><div>THIRD_SLIDE</div></section>
</deck-stage>
</body>
</html>`;

  const skippedCoverHtml = buildStudioCoverHtml(skippedFirstDeck);
  assert.ok(skippedCoverHtml.includes('.custom-theme { color: #1A56C2; }'));
  assert.ok(!skippedCoverHtml.includes('deck-stage.js'));
  assert.ok(!skippedCoverHtml.includes('studio-guest.js'));
  assert.ok(!skippedCoverHtml.includes('HIDDEN_FIRST_COVER'));
  assert.ok(skippedCoverHtml.includes('VISIBLE_SECOND_COVER'));
  assert.ok(!skippedCoverHtml.includes('THIRD_SLIDE'));

  // Explicit slideIndex targets that exact slide (used by ScriptStoryboardView per-slide thumbnails)
  const thirdSlideHtml = buildStudioCoverHtml(skippedFirstDeck, 2);
  assert.ok(thirdSlideHtml.includes('THIRD_SLIDE'));
  assert.ok(!thirdSlideHtml.includes('VISIBLE_SECOND_COVER'));
  const skippedFirstExplicitHtml = buildStudioCoverHtml(skippedFirstDeck, 0);
  assert.ok(skippedFirstExplicitHtml.includes('HIDDEN_FIRST_COVER'));
  assert.ok(!/\bdata-deck-skip\b/i.test(skippedFirstExplicitHtml));

  // All-skipped fallback: falls back to sections[0] and strips data-deck-skip so cover stays visible
  const allSkippedDeck = `<deck-stage width="1920" height="1080">
  <section data-deck-skip="true" data-label="01 唯一封面"><div>ONLY_SKIPPED_SLIDE</div></section>
</deck-stage>`;
  const fallbackCoverHtml = buildStudioCoverHtml(allSkippedDeck);
  assert.ok(fallbackCoverHtml.includes('ONLY_SKIPPED_SLIDE'));
  assert.ok(!/\bdata-deck-skip\b/i.test(fallbackCoverHtml));

  // Verify summarizeStudioProject flips hasDeckHtml from false -> true once deck/index.html is written
  const p = makeEmptyProject('hubcoverdisk01', '磁盘封面检测方案');
  p.phase = 'ready';
  p.slides = [
    {
      id: 's-cover',
      layoutId: 'cover',
      chapter: '封面',
      title: '磁盘封面检测方案',
      conclusion: '',
      status: 'done',
      sectionHtml: extractLayoutSection('azure-white', 'cover', { stripSlotSrc: true, slotPrefix: 'p01' }),
      budgetSec: 45,
    },
  ];
  assert.equal(summarizeStudioProject(p).hasDeckHtml, false);
  await writeDeckHtmlFromProject(p);
  assert.equal(summarizeStudioProject(p).hasDeckHtml, true);
});

test('Agent Workspace: attachBriefFiles routes SVG logo to deck/assets & outline.logoAsset, and attach/removeUploadedImage works cleanly', async () => {
  const svc = new StudioService();
  await svc.createProject('品牌方案', 'azure-white');
  const project = svc.project!;
  project.outline = {
    projectName: '品牌方案',
    brandName: '青页',
    audience: '高管',
    positioning: '校园阅读 AI',
    coreBase: '主权底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 600,
    qaSec: 120,
    slides: [],
  };

  const dir = await mkdtemp(path.join(os.tmpdir(), 'aside-svg-logo-'));
  try {
    const logoSvgPath = path.join(dir, '青页-Logo.svg');
    const svgXml = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 24"><rect width="64" height="24"/></svg>';
    await writeFile(logoSvgPath, svgXml, 'utf8');

    // Dropping a .svg file onto the Agent workspace routes via attachBriefFiles -> attachUploadedImages
    await svc.attachBriefFiles([logoSvgPath]);
    assert.equal(project.brief.files.length, 0);
    assert.equal(project.uploadedImages?.length, 1);
    const logo = project.uploadedImages![0];
    assert.equal(logo.name, '青页-Logo.svg');
    assert.equal(logo.isLogo, true);
    assert.match(logo.assetRelPath, /^assets\/user-\d+-[a-z0-9]+-logo\.svg$/);
    assert.equal(project.outline.logoAsset, logo.assetRelPath);
    const saved = await readFile(path.join(studioDeckDir(project.id), logo.assetRelPath), 'utf8');
    assert.equal(saved, sanitizeSvgContent(svgXml));

    // Pasting an SVG dataUrl directly in the Agent composer also persists cleanly
    const pasted = await svc.attachUploadedImages([
      {
        name: '架构图.svg',
        dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8').toString('base64')}`,
      },
    ]);
    assert.equal(pasted.length, 1);
    assert.equal(project.uploadedImages?.length, 2);

    // Removing the logo clears outline.logoAsset
    await svc.removeUploadedImage(logo.id);
    assert.equal(project.uploadedImages?.length, 1);
    assert.equal(project.outline.logoAsset, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Custom Template ZIP export & import: round-trip, conflict resolution (ask/copy/overwrite), macOS wrapper zip, and security guards', async () => {
  const prevEnv = process.env.STUDIO_CUSTOM_STYLES_ROOT;
  const stylesRootA = await mkdtemp(path.join(os.tmpdir(), 'aside-tpl-export-a-'));
  const stylesRootB = await mkdtemp(path.join(os.tmpdir(), 'aside-tpl-import-b-'));
  const assetSrcDir = await mkdtemp(path.join(os.tmpdir(), 'aside-tpl-assets-'));

  try {
    delete process.env.STUDIO_CUSTOM_STYLES_ROOT;
    setCustomStylesRoot(stylesRootA);

    const svgBytes = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="12"/></svg>';
    await writeFile(path.join(assetSrcDir, 'brand-mark.svg'), svgBytes, 'utf8');
    const previewJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

    // 1. Save a custom style package with sourceProjectId, shell, assets, and preview
    const saved = saveCustomStylePackage({
      styleId: 'custom-swiss-dark',
      name: '锐黑极简',
      vibe: '瑞士网格深色架构',
      suitableFor: '技术架构汇报',
      accentColor: '#165DFF',
      pageBg: '#0B0D10',
      palette: ['#0B0D10', '#165DFF', '#FFFFFF'],
      dnaSummary: '炭黑底色与网格线',
      styleMd: '# 锐黑极简规范\n- 主色 `#165DFF`',
      shellHtml: '<header class="hdr"><img src="assets/brand-mark.svg"/></header>',
      sourceProjectId: 'local-secret-proj-123',
      sourceAssetsDir: assetSrcDir,
      previewJpeg,
      layouts: [
        {
          meta: { id: 'cover', name: '炭黑封面', usage: '主封面', capacity: '主标题≤12字', images: '无' },
          sectionHtml: '<section><img src="assets/brand-mark.svg"/><h1>企业级平台</h1></section>',
        },
        {
          meta: { id: 'grid', name: '双栏架构', usage: '系统分层', capacity: '每栏≤3点', images: '无' },
          sectionHtml: '<section><h2>核心架构</h2></section>',
        },
      ],
    });
    assert.equal(saved.id, 'custom-swiss-dark');

    // 2. Built-in templates (and legacy built-in aliases) cannot be exported
    await assert.rejects(exportCustomStyleToZipBuffer('cobalt-white'), /仅支持导出自定义模板/);
    await assert.rejects(exportCustomStyleToZipBuffer('azure-white'), /仅支持导出自定义模板/);

    // 3. Export custom template to ZIP and inspect portable contents
    const exported = await exportCustomStyleToZipBuffer('custom-swiss-dark');
    assert.equal(exported.defaultFileName, '锐黑极简.zip');
    const loadedZip = await JSZip.loadAsync(exported.buffer);
    const mfInZip = JSON.parse(await loadedZip.file('manifest.json')!.async('string')) as Record<string, unknown>;
    assert.equal(mfInZip.formatVersion, 1);
    assert.equal(mfInZip.sourceProjectId, undefined, 'exported manifest must strip local sourceProjectId');
    assert.ok(loadedZip.file('layouts.html'));
    assert.ok(loadedZip.file('style.md'));
    assert.ok(loadedZip.file('shell.html'));
    assert.ok(loadedZip.file('preview.jpg'));
    assert.equal(await loadedZip.file('assets/brand-mark.svg')!.async('string'), svgBytes);

    // 4. Import into a completely clean machine / stylesRootB via StudioService
    setCustomStylesRoot(stylesRootB);
    const zipFilePath = path.join(assetSrcDir, exported.defaultFileName);
    await writeFile(zipFilePath, exported.buffer);

    const svc = new StudioService();
    const firstImport = await svc.importCustomStyle(zipFilePath, 'ask');
    assert.equal(firstImport.status, 'imported');
    if (firstImport.status === 'imported') {
      assert.equal(firstImport.catalog.id, 'custom-swiss-dark');
      assert.equal(firstImport.catalog.name, '锐黑极简');
      assert.equal(firstImport.catalog.layouts.length, 2);
    }
    const detailAfterImport = readStyleDetail('custom-swiss-dark');
    assert.ok(detailAfterImport?.styleMd.includes('#165DFF'));
    assert.equal(
      await readFile(path.join(styleDir('custom-swiss-dark'), 'assets', 'brand-mark.svg'), 'utf8'),
      sanitizeSvgContent(svgBytes),
    );
    assert.ok(existsSync(path.join(styleDir('custom-swiss-dark'), 'preview.jpg')));

    // 5. Conflict handling: 'ask' detects conflict -> 'copy' keeps both -> 'overwrite' updates original
    const conflictRes = await svc.importCustomStyle(zipFilePath, 'ask');
    assert.equal(conflictRes.status, 'conflict');
    if (conflictRes.status === 'conflict') {
      assert.equal(conflictRes.existingStyleId, 'custom-swiss-dark');
      assert.equal(conflictRes.existingName, '锐黑极简');
      assert.equal(conflictRes.layoutCount, 2);
    }

    const copyRes = await svc.importCustomStyle(zipFilePath, 'copy');
    assert.equal(copyRes.status, 'imported');
    if (copyRes.status === 'imported') {
      assert.notEqual(copyRes.catalog.id, 'custom-swiss-dark');
      assert.equal(copyRes.catalog.name, '锐黑极简（导入）');
    }

    const overwriteRes = await svc.importCustomStyle(zipFilePath, 'overwrite');
    assert.equal(overwriteRes.status, 'imported');
    if (overwriteRes.status === 'imported') {
      assert.equal(overwriteRes.catalog.id, 'custom-swiss-dark');
    }

    // 6. macOS wrapper-folder + __MACOSX junk + XSS script sanitization on import
    const wrappedZip = new JSZip();
    wrappedZip.file('__MACOSX/._manifest.json', 'junk');
    wrappedZip.file('wrapped-tpl/.DS_Store', 'junk');
    wrappedZip.file(
      'wrapped-tpl/manifest.json',
      JSON.stringify({ id: 'custom-wrapped', name: '包装目录模板', accentColor: '#2563EB', pageBg: '#FFFFFF' }),
    );
    wrappedZip.file(
      'wrapped-tpl/layouts.html',
      '<!-- @layout cover | 封面 | 主封面 | 容量：10字 | 图片：无 -->\n<section onclick="alert(1)"><script>evil()</script><h1>安全封面</h1></section>',
    );
    const wrappedBuf = await wrappedZip.generateAsync({ type: 'nodebuffer' });
    const wrappedImported = await importCustomStyleFromZipBuffer(wrappedBuf, { conflictStrategy: 'copy' });
    assert.equal(wrappedImported.status, 'imported');
    const wrappedHtml = await readFile(path.join(styleDir('custom-wrapped'), 'layouts.html'), 'utf8');
    assert.ok(!wrappedHtml.includes('<script>evil()'));
    assert.ok(!wrappedHtml.includes('onclick='));
    assert.ok(wrappedHtml.includes('安全封面'));

    // 7. Security guards: Zip Slip & disallowed executable asset
    const slipZip = new JSZip();
    slipZip.file('../escape.txt', 'pwn');
    slipZip.file('manifest.json', '{}');
    await assert.rejects(
      importCustomStyleFromZipBuffer(await slipZip.generateAsync({ type: 'nodebuffer' })),
      /路径穿越/,
    );

    const badAssetZip = new JSZip();
    badAssetZip.file('manifest.json', JSON.stringify({ name: '非法资源' }));
    badAssetZip.file('layouts.html', '<!-- @layout cover | 封面 | 用途 --><section><h1>hi</h1></section>');
    badAssetZip.file('assets/malware.js', 'console.log(1)');
    await assert.rejects(
      importCustomStyleFromZipBuffer(await badAssetZip.generateAsync({ type: 'nodebuffer' })),
      /不支持或不安全的文件/,
    );
  } finally {
    setCustomStylesRoot(null);
    if (prevEnv !== undefined) process.env.STUDIO_CUSTOM_STYLES_ROOT = prevEnv;
    await rm(stylesRootA, { recursive: true, force: true });
    await rm(stylesRootB, { recursive: true, force: true });
    await rm(assetSrcDir, { recursive: true, force: true });
  }
});

test('StudioService.uploadBrandLogo and setLocalSlotImage preserve .svg vector files without sips transcoding', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'studio-svg-logo-'));
  try {
    const svgContent = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 24"><rect width="64" height="24" fill="#1A56C2"/><text x="8" y="17" fill="#fff">AHS</text></svg>';
    const logoSvgPath = path.join(dir, 'ahs-logo.svg');
    const slotSvgPath = path.join(dir, 'diagram.svg');
    await writeFile(logoSvgPath, svgContent, 'utf8');
    await writeFile(slotSvgPath, svgContent, 'utf8');

    const svc = new StudioService();
    const project = await svc.createProject('SVG Logo 测试', 'azure-white');
    project.phase = 'ready';
    project.outline = {
      projectName: 'SVG Logo 测试',
      brandName: 'AHS',
      audience: '客户',
      positioning: '定位',
      coreBase: '底座',
      boundaries: [],
      styleId: 'azure-white',
      talkSec: 300,
      qaSec: 300,
      slides: [
        {
          id: 'svg-s1',
          chapter: '概览',
          title: '架构总览',
          layoutId: 'cards-3',
          conclusion: '核心结论',
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 60,
        },
      ],
    };
    project.slides = [
      {
        id: 'svg-s1',
        layoutId: 'cards-3',
        chapter: '概览',
        title: '架构总览',
        conclusion: '核心结论',
        status: 'done',
        budgetSec: 60,
        sectionHtml:
          '<section><header><div data-studio-role="brand-logo" style="width:28px;height:28px"></div></header><image-slot id="p01-arch" placeholder="架构图"></image-slot></section>',
      },
    ];
    await saveStudioProject(project);
    await writeDeckHtmlFromProject(project);

    await svc.uploadBrandLogo(logoSvgPath);
    const logoRel = svc.project!.outline!.logoAsset!;
    assert.match(logoRel, /^assets\/brand-logo-[a-z0-9]+\.svg$/);
    const savedLogo = await readFile(path.join(studioDeckDir(project.id), logoRel), 'utf8');
    assert.equal(savedLogo, sanitizeSvgContent(svgContent));
    assert.ok(svc.project!.slides[0].sectionHtml.includes(logoRel));

    await svc.setLocalSlotImage('p01-arch', slotSvgPath);
    const slotMatch = svc.project!.slides[0].sectionHtml.match(/src="(assets\/p01-arch-user-[a-z0-9]+\.svg)"/);
    assert.ok(slotMatch, 'slot image should keep .svg extension');
    const savedSlot = await readFile(path.join(studioDeckDir(project.id), slotMatch![1]), 'utf8');
    assert.equal(savedSlot, sanitizeSvgContent(svgContent));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
