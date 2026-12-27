import { bindCaptions } from './captions';
import { isLikelyTruncatedJsonError } from '../llm-json';
import type { SlideCards, StudioComposition, StudioOutline, StudioOutlineSlide } from '../types';
import { resolveComposition, type SplitSpec, type Dataset, type ChartPage } from './model';
import { resolveBusiness, blockNames } from './business';
import type { SlideRoute } from './route';

export interface GeneratedSlideResult {
  sectionHtml: string;
  cards?: SlideCards;
  composition?: StudioComposition;
  showcase?: import('../studio-showcase/types').StudioShowcaseComposition;
}

export const columnSystem = '为单系列柱状图拟定中文标题、左侧结论卡短标题和高亮项。只返回指定 JSON。两个标题各不超过 16 字，使用纯文字，不写数字、单位、标记或公式。结论卡下方由系统计算首末变化。默认高亮最大值，用户明确强调某一项才选对应行 ID。';

export function columnSchema(data: Dataset) {
  return {
    type: 'OBJECT', required: ['title', 'headline', 'highlight'],
    properties: {
      title: { type: 'STRING', description: '图表短标题' },
      headline: { type: 'STRING', description: '结论卡短标题' },
      highlight: { type: 'STRING', enum: ['max', ...data.rows.map(row => row.id)] },
    },
  };
}

type Ask = (suffix: string) => Promise<Record<string, unknown>>;

async function requestLabels(content: string, ask: Ask, validate: (d: Record<string, unknown>) => string | undefined, name: string) {
  let draft: Record<string, unknown> = {};
  let reason: string | undefined;
  try {
    draft = await ask(content);
    reason = validate(draft);
  } catch (err) {
    if (!isLikelyTruncatedJsonError(err)) throw err;
    reason = '返回完整、合法的 JSON 对象，只输出要求的字段。';
  }
  if (reason) {
    draft = await ask(content + '\n修正上一份结果：' + reason);
    const error = validate(draft);
    if (error) throw new Error(name + '生成失败：' + error);
  }
  return draft as Record<string, string>;
}

export async function generateColumnPage(
  route: Extract<SlideRoute, { kind: 'column' }>,
  outline: StudioOutline, index: number, slide: StudioOutlineSlide,
  ask: Ask,
): Promise<ChartPage<SplitSpec>> {
  const { dataset, revision } = route;
  const rows = dataset.rows;
  const options = columnSchema(dataset).properties.highlight.enum;
  const content = JSON.stringify({
    title: slide.title, intent: slide.visualBrief, conclusion: slide.conclusion,
    fields: dataset.columns,
    rows: rows.map(({ id, cells }) => [id, cells.category.kind === 'text' && cells.category.value,
      cells.value.kind === 'number' && cells.value.value]),
  });
  const validate = (draft: Record<string, unknown>) => {
    if (!draft || Object.keys(draft).some(k => !['title', 'headline', 'highlight'].includes(k))) return '仅允许 title、headline、highlight';
    for (const field of ['title', 'headline']) {
      const text = draft[field];
      if (typeof text !== 'string' || !text.trim() || text.length > 16 || /[\d<>={}:\n]/.test(text)) return field + ' 应为 1 至 16 字的纯文字，不含数字和标记';
    }
    if (typeof draft.highlight !== 'string' || !options.includes(draft.highlight)) return 'highlight 只能选 ' + options.join('、');
  };
  const draft = await requestLabels(content, ask, validate, '柱图');
  const { title, headline, highlight } = draft;
  const spec: SplitSpec = {
    version: 1, layout: 'split-4-8', datasets: [dataset],
    blocks: [
      { id: 'insight', kind: 'insight', slot: 'left', headline: headline.trim(),
        metric: { op: 'growth', dataset: dataset.id, column: 'value', from: rows[0].id, to: rows.at(-1)!.id } },
      { id: 'chart', kind: 'column', slot: 'right', title: title.trim(), dataset: dataset.id,
        category: 'category', series: ['value'], highlight: highlight === 'max'
          ? { mode: 'max', column: 'value' } : { mode: 'row', rowId: highlight } },
    ],
  };
  spec.captions = bindCaptions(resolveComposition(spec), slide);
  return { styleId: outline.styleId, themeOverrides: outline.themeOverrides, slideIndex: index,
    totalSlides: outline.slides.length, title: slide.title, chapter: slide.chapter, conclusion: slide.conclusion,
    brandName: outline.brandName, projectName: outline.projectName, spec, revision };
}

export const businessSystem = '根据提供的经营数据拟一个简短的中文图表标题。不要写数字、公式、标记或虚构结论。只在用户明确强调某一项时选择对应行 ID，其他情况用 none。只返回指定 JSON。';

export async function generateBusinessPage(
  route: Extract<SlideRoute, { kind: 'business' }>, outline: StudioOutline, index: number, slide: StudioOutlineSlide,
  ask: (suffix: string, schema: Record<string, unknown>) => ReturnType<Ask>,
): Promise<ChartPage> {
  const spec = structuredClone(route.spec);
  const data = resolveBusiness(spec);
  const { rows } = data;
  spec.captions = bindCaptions(data, slide);
  const main = spec.blocks.filter(b => b.kind !== 'kpi');
  // The labels of a KPI matrix or two side-by-side series come straight from the source.
  if (main.length === 1) {
    const block = main[0];
    const options = ['none', ...rows.map(r => r.id)];
    const schema = { type: 'OBJECT', required: ['title', 'highlight'], properties: {
      title: { type: 'STRING', description: '图表短标题，最多十六个字' },
      highlight: { type: 'STRING', enum: options },
    } };
    const prompt = JSON.stringify({ title: slide.title, intent: slide.visualBrief, kind: blockNames[block.kind],
      fields: spec.datasets[0].columns, rows: rows.map(r => [r.id, r.label, ...(r.step ? [r.step.role] : []), ...r.cells.map(c => c.display)]) });
    const draft = await requestLabels(prompt, s => ask(s, schema), d => {
      if (!d || Object.keys(d).some(k => !['title', 'highlight'].includes(k))) return '仅允许 title 和 highlight';
      if (typeof d.title !== 'string' || !d.title.trim() || d.title.length > 16 || /[\d<>={}:\n]/.test(d.title)) return 'title 应为不含数字或标记的简短中文标题';
      if (typeof d.highlight !== 'string' || !options.includes(d.highlight)) return 'highlight 只能选 ' + options.join('、');
    }, blockNames[block.kind]);
    block.title = draft.title.trim();
    if (draft.highlight !== 'none') block.highlight = draft.highlight;
  }
  return { styleId: outline.styleId, themeOverrides: outline.themeOverrides, slideIndex: index, totalSlides: outline.slides.length,
    title: slide.title, chapter: slide.chapter, conclusion: slide.conclusion, brandName: outline.brandName,
    projectName: outline.projectName, spec, revision: route.revision };
}
