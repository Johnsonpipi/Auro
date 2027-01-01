// npm run test:chart-edit -- [output-directory]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseFragment } = require('parse5');
const { output, run } = require('./studio-chart-env.cjs').chartSuite('edit');
const { id, seed, seedOutline } = require('./studio-chart-seed.cjs');
const { StudioService } = require('../build/studio-service');
const { loadStudioProject, writeDeckHtmlFromProject } = require('../build/studio-store');
const { digest, validateComposition } = require('../build/studio-charts/snapshot');
const { exportStudioDeckPptx } = require('../build/html-deck-inspector');

async function current() {
  const project = await loadStudioProject(id);
  const slide = project.slides[0];
  validateComposition(slide);
  return slide;
}

function pick(slide, part, bar, slideIndex = 0) {
  const kids = el => el.childNodes.filter(c => c.tagName && !['script', 'style'].includes(c.tagName));
  const find = (node, path) => {
    const attr = k => node.attrs.find(a => a.name === k)?.value;
    if (attr('data-chart-part') === part && (node.tagName === 'path') === bar) return path;
    for (const [i, child] of kids(node).entries()) {
      const result = find(child, [...path, i]);
      if (result) return result;
    }
  };
  const elementPath = find(kids(parseFragment(slide.sectionHtml))[0], []);
  assert.ok(elementPath?.length);
  return { slideId: slide.id, slideIndex, blockId: slide.composition.spec.blocks[1].id, partId: part, elementPath, label: 'P0' + (slideIndex + 1) + ' · 柱状图',
    snippet: part, compositionRevision: slide.composition.revision, compositionKey: validateComposition(slide).key };
}

async function testLegacy() {
  const project = await loadStudioProject(id);
  const slide = project.slides[0];
  const source = structuredClone(slide.composition.spec);
  require('./studio-legacy-chart-fixture.cjs')(project, { digest, validateComposition });
  await writeDeckHtmlFromProject(project);
  const originalDiagram = (await loadStudioProject(id)).slides[1].sectionHtml;
  await new StudioService().init();
  const saved = await loadStudioProject(id);
  for (const page of [saved.slides[0], saved.revisions[slide.id][0]]) {
    assert.deepEqual(validateComposition(page).composition.spec, source);
    assert.equal(page.composition.revision, 8);
    assert.match(page.sectionHtml, /data-echarts="column"/);
    assert.doesNotMatch(page.sectionHtml, /data-primitive-/);
  }
  assert.equal(saved.slides[1].sectionHtml, originalDiagram);
  assert.equal(saved.slides[1].composition, undefined);
  assert.equal(saved.revisions[slide.id][0].chartMeta.title, slide.title);
  await new StudioService().init();
  assert.equal((await current()).composition.revision, 8);
  const reopened = await loadStudioProject(id);
  const [, missing, diverged] = reopened.revisions[slide.id];
  assert.equal(missing.chartMeta.title, slide.title);
  assert.equal(diverged.chartMeta.title, '已转存标题');
  for (const item of [missing, diverged, reopened.slides[2]]) {
    assert.equal(item.composition, undefined);
    assert.match(item.sectionHtml, /手改/);
  }
  // Auto-resume must migrate before starting the interrupted job. Keep this test offline.
  const settings = require('../build/settings');
  // Use the isolated test profile so the channel resolver sees the override too.
  const { engine } = settings.studioAgentSettings();
  await settings.updateSettings({ studioAgent: { engine: 'antigravity-cli' } });
  project.slideJob = { phase: 'generating' };
  project.phase = 'generating';
  await writeDeckHtmlFromProject(project);
  const service = new StudioService();
  let resumed = false;
  service.generateDeck = async recover => { resumed = recover; };
  try {
    await service.openProject(id);
  } finally {
    await settings.updateSettings({ studioAgent: { engine } });
  }
  assert.equal(resumed, true);
  assert.equal(service.project.phase, 'generating');
  assert.equal((await current()).composition.revision, 8);
  console.log('Legacy dataset, interrupted job, revision and plain diagram migration passed');
}

