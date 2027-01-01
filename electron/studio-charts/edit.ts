import { tr } from '../i18n';
import { partId, resolveBusiness, type BusinessData } from './business';
import { linkedEditRequest, pointCommand } from '../studio-ref-target';
import { updateCaptions } from './captions';
import type { StudioProject, StudioRefTarget, StudioSlide } from '../types';
import { checkedText, resolveComposition, storedValue, type Composition, type ChartSpec, type ChartPage } from './model';
import { digest, stale, validateComposition, validatePoint } from './snapshot';

export function describeComposition(slide: StudioSlide) {
  if (!slide.composition) return { sectionHtml: slide.sectionHtml };
  try {
    const { composition: c, key, data, shellHtml } = validateComposition(slide);
    if ('blocks' in data) {
      const dataset = c.spec.datasets[0];
      const blocks = data.blocks.map(b => b.kind === 'kpi'
        ? { id: b.id, kind: b.kind, title: b.title, ops: ['setLabel', 'setValue'], datasetId: dataset.id,
            rowId: b.current.rowId, columnId: b.current.field.id, value: b.current.display, unit: b.unit, detail: b.detail }
        : { id: b.id, kind: b.kind, title: b.title, datasetId: dataset.id, ops: ['setLabel', 'setValue', 'setHighlight'],
            ...(b.kind !== 'table' && b.growth && { growth: b.growth.label }),
            ...(b.kind !== 'table' && b.donut && { total: b.donut.total }),
            columns: b.fields, rows: b.rows.map((r, i) => ({ rowId: r.id, label: r.label, highlighted: r.highlighted,
              ...(r.step && { role: r.step.role, computed: ['subtotal', 'total'].includes(r.step.role) }),
              ...(b.kind !== 'table' && b.donut && { share: b.donut.shares[i].display }),
              cells: r.cells.map(cell => ({ columnId: cell.field.id, partId: cell.part,
                ...('sourceDisplay' in cell ? { value: cell.sourceDisplay, share: cell.display } : { value: cell.display }) })) })) });
      return { sectionHtml: shellHtml, composition: { slideId: slide.id, revision: c.revision, key, blocks } };
    }
    const composition = { slideId: slide.id, revision: c.revision, key,
      blocks: [
        { id: data.insightId, kind: 'insight', ops: ['setLabel'], headline: data.headline, metric: data.metricValue },
        { id: data.chartId, kind: 'column', ops: ['setLabel', 'setHighlight', 'setValue'], title: data.title,
          datasetId: data.datasetId, columnId: data.columnId, unit: data.unit,
          rows: data.points.map(p => ({ rowId: p.id, label: p.label, value: p.display, highlighted: p.highlighted })) },
      ] };
    return { sectionHtml: shellHtml, composition };
  } catch {
    return { sectionHtml: slide.sectionHtml, composition: { status: 'stale', error: stale().message } };
  }
}

type Change = { spec: ChartSpec; title: string; conclusion: string; shellHtml?: string };

export function planChartEdit(slide: StudioSlide, args: Record<string, unknown>, prompt: string, ref?: StudioRefTarget): Change {
  const { composition: c, key, shellHtml, data: before } = (ref && validatePoint(slide, ref)) || validateComposition(slide);
  if (args.slideId !== slide.id || args.revision !== c.revision || args.key !== key ||
      (ref?.elementPath?.length && ref.blockId !== args.blockId)) throw stale();

  const spec = structuredClone(before.spec);
  const [dataset] = spec.datasets;
  const block = spec.blocks.find(b => b.id === args.blockId);
  const ops = args.operations;
  if (!block || !Array.isArray(ops) || !ops.length || ops.length > 12) throw new Error(tr('请选择一个组件和有效操作。'));
  const invalid = () => new Error(tr('操作或字段不匹配。请重新读取组件，只修改选中对象。'));
  const touched = new Set<string>();
  for (const op of ops) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) throw invalid();
    const fields = op.op === 'setHighlight' ? ['op', 'rowId'] :
      op.op === 'setValue' ? ['op', 'rowId', 'datasetId', 'columnId', 'value'] : ['op', 'text'];
    if (Object.keys(op).some(k => !fields.includes(k))) throw invalid();
    const target = op.op === 'setValue' ? op.op + ':' + op.rowId + ':' + op.columnId : op.op;
    if (touched.has(target)) throw invalid();
    touched.add(target);
    if (op.op === 'setLabel') {
      if (ref?.partId || typeof op.text !== 'string' || !op.text.trim()) throw invalid();
      if (block.kind === 'insight') block.headline = op.text.trim();
      else block.title = op.text.trim();
      continue;
    }
    const row = dataset.rows.find(r => r.id === op.rowId);
    if (!row || block.kind === 'insight') throw invalid();
    if (op.op === 'setHighlight') {
      if (block.kind === 'kpi') throw invalid();
      if (block.kind === 'column') {
        if (ref?.partId && ref.partId !== row.id) throw invalid();
        block.highlight = { mode: 'row', rowId: row.id };
      } else {
        if (ref?.partId && !block.series.some(id => partId(row.id, id) === ref.partId)) throw invalid();
        block.highlight = row.id;
      }
    } else if (op.op === 'setValue') {
      const column = dataset.columns.find(c => c.id === op.columnId);
      if (!column || typeof op.value !== 'string' || op.datasetId !== dataset.id) throw invalid();
      if (block.kind === 'kpi' ? block.row !== row.id || block.column !== column.id : !block.series.includes(column.id)) throw invalid();
      const targetPart = block.kind === 'column' ? row.id : partId(row.id, column.id);
      if (ref?.partId && targetPart !== ref.partId) throw invalid();
      if (column.type === 'text') {
        if (block.kind !== 'table') throw invalid();
        row.cells[column.id] = { kind: 'text', value: checkedText(op.value, column.label), edited: true };
        continue;
      }
      const cell = row.cells[column.id];
      if (cell.kind === 'aggregate') throw new Error(tr('瀑布图小计和总计由期初及变动项计算，请修改来源数值。'));
      const value = storedValue(op.value, column.unit ?? '');
      if (cell.kind === 'missing') row.cells[column.id] = { kind: 'number', value, original: '—', edited: true };
      else if (cell.kind === 'number' && cell.value !== value) {
        cell.value = value;
        cell.edited = true;
      }
    } else throw invalid();
  }
  const after = spec.layout === 'split-4-8' ? resolveComposition(spec) : resolveBusiness(spec);
  const change = { spec, ...updateCaptions(slide, shellHtml, before, after, spec.captions) };
  const linked = (data: Composition | BusinessData) => 'blocks' in data
    ? data.blocks.flatMap(b => b.kind === 'kpi' ? [b.current.display, b.detail] : [])
    : [data.captionValues.from, data.captionValues.to];
  const affectsLinked = change.shellHtml !== shellHtml || JSON.stringify(linked(before)) !== JSON.stringify(linked(after));
  if (affectsLinked && (args.syncLinked !== true || !linkedEditRequest(prompt).sync)) {
    throw new Error(tr('该数值还影响关联指标或文案。请明确要求“同步更新本页关联指标”后再修改。'));
  }
  return change;
}

