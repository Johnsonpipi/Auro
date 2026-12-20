import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adjustSectionStepCount,
  assembleDeckHtml,
  buildStandardPageShell,
  checkSampleResidue,
  collectImageSlotIds,
  dedupeSlideImageSlotIds,
  extractLayoutSection,
  extractSlideVisualOutline,
  extractSlotsFromSections,
  listStyleCatalogs,
  normalizeStyleId,
  parseDeckSections,
  reconcileDeckChrome,
} from './ppt-styles';

test('ppt-styles parses all 8 built-in style catalogs with expected layout counts and legacy aliases', () => {
  const catalogs = listStyleCatalogs();
  assert.deepEqual(
    catalogs.map((c) => c.id),
    [
      'cobalt-white',
      'obsidian-editorial',
      'teal-paper',
      'ink-grid',
      'violet-pioneer',
      'vitality-green',
      'soft-glow-editorial',
      'cobalt-risograph',
    ],
  );
  for (const cat of catalogs) {
    assert.equal(cat.source, 'builtin');
    assert.ok(cat.layouts.length >= 12, `${cat.id} should have >= 12 layouts`);
    assert.equal(cat.layouts.some((l) => l.hasImageSlot), true, `${cat.id} should have image-slot layouts`);
    const shell = buildStandardPageShell(cat.id, 2, 10, {
      brandName: '测试品牌',
      projectName: '专项方案',
      chapter: '核心方案',
      title: '测试标题',
      conclusion: '核心结论',
    });
    assert.match(shell, /^<section\b[\s\S]*<\/section>$/);
    assert.match(shell, /测试品牌/);
    assert.match(shell, /测试标题/);
    assert.match(shell, /核心结论/);
    assert.match(shell, /03/);
  }
  assert.equal(normalizeStyleId('azure-white'), 'cobalt-white');
  assert.equal(normalizeStyleId('navy-red-paper'), 'obsidian-editorial');
  assert.equal(normalizeStyleId('ocean-vermilion'), 'teal-paper');
  assert.equal(normalizeStyleId('custom-tpl-4bba35ef882b'), 'cobalt-white');
  assert.equal(normalizeStyleId('custom-tpl-5e46b79030e6'), 'obsidian-editorial');
  assert.equal(normalizeStyleId('custom-tpl-e2df78539a89'), 'teal-paper');
  assert.equal(normalizeStyleId('custom-tpl-eeb09ed9ab80'), 'ink-grid');
  assert.equal(normalizeStyleId('custom-tpl-4c44e513f133'), 'violet-pioneer');
  assert.equal(normalizeStyleId('custom-tpl-2dab7b7ae0a2'), 'vitality-green');
  assert.equal(normalizeStyleId('custom-tpl-14041797af25'), 'soft-glow-editorial');
  assert.equal(normalizeStyleId('custom-tpl-60ca25a19a67'), 'cobalt-risograph');
});

test('extractLayoutSection strips sample image-slot src and assigns slotPrefix', () => {
  const sec = extractLayoutSection('cobalt-white', 'cover', { label: '01 封面', slotPrefix: 's01' });
  assert.ok(sec.includes('data-label="01 封面"'));
  assert.ok(sec.includes('data-layout="cover"'));
  assert.ok(sec.includes('id="s01-tpl-cover-img"'));
  assert.equal(/<image-slot[^>]*\bsrc=/.test(sec), false);
  assert.equal(sec.includes('data-prompt-hash'), false);
});

