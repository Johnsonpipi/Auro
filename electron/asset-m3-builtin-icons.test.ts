import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { test } from 'node:test';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import {
  BUILTIN_ICON_CATEGORIES,
  buildBuiltinIconInlineSvg,
  getAllBuiltinIcons,
  getBuiltinIconById,
  isBuiltinIconId,
  listBuiltinIconSummaries,
  resolveBuiltinIconsFilePath,
  searchBuiltinIcons,
  type BuiltinIconEntry,
} from './builtin-icons';
import { sanitizeSvgContent } from './ppt-styles';

function isElement(node: DefaultTreeAdapterTypes.Node): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node;
}

function getAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const target = name.toLowerCase();
  return el.attrs?.find((a) => a.name.toLowerCase() === target)?.value;
}

test('remix-subset.json meets curated count (240-360), compact size (<200KB), unique valid IDs, and 10 categories', () => {
  const jsonPath = resolveBuiltinIconsFilePath();
  const stats = statSync(jsonPath);
  assert.ok(
    stats.size > 20 * 1024 && stats.size < 200 * 1024,
    `Expected remix-subset.json size < 200KB, got ${(stats.size / 1024).toFixed(1)}KB`,
  );

  const all = getAllBuiltinIcons();
  assert.ok(
    all.length >= 240 && all.length <= 360,
    `Expected 240-360 icons, got ${all.length}`,
  );

  const seen = new Set<string>();
  const categories = new Set<string>();
  for (const entry of all) {
    assert.ok(isBuiltinIconId(entry.id), `Invalid builtin icon id: ${entry.id}`);
    assert.ok(!seen.has(entry.id), `Duplicate builtin icon id: ${entry.id}`);
    seen.add(entry.id);

    assert.ok(entry.name.trim().length > 0, `Empty Chinese name for ${entry.id}`);
    assert.ok(entry.nameEn.trim().length > 0, `Empty English name for ${entry.id}`);
    assert.equal(entry.viewBox, '0 0 24 24', `Unexpected viewBox on ${entry.id}`);
    assert.ok(Array.isArray(entry.tags) && entry.tags.length > 0, `Missing tags on ${entry.id}`);
    assert.ok(entry.d.trim().length > 0, `Empty path d on ${entry.id}`);
    categories.add(entry.category);
  }

  for (const cat of BUILTIN_ICON_CATEGORIES) {
    assert.ok(categories.has(cat.id), `Missing expected icon category: ${cat.id}`);
  }
  assert.ok(categories.size >= 10, `Expected at least 10 categories, got ${categories.size}`);

  // Verify singleton cache stability
  assert.equal(getAllBuiltinIcons(), all);
});

test('every built-in icon path matches official @remixicon/react SVG geometry verbatim', () => {
  let remixIcons: Record<string, (props: Record<string, unknown>) => { props?: { viewBox?: string; children?: unknown } }> | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    remixIcons = require('@remixicon/react');
  } catch {
    remixIcons = null;
  }
  assert.ok(remixIcons, 'Expected @remixicon/react to be installed in node_modules');

  const exportByRiId = new Map<string, (props: Record<string, unknown>) => { props?: { viewBox?: string; children?: unknown } }>();
  for (const [exportName, comp] of Object.entries(remixIcons)) {
    if (!exportName.startsWith('Ri') || typeof comp !== 'function') continue;
    const kebab = exportName
      .slice(2)
      .replace(/([a-z])([A-Z])/g, '$1-$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .replace(/([a-zA-Z])(\d)/g, '$1-$2')
      .replace(/(\d)([A-Z])/g, '$1-$2')
      .toLowerCase();
    exportByRiId.set(`builtin:ri-${kebab}`, comp);
  }

  const all = getAllBuiltinIcons();
  for (const entry of all) {
    const comp = exportByRiId.get(entry.id);
    assert.ok(comp, `Icon ${entry.id} not found in installed @remixicon/react`);
    const rendered = comp({});
    assert.equal(rendered?.props?.viewBox, '0 0 24 24', `Unexpected RemixIcon viewBox for ${entry.id}`);
    const child = rendered?.props?.children as { type?: string; props?: { d?: string; fillRule?: string; 'fill-rule'?: string } } | undefined;
    assert.equal(child?.type, 'path', `Expected single <path> child for ${entry.id}`);
    assert.equal(child?.props?.fillRule, undefined, `Unexpected fillRule on ${entry.id}`);
    assert.equal(child?.props?.['fill-rule'], undefined, `Unexpected fill-rule on ${entry.id}`);
    assert.equal(
      entry.d,
      String(child?.props?.d ?? '').trim(),
      `Path d mismatch against official @remixicon/react for ${entry.id}`,
    );
  }
});

