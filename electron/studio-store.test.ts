import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { extractLayoutSection, parseDeckSections } from './ppt-styles';
import {
  ensureDeckScaffold,
  formatOutlineMarkdown,
  isSafeStudioId,
  listStudioProjects,
  loadStudioProject,
  readSlotsWithSidecar,
  removeStudioProject,
  saveStudioProject,
  studioDeckDir,
  studioDeckHtmlPath,
  studioOutlineMdPath,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import type { StudioProject } from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-store-test-'));
  process.env.STUDIO_TEST_ROOT = tmpRoot;
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  if (tmpRoot) {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('isSafeStudioId accepts hex/slug IDs and rejects path traversal', () => {
  assert.equal(isSafeStudioId('a1b2c3d4e5f6'), true);
  assert.equal(isSafeStudioId('../outside'), false);
  assert.equal(isSafeStudioId('a/b/c'), false);
  assert.equal(isSafeStudioId('short'), false);
});

test('studio-store persists project, outline.md, scaffold assets, reconciled HTML, and sidecar state', async () => {
  const id = 'a1b2c3d4e5f6';
  await ensureDeckScaffold(id, 'azure-white');

  const deckDir = studioDeckDir(id);
  assert.equal(existsSync(path.join(deckDir, 'deck-stage.js')), true);
  assert.equal(existsSync(path.join(deckDir, 'image-slot.js')), true);
  assert.equal(existsSync(path.join(deckDir, 'studio-guest.js')), true);

  const project: StudioProject = {
    id,
    title: '智慧学校智能体建设方案',
    phase: 'ready',
    createdAt: '2026-11-14T08:00:00.000Z',
    updatedAt: '2026-11-14T08:00:00.000Z',
    deckVersion: 0,
    brief: { background: '示范学校信息中心汇报', notes: '', files: [] },
    outline: {
      projectName: '智慧学校智能体建设方案',
      audience: '信息中心主任与分管校长',
      positioning: '构建校内私有化教学辅助智能底座',
      coreBase: '多模态检索增强与学科知识图谱',
      boundaries: ['不替代带班教师最终评分签字'],
      styleId: 'azure-white',
      brandName: '墨屿书社',
      talkSec: 900,
      qaSec: 600,
      slides: [
        {
          id: 's-1',
          chapter: '封面',
          title: '智慧学校智能体建设方案',
          layoutId: 'cover',
          conclusion: '构建校内私有化教学辅助智能底座',
          pointsMarkdown: '- 私有化安全可控\n- 教学全流程闭环',
          visualBrief: '现代白色校园建筑插画',
          speakerIntent: '开场向各位校领导问好并点出三大建设目标',
          budgetSec: 45,
        },
        {
          id: 's-2',
          chapter: '核心方案',
          title: '五大教学协同场景全覆盖',
          layoutId: 'cards-5',
          conclusion: '围绕课堂、自习、质控五大环节实现提质增效',
          pointsMarkdown: '- 预习题\n- 笔记内涵质控',
          visualBrief: '',
          speakerIntent: '重点展开笔记质控节省 40% 人工复核时间',
          budgetSec: 90,
        },
      ],
    },
    slides: [
      {
        id: 's-1',
        layoutId: 'cover',
        chapter: '封面',
        title: '智慧学校智能体建设方案',
        conclusion: '构建校内私有化教学辅助智能底座',
        status: 'done',
        sectionHtml: extractLayoutSection('azure-white', 'cover', { stripSlotSrc: true, slotPrefix: 'p01' }),
        budgetSec: 45,
      },
      {
        id: 's-2',
        layoutId: 'cards-5',
        chapter: '核心方案',
        title: '五大教学协同场景全覆盖',
        conclusion: '围绕课堂、自习、质控五大环节实现提质增效',
        status: 'done',
        sectionHtml: extractLayoutSection('azure-white', 'cards-5', { stripSlotSrc: true, slotPrefix: 'p02' }),
        budgetSec: 90,
      },
    ],
    messages: [],
    revisions: {},
  };

  await saveStudioProject(project);
  assert.equal(existsSync(studioOutlineMdPath(id)), true);
  const md = await readFile(studioOutlineMdPath(id), 'utf8');
  assert.match(md, /智慧学校智能体建设方案/);
  assert.match(md, /@layout cards-5/);
  assert.equal(md, formatOutlineMarkdown(project.outline!));

  const htmlPath = await writeDeckHtmlFromProject(project);
  assert.equal(htmlPath, studioDeckHtmlPath(id));
  const fullHtml = await readFile(htmlPath, 'utf8');
  assert.match(fullHtml, /studio-guest\.js/);
  assert.match(fullHtml, /墨屿书社/);

  const parsedSections = parseDeckSections(fullHtml);
  assert.equal(parsedSections.length, 2);

  // Verify sidecar allowlist & dataUrl hydration
  await assert.rejects(() => writeDeckSidecar(id, '../evil.js', 'alert(1)'), /Disallowed sidecar/);
  await assert.rejects(() => writeDeckSidecar(id, 'index.html', '<html>'), /Disallowed sidecar/);

  const slotsBefore = await readSlotsWithSidecar(project);
  assert.ok(slotsBefore.length >= 1);
  const firstSlotId = slotsBefore[0].slotId;
  assert.equal(slotsBefore[0].src, '');

  await writeDeckSidecar(
    id,
    '.image-slots.state.json',
    JSON.stringify({ [firstSlotId]: { u: 'data:image/png;base64,iVBORw0KGgo=' } }),
  );
  const slotsAfter = await readSlotsWithSidecar(project);
  assert.equal(slotsAfter[0].src, 'data:image/png;base64,iVBORw0KGgo=');

  const loaded = await loadStudioProject(id);
  assert.ok(loaded);
  assert.equal(loaded.deckVersion, 1);

  const list = await listStudioProjects();
  assert.equal(list.length, 1);
  assert.equal(list[0].slideCount, 2);

  await removeStudioProject(id);
  assert.equal((await listStudioProjects()).length, 0);
});
