import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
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
  translateCheckWhy,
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

test('reconcileDeckChrome updates split-span page-fraction totals both with and without page-total role', () => {
  // Legacy split-span footer missing data-studio-role="page-total" (repro of 658c366c02b2 P12 "12 / 12")
  const legacySplit = `<section data-layout="chapter">
    <footer>
      <div data-studio-role="page-fraction" style="display:flex;gap:6px;">
        <span data-studio-role="page-num">12</span>
        <span style="color:#8F8A82;">/</span>
        <span style="color:#8F8A82;">12</span>
      </div>
    </footer>
  </section>`;
  const deck16 = Array.from({ length: 16 }, (_, idx) =>
    idx === 11 ? legacySplit : '<section data-layout="auto"><span data-studio-role="page-num">01</span></section>',
  );
  const rec = reconcileDeckChrome(deck16, 'cobalt-risograph');
  assert.match(rec[11], /data-studio-role="page-num">12<\/span>/);
  assert.match(rec[11], /<span style="color:#8F8A82;">\/<\/span>\s*<span style="color:#8F8A82;">16<\/span>/);

  // Built-in cobalt-risograph chapter & shell templates now carry explicit page-total markers
  const crChapter = extractLayoutSection('cobalt-risograph', 'chapter');
  assert.match(crChapter, /data-studio-role="page-total"/);
  const recChapter = reconcileDeckChrome(
    Array.from({ length: 16 }, (_, idx) => (idx === 4 ? crChapter : '<section data-layout="auto"></section>')),
    'cobalt-risograph',
  );
  assert.match(recChapter[4], /data-studio-role="page-num">05<\/span>/);
  assert.match(recChapter[4], /data-studio-role="page-total"[^>]*>16<\/span>/);
});

test('checkSampleResidue exempts shell chrome labels, dates, CHAPTER N, THANK YOU boilerplate, and generic uppercase headings', () => {
  const res = checkSampleResidue(
    [
      {
        slide: 1,
        label: '01 封面',
        texts: ['2026 年 12 月', 'CHAPTER 01', 'THANK YOU · 感谢聆听', 'GOVERNANCE', '核心洞察', '核心结论'],
      },
    ],
    '全球人形机器人产业深度研究报告',
    '<section></section>',
  );
  assert.deepEqual(res.fatal, []);
  assert.deepEqual(res.minor, []);

  // Real sample tokens inside THANK YOU or standalone still trigger fatal errors
  const contaminated = checkSampleResidue(
    [{ slide: 1, label: '01', texts: ['THANK YOU · 星云数智', '品牌名称'] }],
    '正常标题',
    '<section></section>',
  );
  assert.equal(contaminated.fatal.length, 2);
});