test('every built-in icon generates lossless monochrome inline SVG that passes sanitizeSvgContent without evenodd or unsafe tags', () => {
  const forbiddenRe = /evenodd|<script|<use|<style|lineargradient|radialgradient|<filter|javascript:/i;
  const all = getAllBuiltinIcons();

  for (const entry of all) {
    assert.ok(entry.d.trim().length > 0, `Empty path d for ${entry.id}`);
    assert.ok(!forbiddenRe.test(entry.d), `Forbidden payload in path d for ${entry.id}`);

    const rawSvg = buildBuiltinIconInlineSvg(entry);
    assert.ok(!forbiddenRe.test(rawSvg), `Forbidden payload in generated SVG for ${entry.id}`);

    const sanitized = sanitizeSvgContent(rawSvg, { rejectEntity: true });
    assert.ok(!forbiddenRe.test(sanitized), `Forbidden payload after sanitizeSvgContent for ${entry.id}`);

    const frag = parseFragment(sanitized);
    const svgEl = frag.childNodes.find((n): n is DefaultTreeAdapterTypes.Element => isElement(n) && n.tagName.toLowerCase() === 'svg');
    assert.ok(svgEl, `Sanitized output missing <svg> root for ${entry.id}`);
    assert.equal(getAttr(svgEl, 'data-studio-icon'), entry.id);
    assert.equal(getAttr(svgEl, 'data-studio-icon-applied'), entry.id);
    assert.equal(getAttr(svgEl, 'viewBox'), '0 0 24 24');
    assert.equal(getAttr(svgEl, 'fill'), 'currentColor');
    assert.equal(getAttr(svgEl, 'aria-hidden'), 'true');
    assert.equal(getAttr(svgEl, 'fill-rule'), undefined);

    const pathEls = (svgEl.childNodes ?? []).filter(
      (n): n is DefaultTreeAdapterTypes.Element => isElement(n) && n.tagName.toLowerCase() === 'path',
    );
    assert.equal(pathEls.length, 1, `Expected 1 <path> after sanitizeSvgContent for ${entry.id}`);
    assert.equal(
      getAttr(pathEls[0], 'd'),
      entry.d,
      `Path d altered or lost by sanitizeSvgContent for ${entry.id}`,
    );
    assert.equal(getAttr(pathEls[0], 'fill-rule'), undefined);
  }
});

