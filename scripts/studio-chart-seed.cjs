const fixture = require('./studio-chart-fixture.cjs');
const { loadStudioProject, writeDeckHtmlFromProject, stampSlideCardsAligned } = require('../build/studio-store');
const { renderChartPages } = require('../build/studio-charts/measure');
const id = 'test-chart-edit';

async function seedOutline() {
  const stamp = new Date().toISOString();
  const slides = [
    { id: 'overview', layoutId: 'cover', title: '年度经营回顾', chapter: '经营分析',
      pointsMarkdown: '年度经营回顾 · 市场团队', visualBrief: '简洁的文字封面', conclusion: '回顾收入与客户经营' },
    { id: 'revenue', layoutId: 'auto', chapter: '收入变化', title: '季度收入表现',
      pointsMarkdown: '| 季度 | 收入（万元） |\n|---|---:|\n| Q1 | 120 |\n| Q2 | 150 |\n| Q3 | 165 |\n| Q4 | 180 |',
      visualBrief: '左侧结论卡，右侧单系列柱状图，突出最高季度', conclusion: '第四季度收入达到 180 万元' },
    { id: 'actions', layoutId: 'auto', chapter: '下阶段安排', title: '客户走访与产品改进',
      pointsMarkdown: '- 客户经理每月回访重点客户\n- 产品团队整理共性反馈\n- 双方在月末复盘改进进度',
      visualBrief: '三个并列文字卡片，不放图片', conclusion: '客户经理与产品团队共同跟进反馈' },
  ].map(s => ({ ...s, speakerIntent: '', budgetSec: 60 }));
  await require('../build/studio-store').saveStudioProject({
    id, kind: 'deck', phase: 'outline', deckVersion: 0, messages: [], revisions: {}, createdAt: stamp, updatedAt: stamp,
    title: '混排生成验收', brief: { background: '仅用于本地验收的虚构经营数据。', notes: '', files: [] },
    outline: { styleId: 'cobalt-white', brandName: '市场团队', projectName: '年度经营回顾',
      boundaries: [], audience: '管理层', talkSec: 180, qaSec: 0, positioning: '', coreBase: '', slides },
    slides: [],
  });
}

async function seed() {
  const page = fixture();
  const [{ sectionHtml, composition }] = await renderChartPages(id, [page]);
  const stamp = new Date().toISOString();
  const meta = { id: 'revenue', layoutId: 'auto', chapter: page.chapter, title: page.title,
    conclusion: page.conclusion, budgetSec: 60 };
  const slide = { ...meta, status: 'done', sectionHtml, composition,
    cards: { guidance: { headline: '收入走势', flow: [], keyFacts: [], transition: '' },
      verbatim: { script: '第四季度收入为 180 万元，较第一季度增长了 50%。' } } };
  stampSlideCardsAligned(slide);
  await writeDeckHtmlFromProject({
    id, kind: 'deck', phase: 'ready', deckVersion: 0, messages: [], revisions: {}, createdAt: stamp, updatedAt: stamp,
    title: '组件联动验收', brief: { background: '', notes: '', files: [] },
    outline: { styleId: page.styleId, brandName: page.brandName, projectName: page.projectName,
      boundaries: [], audience: '管理层', talkSec: 60, qaSec: 0, positioning: '', coreBase: '',
      slides: [{ ...meta, pointsMarkdown: '', visualBrief: '', speakerIntent: '' }] },
    slides: [slide],
  });
}

// Exercise the same source routing, label generation and hidden-window layout as a real deck.
async function seedReview() {
  await seed();
  const project = await loadStudioProject(id);
  const { planSlideRoute } = require('../build/studio-charts/route');
  const { generateBusinessPage } = require('../build/studio-charts/generate');
  const { slides } = require('./studio-business-fixture.cjs')().outline;
  const table = { ...slides[5], title: '版本发布进展', conclusion: '乙版延迟 18 ms', visualBrief: '商业表格',
    pointsMarkdown: '版本,延迟（ms）,状态\n甲版,12,已发布\n乙版,18,待验证' };
  project.brief.notes = '大区,延迟（ms）\n华南,55\n华东,25';
  project.outline.slides.push(table, slides[1]);
  const pages = await Promise.all([table, slides[1]].map((slide, i) =>
    generateBusinessPage(planSlideRoute(project, slide), project.outline, i + 1, slide,
      async () => ({ title: i ? '季度贡献' : '版本进度', highlight: 'none' }))));
  const rendered = await renderChartPages(id, pages);
  rendered.forEach((result, i) => project.slides.push({ ...project.outline.slides[i + 1], ...result, status: 'done' }));
  await writeDeckHtmlFromProject(project);
}

module.exports = { id, seed, seedOutline, seedReview };