test('reconcileDeckChrome updates skip-aware page numbers, brand names, logo, and project name across built-in styles', () => {
  const cwCover = extractLayoutSection('cobalt-white', 'cover');
  const cwToc = extractLayoutSection('cobalt-white', 'toc');
  const cwCh1 = extractLayoutSection('cobalt-white', 'chapter');
  const cwSkipped = extractLayoutSection('cobalt-white', 'numbered-rows').replace('<section ', '<section data-deck-skip ');
  const cwSplit = extractLayoutSection('cobalt-white', 'split-visual');
  const cwRec = reconcileDeckChrome([cwCover, cwToc, cwCh1, cwSkipped, cwSplit], 'cobalt-white', {
    brandName: '秋叶书社',
    projectName: '教学数据智能中台',
    logoAsset: 'assets/logo.png',
  });
  assert.ok(cwRec[0].includes('秋叶书社'));
  assert.equal(cwRec[0].includes('品牌名称'), false);
  assert.ok(cwRec[0].includes('data-studio-logo="1"'));
  assert.ok(cwRec[1].includes('>02<'));
  assert.ok(cwRec[2].includes('>03<'));
  assert.ok(cwRec[4].includes('>04<'));
  assert.ok(cwRec[4].includes('教学数据智能中台'));

  const vpSlides = [0, 1, 2].map((idx) =>
    buildStandardPageShell('violet-pioneer', idx, 3, {
      brandName: '旧品牌',
      projectName: '旧项目',
      chapter: `第${idx + 1}章`,
      title: `页面 ${idx + 1}`,
      conclusion: '核心结论',
    }),
  );
  const vpRec = reconcileDeckChrome(vpSlides, 'violet-pioneer', {
    brandName: '星辰阅读',
    projectName: '企业智能体中枢',
  });
  assert.ok(vpRec[1].includes('02 / 03'));
  assert.ok(vpRec[2].includes('03 / 03'));
  assert.ok(vpRec[2].includes('星辰阅读'));
  assert.ok(vpRec[2].includes('企业智能体中枢'));

  const oeSlides = [0, 1, 2].map((idx) =>
    buildStandardPageShell('obsidian-editorial', idx, 3, {
      brandName: '旧品牌',
      projectName: '旧项目',
      chapter: `第${idx + 1}章`,
      title: `页面 ${idx + 1}`,
      conclusion: '核心结论',
    }),
  );
  const oeRec = reconcileDeckChrome(oeSlides, 'obsidian-editorial', {
    brandName: '北岸书社',
    projectName: '集团一体化运营底座',
  });
  assert.ok(oeRec[0].includes('>01<'));
  assert.ok(oeRec[1].includes('02 / 03'));
  assert.ok(oeRec[2].includes('03 / 03'));
  assert.ok(oeRec[2].includes('北岸书社'));
});

test('adjustSectionStepCount modifies paired step+arrow rows and uniform card grids cleanly', () => {
  const pipeline = `<section data-layout="auto">
    <div style="display:flex;align-items:center;gap:12px;">
      <div style="flex:1;">步骤一</div><div>›</div>
      <div style="flex:1;">步骤二</div><div>›</div>
      <div style="flex:1;">步骤三</div><div>›</div>
      <div style="flex:1;">步骤四</div>
    </div>
    <div style="display:flex;align-items:center;gap:12px;">
      <div style="flex:1;">这份合同草拟</div><div>→</div>
      <div style="flex:1;">法务合规审核</div><div>→</div>
      <div style="flex:1;">用印归档留痕</div><div>→</div>
      <div style="flex:1;">履约自动追踪</div>
    </div>
  </section>`;
  const minus = adjustSectionStepCount(pipeline, -1);
  assert.equal(minus.changed, true);
  assert.equal((minus.html.match(/>›</g) || []).length, 2);

  const plus = adjustSectionStepCount(minus.html, 1);
  assert.equal(plus.changed, true);
  assert.equal((plus.html.match(/>›</g) || []).length, 3);

  // Target the bottom 4-node chain ("这份合同") specifically on a slide with two step rows
  const bottomMinus = adjustSectionStepCount(pipeline, -1, '这份合同');
  assert.equal(bottomMinus.changed, true);
  assert.equal((bottomMinus.html.match(/>›</g) || []).length, 3);
  assert.equal((bottomMinus.html.match(/>→</g) || []).length, 2);

  const cards3 = extractLayoutSection('cobalt-white', 'cards-3');
  const cards4 = adjustSectionStepCount(cards3, 1);
  assert.equal(cards4.changed, true);
  assert.match(cards4.html, /repeat\(4,\s*1fr\)/);
  const cardsBack3 = adjustSectionStepCount(cards4.html, -1);
  assert.equal(cardsBack3.changed, true);
  assert.match(cardsBack3.html, /repeat\(3,\s*1fr\)/);
});