test('buildBuiltinIconInlineSvg preserves safe style/className/extraAttrs and strips hostile attributes/CSS', () => {
  const shield = getBuiltinIconById('builtin:ri-shield-check-line');
  assert.ok(shield, 'Expected builtin:ri-shield-check-line to exist');

  const styledSvg = buildBuiltinIconInlineSvg(shield, {
    style: 'width:28px;height:28px;color:#1B1AB4;',
    className: 'feature-icon hero-badge',
    extraAttrs: 'width="28" height="28" data-label="安全盾牌" onclick="alert(1)" fill-rule="evenodd" data-studio-icon="forged"',
  });

  const sanitized = sanitizeSvgContent(styledSvg);
  const frag = parseFragment(sanitized);
  const svgEl = frag.childNodes.find((n): n is DefaultTreeAdapterTypes.Element => isElement(n) && n.tagName.toLowerCase() === 'svg');
  assert.ok(svgEl);
  assert.equal(getAttr(svgEl, 'data-studio-icon'), 'builtin:ri-shield-check-line');
  assert.equal(getAttr(svgEl, 'data-studio-icon-applied'), 'builtin:ri-shield-check-line');
  assert.equal(getAttr(svgEl, 'class'), 'feature-icon hero-badge');
  assert.equal(getAttr(svgEl, 'style'), 'width:28px;height:28px;color:#1B1AB4;');
  assert.equal(getAttr(svgEl, 'width'), '28');
  assert.equal(getAttr(svgEl, 'height'), '28');
  assert.equal(getAttr(svgEl, 'data-label'), '安全盾牌');
  assert.equal(getAttr(svgEl, 'onclick'), undefined);
  assert.equal(getAttr(svgEl, 'fill-rule'), undefined);

  // Dangerous CSS and fill-rule:evenodd in opts.style are neutralized while preserving CSS variables
  const hostileStyleSvg = buildBuiltinIconInlineSvg(shield, {
    style: 'background:url(javascript:alert(1));fill-rule:evenodd;color:var(--accent);width:24px;',
  });
  assert.ok(!/javascript:/i.test(hostileStyleSvg));
  assert.ok(!/evenodd/i.test(hostileStyleSvg));
  assert.ok(/color:var\(--accent\)/i.test(hostileStyleSvg));

  // Forged invalid entries throw instead of emitting broken SVG
  const forgedEntry: BuiltinIconEntry = {
    ...shield,
    id: 'builtin:ri-bad" onclick="alert(1)',
  };
  assert.throws(() => buildBuiltinIconInlineSvg(forgedEntry), /Invalid built-in icon id/);

  const forgedPath: BuiltinIconEntry = {
    ...shield,
    d: 'M0 0"/><script>alert(1)</script><path d="M0 0',
  };
  assert.throws(() => buildBuiltinIconInlineSvg(forgedPath), /Invalid SVG path data/);
});

test('bilingual Chinese and English BM25 search hits high-relevance icons accurately', () => {
  const topIds = (query: string, limit = 5) =>
    searchBuiltinIcons(query, { limit }).map((hit) => hit.entry.id);

  // Core queries explicitly required
  const securityHits = topIds('安全');
  assert.ok(securityHits.length > 0, 'Expected hits for "安全"');
  assert.ok(
    securityHits.some((id) => id.includes('shield') || id.includes('lock')),
    `Expected shield/lock icon in top hits for "安全", got: ${securityHits.join(', ')}`,
  );

  const deployHits = topIds('部署');
  assert.ok(deployHits.length > 0, 'Expected hits for "部署"');
  assert.ok(
    deployHits.some((id) =>
      id.includes('cloud') || id.includes('server') || id.includes('instance') || id.includes('rocket'),
    ),
    `Expected cloud/server/instance/rocket icon in top hits for "部署", got: ${deployHits.join(', ')}`,
  );

  const growthHits = topIds('增长');
  assert.ok(growthHits.length > 0, 'Expected hits for "增长"');
  assert.ok(
    growthHits.some((id) =>
      id.includes('line-chart') || id.includes('arrow-right-up') || id.includes('funds') || id.includes('rocket'),
    ),
    `Expected chart/arrow-up/funds/rocket icon in top hits for "增长", got: ${growthHits.join(', ')}`,
  );

  const rocketHits = topIds('rocket');
  assert.equal(rocketHits[0], 'builtin:ri-rocket-2-line', `Expected rocket icon #1 for "rocket", got: ${rocketHits.join(', ')}`);

  const dbHits = topIds('database');
  assert.equal(dbHits[0], 'builtin:ri-database-2-line', `Expected database icon #1 for "database", got: ${dbHits.join(', ')}`);

  // Additional high-frequency PPT bilingual business synonyms
  const synonymExpectations: Array<[string, RegExp]> = [
    ['合规', /shield|pass-valid|scales|file-shield/],
    ['隐私', /shield-keyhole|eye-close|spy|lock/],
    ['云', /cloud/],
    ['AI', /ai-|brain|robot|sparkling|chat-ai/],
    ['芯片', /cpu/],
    ['算力', /cpu|server|instance/],
    ['架构', /organization-chart|stacked-chart|node-tree/],
    ['流程', /flow-chart|route|loop|task|refresh/],
    ['趋势', /line-chart|arrow-right-up|funds/],
    ['成本', /money|coin|wallet|coupon|calculator|arrow-right-down/],
    ['团队', /group|user-shared/],
    ['客户', /user|group|customer-service|contacts/],
    ['医疗', /hospital|heart-pulse|stethoscope|capsule|first-aid|syringe/],
    ['文档', /file-|book-/],
    ['搜索', /search/],
    ['设置', /settings|equalizer/],
    ['闪电', /flashlight/],
    ['速度', /speed|flashlight|timer|dashboard/],
    ['告警', /alarm|alert|error-warning|notification/],
    ['定位', /map-pin|crosshair|focus|navigation/],
    ['目标', /focus|crosshair|flag/],
    ['里程碑', /flag|road-map|calendar/],
  ];

  for (const [query, expectedRe] of synonymExpectations) {
    const hits = searchBuiltinIcons(query, { limit: 5 });
    assert.ok(hits.length > 0, `Expected non-empty hits for "${query}"`);
    assert.ok(hits[0].score > 0, `Expected positive BM25 score for "${query}"`);
    assert.ok(
      hits.some((h) => expectedRe.test(h.entry.id)),
      `Expected top 5 for "${query}" to match ${expectedRe}, got: ${hits.map((h) => h.entry.id).join(', ')}`,
    );
  }

  // Exact ID lookup ranks #1
  const exactIdHits = searchBuiltinIcons('builtin:ri-shield-check-line', { limit: 3 });
  assert.equal(exactIdHits[0]?.entry.id, 'builtin:ri-shield-check-line');
});

