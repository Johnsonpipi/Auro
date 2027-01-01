import { renderColumn } from './test-support/chart-render';
import { setUiLocale, tr } from './i18n';
import { makeTiming } from './pace';
import { loadDeck } from './deck-store';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { parseFragment, serialize } from 'parse5';
import { syncInPlaceGeneratingSlides } from './studio-slide-jobs';
import { StudioService } from './studio-service';
import { getActiveStudioAgentTools } from './studio-agent';
import { isReadOnlyStudioTool } from './codex-cli';
import { commitChartChange, slideTextHash, loadStudioProject, studioDeckHtmlPath, studioProjectDir, writeDeckHtmlFromProject } from './studio-store';
import { describeComposition, mutationKey, planChartEdit, pointEditArgs, reflowEdits } from './studio-charts/edit';
import { type ChartPage, resolveComposition } from './studio-charts/model';
import { migrateChartPages } from './studio-charts/migrate';
import { digest, protectBody, revisionFields, semanticSection, slideView, validateComposition, validatePoint } from './studio-charts/snapshot';
import { pointCommand, resolveStudioRefTarget } from './studio-ref-target';
import type { StudioProject, StudioRefTarget, StudioSlide } from './types';

const fixture: () => ChartPage<import('./studio-charts/model').SplitSpec> = require('../scripts/studio-chart-fixture.cjs');
let root = '';
const prior = process.env.STUDIO_TEST_ROOT;
const priorDeckRoot = process.env.DECK_TEST_ROOT;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'studio-chart-storage-'));
  process.env.STUDIO_TEST_ROOT = root;
  process.env.DECK_TEST_ROOT = join(root, 'decks');
});
after(async () => {
  if (prior === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prior;
  if (priorDeckRoot === undefined) delete process.env.DECK_TEST_ROOT;
  else process.env.DECK_TEST_ROOT = priorDeckRoot;
  if (root) await rm(root, { recursive: true, force: true });
});

function deck(id = 'demo') {
  const page = fixture();
  const { sectionHtml, composition } = renderColumn(page);
  const slide: StudioSlide = { ...{ title: page.title, chapter: page.chapter, conclusion: page.conclusion },
    id: 'revenue', status: 'done', layoutId: 'auto', budgetSec: 60, sectionHtml, composition };
  const project: StudioProject = { id, title: id, phase: 'ready', createdAt: '', updatedAt: '', slides: [slide],
    messages: [], revisions: {}, deckVersion: 0, brief: { background: '', notes: '', files: [] },
    outline: { styleId: page.styleId, projectName: page.projectName, brandName: page.brandName, talkSec: 60,
      qaSec: 0, audience: '', boundaries: [], positioning: '', coreBase: '', slides: [
        { id: slide.id, chapter: slide.chapter, title: slide.title, conclusion: slide.conclusion,
          budgetSec: 60, layoutId: slide.layoutId, pointsMarkdown: '', visualBrief: '', speakerIntent: '' },
      ] } };
  return { slide, project };
}

function pick(slide: StudioSlide, row: string, tag: 'path' | 'text' = 'path'): StudioRefTarget {
  const { key, section, blocks } = validateComposition(slide);
  function find(n: typeof section): typeof section | undefined {
    if (n.tagName === tag && n.attrs.some(a => a.name === 'data-chart-part' && a.value === row)) return n;
    for (const item of n.childNodes) if ('tagName' in item) {
      const match = find(item);
      if (match) return match;
    }
  }
  let node = find(blocks[1])!;
  const elementPath: number[] = [];
  while (node !== section) {
    const parent = node.parentNode!;
    elementPath.unshift(parent.childNodes.filter(n => 'tagName' in n && !['style', 'script'].includes(n.tagName)).indexOf(node));
    node = parent as typeof node;
  }
  return { slideId: slide.id, slideIndex: 0, label: 'P01 · 柱形', snippet: row, elementPath,
    blockId: 'income', partId: row, compositionKey: key, compositionRevision: slide.composition!.revision };
}

test('legacy chart migration upgrades intact bodies once and preserves hand-edited slides and revisions', async t => {
  const { project, slide } = deck('legacy');
  const spec = slide.composition!.spec;
  require('../scripts/studio-legacy-chart-fixture.cjs')(project, { digest, validateComposition });
  const [history, missing, diverged] = project.revisions[slide.id];
  const detached = [project.slides[1], project.slides[2], missing, diverged];
  const originalHtml = detached.map(s => s.sectionHtml);
  // Only replace the hidden-window measurement. Use the real SVG, shell and snapshot code.
  t.mock.method(require('./studio-charts/edit'), 'renderChanges',
    async (_project: StudioProject, pages: ChartPage[]) => pages.map(renderColumn));
  assert.equal(await migrateChartPages(project), true);
  for (const entry of [slide, history]) {
    const { composition } = validateComposition(entry);
    assert.equal(composition.revision, 8);
    assert.deepEqual(composition.spec, spec);
    assert.match(entry.sectionHtml, /data-echarts="column"/);
    assert.doesNotMatch(entry.sectionHtml, /data-primitive-/);
  }
  assert.deepEqual(detached.map(s => s.sectionHtml), originalHtml);
  assert.ok(detached.every(s => !s.composition));
  assert.equal(missing.chartMeta?.title, slide.title);
  assert.equal(diverged.chartMeta?.title, '已转存标题');
  assert.ok(!('primitiveMeta' in missing));
  const saved = structuredClone(project);
  assert.equal(await migrateChartPages(project), false);
  assert.deepEqual(project, saved);
});

test('a project with only an unbound legacy body still needs one save, without a measurement window', async () => {
  const { project, slide } = deck('legacy-hand-edited');
  require('../scripts/studio-legacy-chart-fixture.cjs')(project, { digest, validateComposition });
  project.slides = [project.slides[2]];
  delete project.revisions[slide.id];
  assert.equal(await migrateChartPages(project), true);
  assert.equal(project.slides[0].composition, undefined);
  assert.match(project.slides[0].sectionHtml, /手改旧页/);
  assert.equal(await migrateChartPages(project), false);
});

test('managed markup round-trips through the DOM and ignores chrome and transient UI state only', () => {
  const { slide } = deck();
  const chrome = serialize(parseFragment(slide.sectionHtml)).replace(slide.title, '新标题')
    .replace('data-chart-id=', 'data-studio-point-target="" data-chart-id=');
  protectBody(slide, chrome);
  for (const html of [chrome.replace('>165<', '>168<'), chrome.replace('fill-opacity="0.46"', 'fill-opacity="1"'),
    chrome.replace('data-chart-id="income"', 'data-chart-id="growth"'), '<section></section>']) {
    assert.throws(() => protectBody(slide, html));
    assert.equal(slideView({ ...slide, sectionHtml: html }).componentInfo?.status, 'stale');
  }
  const unknown = structuredClone(slide);
  unknown.composition!.rendererVersion = 'future';
  assert.equal(slideView(unknown).componentInfo?.status, 'stale');
  assert.equal(slideView(unknown).sectionHtml, slide.sectionHtml);
  assert.throws(() => validateComposition(unknown));
  slide.composition!.spec.datasets[0].rows[0].cells.revenue = { kind: 'missing' };
  assert.throws(() => validateComposition(slide));
});

test('bar and label resolve to one row, even after a move. Fabricated and stale references are rejected', () => {
  const { slide } = deck();
  const a = pick(slide, 'q3');
  const b = pick(slide, 'q3', 'text');
  assert.notDeepEqual(a.elementPath, b.elementPath);
  for (const ref of [a, b]) {
    const moved = resolveStudioRefTarget(ref, ['other', slide.id])!;
    assert.equal(moved.slideIndex, 1);
    validatePoint(slide, moved);
    for (const patch of [{ blockId: 'growth' }, { partId: 'q4' }, { compositionRevision: 3 },
      { compositionKey: 'wrong' }, { elementPath: [123] }, { slideId: 'other' }]) {
      assert.throws(() => validatePoint(slide, { ...ref, ...patch }));
    }
  }
  assert.equal(resolveStudioRefTarget(a, ['other']), undefined);
  assert.throws(() => pointEditArgs(slide, a, '只强调第四季度'), /不一致/);
  assert.equal(pointCommand('检查这个数有没有问题', a), undefined);
});

test('English point editing matches the on-screen example and requires explicit sync permission', () => {
  const { slide } = deck();
  const ref = pick(slide, 'q4', 'text');
  setUiLocale('en');
  try {
    const example = tr('例如：改为 120，并同步关联指标').replace(/^e\.g\. /, '');
    assert.equal(pointEditArgs(slide, ref, example)?.syncLinked, true);
    const request = 'Please set Q4 to 192 and update related figures.';
    const args = pointEditArgs(slide, ref, request)!;
    assert.equal(args.syncLinked, true);
    const edit = planChartEdit(slide, args, request, ref);
    assert.equal(edit.spec.layout, 'split-4-8');
    assert.equal(resolveComposition(edit.spec).metricValue, '+60%');
    assert.equal(pointCommand('Highlight Q4', ref)?.op, 'setHighlight');
    assert.equal(pointCommand('Set status to In review', ref, 'text')?.value, 'In review');
    assert.equal(pointCommand('Change title to Team growth', { ...ref, partId: undefined })?.text, 'Team growth');
    assert.throws(() => pointEditArgs(slide, ref, 'Highlight Q3'), /quarter/);
    assert.throws(() => pointEditArgs(slide, ref, 'Set to 192 USD'), /unit/);
    for (const text of [
      'Set Q4 to 192', 'Please do not update related figures', 'Set to 192 and update related figures?',
      'Set to 192 but do not sync linked metrics', 'Do not set Q4 to 192 and update related figures',
      '“Set Q4 to 192 and update related figures”', 'Set to 1 92 and update related figures',
    ]) {
      assert.throws(() => planChartEdit(slide, args, text, ref), /update related figures/, text);
    }
  } finally {
    setUiLocale('zh-CN');
  }
});

test('shared values require an explicit user request as well as tool authorization. A highlight is local', () => {
  const { slide } = deck();
  const ref = pick(slide, 'q4', 'text');
  const prompt = '把 Q4 改为 192 万元，并同步本页关联指标';
  const args = pointEditArgs(slide, ref, prompt)!;
  for (const text of ['只修改这里，不要同步', '不要自动同步关联指标', '是否同步本页关联指标？']) {
    assert.throws(() => planChartEdit(slide, args, text, ref), /同步/);
  }
  for (const request of ['把 Q4 改为 192，并同步更新关联指标和文案', '同步更新本页关联指标，把 Q4 改为 192', '改到192万元并同步更新标题和结论', '改到192万元，并同步']) {
    const direct = pointEditArgs(slide, ref, request)!;
    assert.ok(direct.syncLinked);
    assert.match(planChartEdit(slide, direct, request, ref).title, /192/);
  }
  for (const unit of ['ms', 'GB', 'QPS', '㎡', 'kW', 'MB/s', '％']) {
    assert.equal(pointCommand('改成 192 ' + unit, ref)?.unit, unit.replace('％', '%'));
    assert.throws(() => pointEditArgs(slide, ref, '改成 192 ' + unit), /单位/);
  }
  assert.equal(pointCommand('改成 1 92 万元', ref), undefined);
  assert.throws(() => planChartEdit(slide, { ...args, syncLinked: false }, prompt, ref), /同步/);
  for (const patch of [{ rowId: 'q1' }, { value: 'NaN' }, { datasetId: 'else' }, { columnId: 'x' },
    { op: 'patch' }, { css: 'color:red' }]) {
    assert.throws(() => planChartEdit(slide, { ...args, operations: [{ ...args.operations[0], ...patch }] }, prompt, ref));
  }
  const changed = planChartEdit(slide, args, prompt, ref);
  assert.equal(changed.spec.layout, 'split-4-8');
  assert.equal(resolveComposition(changed.spec).metricValue, '+60%');
  assert.match(changed.shellHtml!, /192 万元/);
  assert.match(changed.shellHtml!, /72 万元/);
  const q3 = pick(slide, 'q3');
  const high = planChartEdit(slide, pointEditArgs(slide, q3, '只强调第三季度')!, '只强调第三季度', q3);
  assert.equal(high.spec.layout, 'split-4-8');
  assert.equal(resolveComposition(high.spec).metricValue, '+50%');
  assert.deepEqual(high.spec.datasets, slide.composition!.spec.datasets);
  assert.equal(slide.composition!.spec.layout, 'split-4-8');
  assert.equal(slide.composition!.spec.blocks[1].highlight.mode, 'max');
});

test('project view, history and narration do not include the original dataset or chart ticks', () => {
  const page = fixture();
  page.spec.datasets[0].rows[2].cells.revenue = { kind: 'number', value: '165', original: 'private-source' };
  const { sectionHtml, composition } = renderColumn(page);
  const slide = { ...deck().slide, sectionHtml, composition };
  const summary = semanticSection(slide);
  assert.doesNotMatch(summary, /<svg|>200<|data-chart-/);
  assert.equal(summary.split('Q3 165万元').length, 2);
  assert.doesNotMatch(JSON.stringify([slideView(slide), describeComposition(slide), summary]), /private-source|"datasets"/);
  const rev = revisionFields(slide);
  assert.equal(slide.composition.spec.layout, 'split-4-8');
  assert.equal(rev.composition!.spec.layout, 'split-4-8');
  slide.composition.spec.blocks[0].headline = '新标题';
  assert.notEqual(rev.composition!.spec.blocks[0].headline, '新标题');
});

test('ordinary, script-only and template projects do not expose the component tool', () => {
  const { project, slide } = deck();
  const hasTool = (p: StudioProject, channel: 'deck' | 'script' = 'deck') =>
    getActiveStudioAgentTools(p, channel).some(t => t.name === 'edit_chart');
  assert.ok(hasTool(project));
  assert.equal(isReadOnlyStudioTool('edit_chart'), false);
  assert.equal(hasTool(project, 'script'), false);
  assert.equal(hasTool({ ...project, kind: 'template' }), false);
  delete slide.composition;
  assert.equal(hasTool(project), false);
  protectBody(slide, '<section>任意普通页</section>');
});

test('batch HTML preflight protects every component before an unrelated page can be changed', async () => {
  const { project, slide } = deck();
  project.slides.unshift({ ...slide, id: 'plain', composition: undefined, sectionHtml: '<section>old</section>' });
  await assert.rejects(reflowEdits(project, [
    { idx: 0, nextHtml: '<section>new</section>' }, { idx: 1, nextHtml: slide.sectionHtml.replace('>165<', '>100<') },
  ]), /edit_chart/);
  assert.equal(project.slides[0].sectionHtml, '<section>old</section>');
  assert.deepEqual(project.revisions, {});
});

test('queued writes reject an old base and cancellation, and restore the deck when JSON rename fails', async () => {
  const { project, slide } = deck('atomic-case');
  await writeDeckHtmlFromProject(project);
  const key = mutationKey(project, slide);
  const page = fixture();
  page.spec.blocks[1].highlight = { mode: 'row', rowId: 'q3' };
  const { sectionHtml, composition } = renderColumn({ ...page, revision: 2 });
  const apply = (_p: StudioProject, s: StudioSlide) => { Object.assign(s, { sectionHtml, composition }); };
  const [first, stale] = await Promise.allSettled([commitChartChange(project, 0, key, apply), commitChartChange(project, 0, key, apply)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(stale.status, 'rejected');
  const next = mutationKey(project, project.slides[0]);
  await assert.rejects(commitChartChange(project, 0, next, apply, AbortSignal.abort()));
  const htmlPath = studioDeckHtmlPath(project.id);
  const html = await readFile(htmlPath, 'utf8');
  const original = structuredClone(project);
  const json = join(studioProjectDir(project.id), 'project.json');
  await rm(json);
  await mkdir(json);
  await assert.rejects(commitChartChange(project, 0, next, (_p, s) => { Object.assign(s, slide); }));
  assert.deepEqual(project, original);
  assert.equal(await readFile(htmlPath, 'utf8'), html);
});

test('brand and project renames leave identical strings in the chart untouched', async () => {
  const { project, slide } = deck('rename-case');
  const service = new StudioService();
  project.outline!.brandName = 'Q3';
  project.outline!.projectName = '季度收入';
  await writeDeckHtmlFromProject(project);
  await service.openProject(project.id);
  await service.applyTweaks({ brandName: '华东', projectName: '本年回顾' });
  const current = (await loadStudioProject(project.id))!.slides[0];
  const { shellHtml, bodyHtml } = validateComposition(current);
  assert.match(shellHtml, /华东/);
  assert.match(shellHtml, /本年回顾/);
  assert.match(bodyHtml, />Q3</);
  assert.match(bodyHtml, />季度收入</);
  assert.deepEqual(current.composition, slide.composition);
});

test('revision restore and rail duplicates persist separate specifications, ordinary undo clears the binding', async () => {
  const { project, slide } = deck('revision-case');
  project.revisions[slide.id] = [{ revId: 'old', reason: '旧页', createdAt: '', layoutId: 'auto', sectionHtml: '<section>旧页</section>' }];
  await writeDeckHtmlFromProject(project);
  const service = new StudioService();
  await service.openProject(project.id);
  await service.applyRailMutation([slide.sectionHtml, slide.sectionHtml], { op: 'duplicate', index: 0 }, project.id);
  const copy = (await loadStudioProject(project.id))!.slides[1];
  assert.notEqual(copy.id, slide.id);
  assert.deepEqual(copy.composition, slide.composition);
  await service.restoreRevision(slide.id, 'old');
  assert.equal((await loadStudioProject(project.id))!.slides[0].composition, undefined);
  assert.ok(await service.undoSlide(0));
  assert.deepEqual((await loadStudioProject(project.id))!.slides[0].composition, slide.composition);
  assert.ok(await service.redoSlide(0));
  assert.equal((await loadStudioProject(project.id))!.slides[0].composition, undefined);
});

test('opening an interrupted rebuild restores the prior component and canvas while retaining the new outline', async () => {
  const { project, slide } = deck('interrupted-column');
  await writeDeckHtmlFromProject(project);
  project.outline!.slides[0].title = '尚未完成的新标题';
  await syncInPlaceGeneratingSlides(project, [slide.id], {
    pushRevision(s, reason) {
      project.revisions[s.id] = [{ revId: 'before', createdAt: '', reason, layoutId: s.layoutId,
        sectionHtml: s.sectionHtml, ...revisionFields(s) }];
    },
    writeDeckAndSyncCanvas: async () => { await writeDeckHtmlFromProject(project); },
  });
  assert.equal(project.slides[0].composition, undefined);
  assert.match(await readFile(studioDeckHtmlPath(project.id), 'utf8'), /data-studio-generating/);
  const reopened = new StudioService();
  await reopened.openProject(project.id);
  const restored = reopened.project!.slides[0];
  assert.equal(restored.title, slide.title);
  assert.equal(restored.status, 'done');
  assert.ok(restored.error);
  assert.equal(reopened.project!.outline!.slides[0].title, '尚未完成的新标题');
  const { data } = validateComposition(restored);
  assert.ok('metricValue' in data);
  assert.equal(data.metricValue, '+50%');
  const html = await readFile(studioDeckHtmlPath(project.id), 'utf8');
  assert.match(html, /data-chart-root/);
  assert.doesNotMatch(html, /<section[^>]*data-studio-generating/);
  assert.deepEqual((await loadStudioProject(project.id))!.slides[0].composition, slide.composition);
});

test('a middle point changes the narration fingerprint even when the summary and axes are unchanged', () => {
  const page = fixture();
  const textKey = () => slideTextHash(renderColumn(page).sectionHtml);
  const original = textKey();
  page.spec.blocks[1].highlight = { mode: 'row', rowId: 'q3' };
  assert.equal(textKey(), original);
  page.spec.datasets[0].rows[2].cells.revenue = { kind: 'number', value: '166', original: '165', edited: true };
  assert.notEqual(textKey(), original);
});

test('consecutive inline edits save in order, keep focus and unlink only the manual caption', async () => {
  const { project, slide } = deck('inline-order');
  const service = new StudioService();
  await writeDeckHtmlFromProject(project);
  service.project = project;
  let echoes = 0;
  service.on('section-updated', () => echoes++);
  const first = slide.sectionHtml.replace('>' + slide.title + '<', '>季度盘点<');
  const second = first.replace(slide.conclusion, '继续观察');
  await Promise.all([service.updateSectionHtml(0, first), service.updateSectionHtml(0, second)]);
  assert.equal(echoes, 0);
  const saved = (await loadStudioProject(project.id))!;
  assert.equal(saved.slides[0].title, '季度盘点');
  assert.equal(saved.outline!.slides[0].conclusion, '继续观察');
  assert.deepEqual(saved.slides[0].composition, slide.composition);
  assert.equal(saved.revisions[slide.id].length, 1, 'rapid inline edits share an undo snapshot');
  assert.ok(await service.undoSlide(0));
  assert.equal(project.slides[0].title, slide.title);
  assert.equal(project.slides[0].conclusion, slide.conclusion);
  await service.updateSectionHtml(0, first);
  const current = project.slides[0];
  assert.equal(current.title, '季度盘点');
  assert.equal(current.conclusion, slide.conclusion);
  const ref = pick(current, 'q4');
  const prompt = '改为 192，并同步更新标题和结论';
  const changed = planChartEdit(current, pointEditArgs(current, ref, prompt)!, prompt, ref);
  assert.equal(changed.title, '季度盘点');
  assert.match(changed.conclusion, /192/);
  assert.equal(changed.spec.captions?.title, undefined);
  assert.ok(changed.spec.captions?.conclusion);
  await assert.rejects(service.updateSectionHtml(0, first.replace('>165<', '>168<')), /受保护/);
  current.composition!.specKey = 'out-of-sync';
  await service.updateSectionHtml(0, first.replace('季度盘点', '手改标题'));
  assert.equal((await loadStudioProject(project.id))!.slides[0].title, '手改标题');
  assert.throws(() => validateComposition(project.slides[0]));
});

test('preview, timing and the saved prep deck include semantic chart text', async () => {
  const { project, slide } = deck('semantic-prep');
  const plain = (id: string, text: string) => ({ ...slide, id, composition: undefined, sectionHtml: '<section>' + text + '</section>' });
  project.slides = [plain('intro', '开场'), slide, plain('body', '正文'.repeat(65)), plain('end', '结束')];
  const service = new StudioService({ pdfExporter: async (_id, file) => { await writeFile(file, '%PDF-1.4 test'); } });
  service.project = project;
  await writeDeckHtmlFromProject(project);
  const preview = service.buildPreviewDeck()!;
  assert.match(preview.slides[1].text, /Q3\s*165万元/);
  const expected = makeTiming(preview.slides.map((s, i) => ({ ...s, light: i === 0 || i === 3 })), 1800, 0);
  await service.rebalanceTalkTiming(1800);
  assert.equal(project.slides[1].budgetSec, expected.slides[2].budgetSec);
  const deckId = await service.syncToPrep(true);
  assert.ok(deckId);
  const saved = await loadDeck(deckId);
  assert.equal(saved!.slides[1].text, preview.slides[1].text);
});