test('assembleDeckHtml, parseDeckSections, extractSlotsFromSections, and checkSampleResidue work end-to-end', () => {
  const cover = extractLayoutSection('cobalt-white', 'cover', { slotPrefix: 'p01' });
  const html = assembleDeckHtml(
    'cobalt-white',
    { title: '秋叶书社 · 教学数据中台方案', brandName: '秋叶书社', projectName: '教学数据中台' },
    [cover],
  );
  assert.ok(html.includes('<script src="studio-guest.js"></script>'));
  const parsed = parseDeckSections(html);
  assert.equal(parsed.length, 1);
  const slots = extractSlotsFromSections(parsed);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].slotId, 'p01-tpl-cover-img');

  const residue = checkSampleResidue(
    [{ slide: 1, label: '01 封面', texts: ['品牌名称', '面向企业全域数据融合与多维语义建模的新一代智能运营架构'] }],
    '秋叶书社 · 教学数据中台方案',
    html,
  );
  assert.ok(residue.fatal.some((f) => f.why.includes('品牌名称')));
  assert.ok(residue.fatal.some((f) => f.why.includes('示例长句')));
});

test('dedupeSlideImageSlotIds & reconcileDeckChrome preserve existing slide image slot IDs during mid-deck insertion', () => {
  const existingP02 = extractLayoutSection('cobalt-white', 'split-visual', { slotPrefix: 'p02' });
  const existingIds = collectImageSlotIds(existingP02);
  assert.ok(existingIds.length >= 1, 'cobalt-white/split-visual should contain an image-slot');
  const origSlotId = existingIds[0];

  // Newly inserted slide at P02 initially generates the exact same template slot ID
  const rawNewP02 = extractLayoutSection('cobalt-white', 'split-visual', { slotPrefix: 'p02' });
  const reserved = new Set(existingIds);
  const dedupedNewP02 = dedupeSlideImageSlotIds(rawNewP02, 1, reserved);
  const newIds = collectImageSlotIds(dedupedNewP02);
  assert.equal(newIds.length, 1);
  assert.notEqual(newIds[0], origSlotId, 'inserted slide must receive a distinct slot ID');

  // Reconcile [cover, newP02, oldP02(now P03)]: old P02 keeps its exact origSlotId!
  const cover = extractLayoutSection('cobalt-white', 'cover', { slotPrefix: 'p01' });
  const reconciled = reconcileDeckChrome([cover, dedupedNewP02, existingP02], 'cobalt-white');
  assert.deepEqual(collectImageSlotIds(reconciled[2]), [origSlotId], 'shifted original slide must keep its slot ID');
  assert.deepEqual(collectImageSlotIds(reconciled[1]), [newIds[0]], 'inserted slide keeps its unique slot ID');
});

test('extractSlideVisualOutline detects hasMedia across all built-in image-slot layouts and keeps long table summary rows', () => {
  const catalogs = listStyleCatalogs();
  const checkedLayouts: string[] = [];
  for (const cat of catalogs) {
    for (const layout of cat.layouts) {
      const sec = extractLayoutSection(cat.id, layout.id, { slotPrefix: 'p02' });
      if (!/<image-slot\b/i.test(sec)) continue;
      checkedLayouts.push(`${cat.id}/${layout.id}`);
      const visual = extractSlideVisualOutline(sec);
      assert.equal(visual.hasMedia, true, `${cat.id}/${layout.id} contains <image-slot> and must set hasMedia=true`);
    }
  }
  assert.ok(checkedLayouts.length >= 6, `expected >= 6 built-in image-slot layouts, got ${checkedLayouts.length}`);

  // Long 11-row table: must preserve header, early rows, AND the final total/summary row
  const tableRows = Array.from({ length: 10 }, (_, i) => `<tr><td>项目 ${i + 1}</td><td>${(i + 1) * 10} 万</td></tr>`).join('');
  const longTableSlide = `<section data-layout="auto">
    <h1>项目报价明细</h1>
    <table>
      <thead><tr><th>模块</th><th>报价</th></tr></thead>
      <tbody>${tableRows}<tr><td>合计</td><td>550 万</td></tr></tbody>
    </table>
  </section>`;
  const tableVisual = extractSlideVisualOutline(longTableSlide);
  assert.ok(tableVisual.outline.includes('合计') && tableVisual.outline.includes('550 万'), 'must retain final summary/total row');
  assert.ok(tableVisual.outline.includes('项目 1'), 'must retain early rows');
});