async function testEditing() {
  const service = new StudioService();
  const updates = [];
  service.on('section-updated', e => updates.push(e));
  service.on('notice', e => console.log(e));
  await service.init();
  const view = (await service.state()).project;
  assert.equal(view.slides[0].componentInfo.status, 'ready');
  assert.doesNotMatch(JSON.stringify(view), /"datasets"/);
  const send = (refTarget, prompt) => service.sendChat({ prompt, activeStep: 'slides', channel: 'deck',
    expectedProjectId: id, refTarget });
  const first = await current();
  const q3 = pick(first, 'q3', true);
  await send(q3, '只强调第三季度');
  const highlighted = await current();
  assert.equal(highlighted.composition.spec.blocks[1].highlight.rowId, 'q3');
  assert.equal(highlighted.cardsStale, false);
  assert.match(highlighted.sectionHtml, />\+50%</);
  assert.equal(updates.length, 1);
  await assert.rejects(send(q3, '改成 120'), /重新选择/);
  const q4 = pick(highlighted, 'q4', false);
  await assert.rejects(send(q4, '改为 192 万元'), /同步/);
  await assert.rejects(send({ ...q4, partId: 'q2' }, '高亮'), /重新选择/);
  assert.equal(updates.length, 1);
  await send(q4, '把 Q4 改为 192 万元，并同步本页关联指标');
  const changed = await current();
  assert.match(changed.sectionHtml, />\+60%</);
  assert.match(changed.title, /192/);
  assert.match(changed.conclusion, /72/);
  assert.ok(changed.cardsStale);
  assert.equal(updates.length, 2);
  assert.ok(await service.undoSlide(0));
  assert.deepEqual((await current()).composition, highlighted.composition);
  assert.ok(await service.redoSlide(0));
  assert.deepEqual((await current()).composition, changed.composition);
  assert.ok((await current()).cardsStale);
  const turn = (await service.state()).project.messages.at(-1);
  assert.ok(await service.undoAgentTurn(turn.id));
  assert.deepEqual((await current()).composition, highlighted.composition);
  await send(q4, '改成192并同步关联指标');
  await service.applyTweaks({ styleId: 'obsidian-editorial' });
  const restarted = new StudioService();
  await restarted.init();
  const reopened = (await restarted.state()).project;
  assert.equal(reopened.outline.styleId, 'obsidian-editorial');
  assert.equal(reopened.slides[0].componentInfo.status, 'ready');
  const themed = await current();
  assert.notEqual(themed.composition.themeKey, changed.composition.themeKey);
  assert.deepEqual(themed.composition.spec, changed.composition.spec);
  assert.match(themed.sectionHtml, />\+60%</);
  assert.doesNotMatch(JSON.stringify(reopened), /"datasets"/);
  const notices = [];
  restarted.on('notice', e => notices.push(e));
  await restarted.exportPptx(path.join(output, 'with-original-notes.pptx'));
  assert.ok(notices.some(n => n.kind === 'warning' && /演讲者备注保留原稿/.test(n.text)), JSON.stringify(notices));
  const exported = await exportStudioDeckPptx(id, path.join(output, 'edited.pptx'));
  assert.equal(exported.chartChecks.length, 2);
  assert.ok(exported.chartChecks.every(c => !c.reason && !c.patch));
  assert.ok(exported.counts.path >= 4);
  console.log('Persisted edit, undo, redo, turn reversal, restyle, reopen and export passed');
}

// Exercise the actual per-page schemas, Electron measurement and export without calling a provider.
async function testMixedGeneration() {
  const { runStudioAgent } = require('../build/studio-agent');
  const { buildStandardPageShell } = require('../build/ppt-styles');
  const { outline } = await loadStudioProject(id);
  const schemas = [];
  require('../build/llm').generateJson = async (_model, _system, _parts, schema) => {
    const fields = schema.properties;
    schemas.push(Object.keys(fields).sort().join(','));
    if (fields.highlight) {
      assert.deepEqual(fields.highlight.enum, ['max', 'r1', 'r2', 'r3', 'r4']);
      return { title: '季度收入对比', headline: '收入逐季增长', highlight: 'max' };
    }
    if (fields.fields) return { fields: Object.fromEntries(Object.keys(fields.fields.properties).map(k => [k, '年度经营回顾'])) };
    const shell = buildStandardPageShell(outline.styleId, 2, 3, outline.slides[2]);
    return { sectionHtml: shell.replace('<!-- CONTENT_AREA -->', '<p style="font-size:40px">客户经理每月走访重点客户</p>') };
  };
  const calls = ['generate_slides_batch', 'check_deck_layout'];
  const service = new StudioService({ agentRunner: params => runStudioAgent({
    ...params, batchWarmupStaggerMs: 0, turnRunner: async () => {
      const name = calls.shift();
      return { text: name ? '' : '生成完成', thinking: '', toolCalls: name ? [{ id: name, name, args: {} }] : [] };
    },
  }) });
  await service.init();
  await service.generateDeck();
  const { slides } = await loadStudioProject(id);
  assert.deepEqual(schemas.sort(), ['fields', 'headline,highlight,title', 'sectionHtml']);
  assert.deepEqual(slides.map(s => s.status), ['done', 'done', 'done']);
  assert.deepEqual(slides.map(s => !!s.composition), [false, true, false]);
  assert.equal(validateComposition(slides[1]).data.metricValue, '+50%');
  const reopened = new StudioService();
  await reopened.init();
  await reopened.sendChat({ prompt: '把 Q4 改为 192 万元，并同步本页关联指标', channel: 'deck', activeStep: 'slides',
    expectedProjectId: id, refTarget: pick(slides[1], 'r4', false, 1) });
  const updated = (await loadStudioProject(id)).slides;
  assert.equal(validateComposition(updated[1]).data.metricValue, '+60%');
  assert.equal(updated[1].conclusion, '第四季度收入达到 192 万元');
  for (const i of [0, 2]) assert.equal(updated[i].sectionHtml, slides[i].sectionHtml);

  const file = path.join(output, 'mixed.pptx');
  const exported = await exportStudioDeckPptx(id, file);
  assert.deepEqual(exported.chartChecks.map(c => c.blockId), ['insight', 'chart']);
  assert.ok(exported.chartChecks.every(c => !c.reason && !c.patch));
  const zip = await require('jszip').loadAsync(fs.readFileSync(file));
  const xml = n => zip.file('ppt/slides/slide' + n + '.xml').async('string');
  assert.match(await xml(1), /年度经营回顾/);
  assert.match(await xml(2), />\+60%</);
  assert.match(await xml(3), /每月走访重点客户/);
  console.log('Mixed generation, reopen, point edit and three-slide PPTX export passed');
}

run(async () => {
  await seed();
  await testLegacy();
  await seed();
  await testEditing();
  await seedOutline();
  await testMixedGeneration();
});