test('built-in shell contrast tokens, user-slot semantics, and playbook budgets are clean', () => {
  const tealShell = readFileSync(path.join(process.cwd(), 'resources/ppt-studio/styles/teal-paper/shell.html'), 'utf8');
  assert.equal(tealShell.includes('#A8A69E'), false, 'teal-paper/shell.html should not use low-contrast #A8A69E');
  assert.ok(tealShell.includes('#6B6A64'));

  const obsShell = readFileSync(path.join(process.cwd(), 'resources/ppt-studio/styles/obsidian-editorial/shell.html'), 'utf8');
  assert.equal(/#(?:999999|A3A3A3|8C8C8C)/i.test(obsShell), false, 'obsidian-editorial/shell.html should use >=4.5:1 chrome ink');
  assert.ok(obsShell.includes('#6E6E6E'));

  for (const rel of [
    'resources/ppt-studio/styles/vitality-green/layouts.html',
    'resources/ppt-studio/styles/violet-pioneer/layouts.html',
  ]) {
    const html = readFileSync(path.join(process.cwd(), rel), 'utf8');
    const userSlots = html.match(/<image-slot\b[^>]*data-source="user"[^>]*>/g) || [];
    assert.ok(userSlots.length >= 1, `${rel} should have at least one data-source="user" slot`);
    for (const tag of userSlots) {
      assert.equal(/\bdata-prompt=/.test(tag), false, `${rel} data-source="user" slot must not carry conflicting data-prompt`);
    }
  }

  const industryPb = readFileSync(path.join(process.cwd(), 'resources/ppt-studio/playbooks/industry-research/playbook.md'), 'utf8');
  assert.match(industryPb, /280～360/);
  assert.match(industryPb, /<image-slot>/);

  const keynotePb = readFileSync(path.join(process.cwd(), 'resources/ppt-studio/playbooks/keynote-speech/playbook.md'), 'utf8');
  assert.match(keynotePb, /fit="cover"/);
  assert.match(keynotePb, /章节/);
});

test('deck_checks.js promotes absolute/transformed text overlaps to problems with 0.15 ratio threshold', () => {
  type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
  type MockEl = {
    nodeType: number;
    tagName?: string;
    attrs: Record<string, string>;
    style: Record<string, string>;
    rect: Rect;
    parentElement: MockEl | null;
    childNodes: MockEl[];
    children: MockEl[];
    nodeValue?: string;
    textContent: string;
    scrollWidth: number;
    clientWidth: number;
    scrollHeight: number;
    clientHeight: number;
    hasAttribute: (k: string) => boolean;
    getAttribute: (k: string) => string | null;
    getBoundingClientRect: () => Rect;
    closest: (sel: string) => MockEl | null;
    querySelector: () => MockEl | null;
    querySelectorAll: (sel: string) => MockEl[];
    contains: (other: MockEl) => boolean;
    remove: () => void;
  };
  const makeRect = (l: number, t: number, w: number, h: number): Rect => ({
    left: l, top: t, width: w, height: h, right: l + w, bottom: t + h,
  });
  const makeEl = (tag: string, rect: Rect, style: Record<string, string> = {}, attrs: Record<string, string> = {}): MockEl => {
    const el: MockEl = {
      nodeType: 1, tagName: tag.toUpperCase(), attrs,
      style: {
        display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible',
        color: 'rgb(10, 10, 10)', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', fontSize: '20px', fontFamily: 'sans-serif', writingMode: 'horizontal-tb',
        position: 'static', transform: 'none', ...style,
      },
      rect, parentElement: null, childNodes: [], children: [], textContent: '',
      scrollWidth: rect.width, clientWidth: rect.width, scrollHeight: rect.height, clientHeight: rect.height,
      hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      getBoundingClientRect: () => rect,
      closest: () => null,
      querySelector: () => null,
      querySelectorAll(sel: string) {
        if (sel !== '*') return [];
        const list: MockEl[] = [];
        const walk = (n: MockEl) => {
          for (const ch of n.children) { list.push(ch); walk(ch); }
        };
        walk(el);
        return list;
      },
      contains(other: MockEl) {
        let cur: MockEl | null = other;
        while (cur) { if (cur === el) return true; cur = cur.parentElement; }
        return false;
      },
      remove() {},
    };
    return el;
  };
  const addChild = (p: MockEl, c: MockEl) => {
    c.parentElement = p;
    p.childNodes.push(c);
    if (c.nodeType === 1) p.children.push(c);
    return c;
  };
  const addText = (p: MockEl, text: string) => {
    const tn: MockEl = {
      nodeType: 3, attrs: {}, style: {}, rect: p.rect, parentElement: p, childNodes: [], children: [],
      nodeValue: text, textContent: text, scrollWidth: 0, clientWidth: 0, scrollHeight: 0, clientHeight: 0,
      hasAttribute: () => false, getAttribute: () => null, getBoundingClientRect: () => p.rect,
      closest: () => null, querySelector: () => null, querySelectorAll: () => [], contains: () => false, remove() {},
    };
    p.childNodes.push(tn);
    p.textContent += text;
    return tn;
  };

  const runChecks = (slides: MockEl[]) => {
    const src = readFileSync(path.join(process.cwd(), 'resources/ppt-studio/runtime/deck_checks.js'), 'utf8');
    let selNode: MockEl | null = null;
    const doc = {
      querySelectorAll: (sel: string) => (sel === 'deck-stage > section' ? slides : []),
      createRange: () => ({
        selectNodeContents: (n: MockEl) => { selNode = n; },
        setStart: (n: MockEl) => { selNode = n; },
        setEnd() {},
        getClientRects: () => (selNode ? [selNode.parentElement!.rect] : []),
        getBoundingClientRect: () => (selNode ? selNode.parentElement!.rect : makeRect(0, 0, 0, 0)),
      }),
      createTreeWalker: (root: MockEl) => {
        const nodes: MockEl[] = [];
        const walk = (n: MockEl) => {
          for (const ch of n.childNodes) {
            if (ch.nodeType === 3) nodes.push(ch);
            else walk(ch);
          }
        };
        walk(root);
        let idx = 0;
        return { nextNode: () => (idx < nodes.length ? nodes[idx++] : null) };
      },
      createElement: (tag: string) => makeEl(tag, makeRect(0, 0, 100, 20)),
      body: { appendChild() {} },
    };
    const fn = vm.runInNewContext(`(${src})`, {
      document: doc,
      NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: (el: MockEl) => el.style,
    }) as (opts?: Record<string, unknown>) => {
      problems: Array<{ slide: number; why: string; text: string }>;
      warnings: Array<{ slide: number; why: string; text: string }>;
    };
    return fn({});
  };

  // Case 1: Rotated absolute vertical axis label clipping a quadrant label by ~22% (repro of de42adb285bf P13)
  const slide1 = makeEl('section', makeRect(0, 0, 1920, 1080), { backgroundColor: 'rgb(255, 255, 255)' }, { 'data-label': '13 战略象限' });
  const rotatedWrap = addChild(slide1, makeEl('div', makeRect(100, 420, 28, 220), { position: 'absolute', transform: 'matrix(0, -1, 1, 0, 0, 0)' }));
  addText(rotatedWrap, 'AI大模型投入与估值');
  const quadLabel = addChild(slide1, makeEl('div', makeRect(114, 520, 240, 100)));
  addText(quadLabel, '左下：垂直与合规先锋');

  const res1 = runChecks([slide1]);
  assert.ok(
    res1.problems.some((p) => p.why === 'overlapping text blocks'),
    `expected rotated overlap to be promoted to problem, got problems=${JSON.stringify(res1.problems)} warnings=${JSON.stringify(res1.warnings)}`,
  );
  assert.equal(translateCheckWhy('overlapping text blocks'), '文字块发生重叠遮挡');

  // Case 2: Static siblings sharing an outer absolute wrapper with ~20% overlap do NOT become a problem
  const slide2 = makeEl('section', makeRect(0, 0, 1920, 1080), { backgroundColor: 'rgb(255, 255, 255)' }, { 'data-label': '02 正常页' });
  const sharedAbs = addChild(slide2, makeEl('div', makeRect(0, 0, 1920, 1080), { position: 'absolute' }));
  const boxA = addChild(sharedAbs, makeEl('div', makeRect(100, 100, 200, 100)));
  addText(boxA, '左侧标题标签');
  const boxB = addChild(sharedAbs, makeEl('div', makeRect(260, 100, 200, 100)));
  addText(boxB, '右侧相邻内容');
  const res2 = runChecks([slide2]);
  assert.equal(res2.problems.some((p) => p.why === 'overlapping text blocks'), false);
  assert.equal(res2.warnings.some((p) => p.why === 'overlapping text blocks'), false);
});

test('readCustomStyleManifest caches by mtime/size, isolates mutations, and buildStandardPageShell reuses styleDocsCache', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const {
    buildStandardPageShell,
    invalidateStyleCache,
    readCustomStyleManifest,
    setCustomStylesRoot,
  } = await import('./ppt-styles');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'ppt-styles-cache-test-'));
  const styleId = 'custom-cache-check';
  const stylePath = path.join(dir, styleId);
  mkdirSync(stylePath, { recursive: true });
  writeFileSync(path.join(stylePath, 'layouts.html'), '<deck-stage><section>hi</section></deck-stage>', 'utf8');
  writeFileSync(
    path.join(stylePath, 'manifest.json'),
    JSON.stringify({ id: styleId, name: 'Alpha Style', vibe: 'clean', suitableFor: 'deck', accentColor: '#1B1AB4', pageBg: '#FFFFFF' }),
    'utf8',
  );

  try {
    setCustomStylesRoot(dir);
    const m1 = readCustomStyleManifest(styleId);
    assert.ok(m1);
    assert.equal(m1.name, 'Alpha Style');

    // Mutating the returned object must not corrupt the cached entry.
    m1.name = 'Mutated Locally';
    const m2 = readCustomStyleManifest(styleId);
    assert.equal(m2?.name, 'Alpha Style');

    // Updating manifest.json on disk invalidates the cache via mtime/size check.
    writeFileSync(
      path.join(stylePath, 'manifest.json'),
      JSON.stringify({ id: styleId, name: 'Beta Style Updated', vibe: 'sharp', suitableFor: 'deck', accentColor: '#1B1AB4', pageBg: '#FFFFFF' }),
      'utf8',
    );
    const m3 = readCustomStyleManifest(styleId);
    assert.equal(m3?.name, 'Beta Style Updated');

    // Built-in shell renders via styleDocsCache without throwing and preserves placeholders.
    const shell1 = buildStandardPageShell('cobalt-white', 0, 5, { title: '缓存测试标题', chapter: '第一章' });
    const shell2 = buildStandardPageShell('cobalt-white', 1, 5, { title: '第二页标题', chapter: '第二章' });
    assert.ok(shell1.includes('缓存测试标题'));
    assert.ok(shell2.includes('第二页标题'));
  } finally {
    setCustomStylesRoot(null);
    invalidateStyleCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