export function chartPage(project: StudioProject, slide: StudioSlide, index: number, change?: Change): ChartPage {
  const { composition: c, shellHtml } = validateComposition(slide);
  const outline = project.outline;
  if (!outline || project.kind === 'template' || slide.status !== 'done') throw stale();
  return {
    styleId: outline.styleId, themeOverrides: outline.themeOverrides,
    brandName: outline.brandName, projectName: outline.projectName, chapter: slide.chapter,
    slideIndex: index, totalSlides: project.slides.length, revision: c.revision + 1,
    ...(change ?? { spec: c.spec, title: slide.title, conclusion: slide.conclusion, shellHtml }),
  };
}

export function mutationKey(project: StudioProject, slide: StudioSlide) {
  return digest([project.id, project.outline?.styleId, project.outline?.themeOverrides, project.slides.map(s => s.id),
    slide.id, slide.status, slide.sectionHtml, slide.composition, slide.title, slide.conclusion, slide.skip]);
}

export async function renderChanges(project: StudioProject, pages: ChartPage[], signal?: AbortSignal) {
  if (!pages.length) return [];
  const { renderChartPages } = await import('./measure');
  return renderChartPages(project.id, pages, { signal });
}

// Preflight all candidates before mutating even the first slide of a batch.
export async function reflowEdits(project: StudioProject, edits: { idx: number; nextHtml: string }[], signal?: AbortSignal) {
  const managed = edits.filter(e => project.slides[e.idx]?.composition);
  const keys = managed.map(e => mutationKey(project, project.slides[e.idx]));
  const pages = managed.map(e => {
    const slide = project.slides[e.idx];
    const page = chartPage(project, slide, e.idx);
    try {
      page.shellHtml = validateComposition({ ...slide, sectionHtml: e.nextHtml }).shellHtml;
    } catch {
      throw new Error(tr('组件内容受保护，请通过「指哪改哪」或 edit_chart 修改。'));
    }
    return page;
  });
  const rendered = await renderChanges(project, pages, signal);
  const byIndex = new Map<number, typeof rendered[number]>();
  managed.forEach((e, i) => {
    if (!project.slides[e.idx] || keys[i] !== mutationKey(project, project.slides[e.idx])) throw stale();
    byIndex.set(e.idx, rendered[i]);
  });
  return byIndex;
}

export function pointEditArgs(slide: StudioSlide, ref: StudioRefTarget, prompt: string) {
  const { composition: c, key, data } = validateComposition(slide);
  const [dataset] = c.spec.datasets;
  const row = 'blocks' in data ? data.rows.find(r => r.cells.some(cell => cell.part === ref.partId)) :
    data.points.find(p => p.id === ref.partId);
  const column = row && 'cells' in row ? row.cells.find(cell => cell.part === ref.partId)!.field :
    dataset.columns.find(f => f.type === 'number')!;
  const command = pointCommand(prompt, ref, column?.type);
  if (!command) return;
  if (command.label) {
    const label = command.label.replace(/第([一二三四])季度/, (_, q: string) => 'Q' + ('一二三四'.indexOf(q) + 1));
    if (row?.label.toUpperCase() !== label.toUpperCase() && row?.label !== command.label) {
      throw new Error(tr('指令中的季度与选中项不一致，请重新选择。'));
    }
  }
  if (command.unit && command.unit !== column.unit) throw new Error(tr('单位与图表不一致，请核对后再修改。'));
  const operation = command.op === 'setLabel' ? { op: command.op, text: command.text } :
    command.op === 'setHighlight' ? { op: command.op, rowId: row?.id } :
      { op: command.op, rowId: row?.id, columnId: column.id, datasetId: dataset.id, value: command.value };
  return { slideNumber: ref.slideIndex + 1, slideId: slide.id, revision: c.revision, key, blockId: ref.blockId,
    operations: [operation], syncLinked: command.sync === true };
}