test('category browsing, listBuiltinIconSummaries, and defensive invalid ID handling work cleanly', () => {
  // Empty query browse by category
  const dataBrowse = searchBuiltinIcons('', { category: 'data', limit: 10 });
  assert.equal(dataBrowse.length, 10);
  assert.ok(dataBrowse.every((h) => h.entry.category === 'data' && h.score === 0));

  // Category-constrained search
  const techCloud = searchBuiltinIcons('cloud', { category: 'tech', limit: 10 });
  assert.ok(techCloud.length > 0);
  assert.ok(techCloud.every((h) => h.entry.category === 'tech'));

  // Unknown category returns empty cleanly
  assert.deepEqual(searchBuiltinIcons('安全', { category: 'does-not-exist' }), []);
  assert.deepEqual(listBuiltinIconSummaries({ category: 'does-not-exist' }), []);
  assert.deepEqual(searchBuiltinIcons('安全', { limit: 0 }), []);

  // listBuiltinIconSummaries returns full gallery by default and cloned tags
  const allSummaries = listBuiltinIconSummaries();
  assert.equal(allSummaries.length, getAllBuiltinIcons().length);
  const firstSummary = allSummaries[0];
  assert.ok(firstSummary.id && firstSummary.name && firstSummary.nameEn && firstSummary.viewBox && firstSummary.d);
  firstSummary.tags.push('mutated-tag-should-not-leak');
  assert.ok(!getAllBuiltinIcons()[0].tags.includes('mutated-tag-should-not-leak'));

  const queriedSummaries = listBuiltinIconSummaries({ query: 'database', limit: 5 });
  assert.equal(queriedSummaries[0]?.id, 'builtin:ri-database-2-line');

  // Unknown / forged / malformed IDs return null without crashing
  const invalidIds = [
    'builtin:ri-nonexistent',
    'builtin:ri-not-a-real-icon-999',
    'builtin:RI-SHIELD-CHECK-LINE',
    'builtin:ri-../etc/passwd',
    'ast_0123456789ab',
    'ri-shield-check-line',
    '',
    '   ',
  ];
  for (const badId of invalidIds) {
    assert.equal(getBuiltinIconById(badId), null, `Expected null for ${JSON.stringify(badId)}`);
  }

  assert.equal(isBuiltinIconId('builtin:ri-shield-check-line'), true);
  assert.equal(isBuiltinIconId('builtin:ri-24-hours-line'), true);
  assert.equal(isBuiltinIconId('builtin:ri-UPPER-line'), false);
  assert.equal(isBuiltinIconId('builtin:ri-bad_underscore'), false);
  assert.equal(isBuiltinIconId('builtin:ri-'), false);
  assert.equal(isBuiltinIconId('ast_1234567890ab'), false);
});
