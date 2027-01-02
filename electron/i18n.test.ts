import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import {
  countNoun, languagePreference, matchesMessage, resolveUiLocale, setUiLocale,
  subscribeUiLocale, tr, uiLocale, type Message,
} from './i18n';
import { english } from './locales/en';
import { displaySpeechUnits, hudClock, scriptCounts, scriptSize } from './pace';
import {
  adjustSectionStepCount, assembleDeckHtml, buildStandardPageShell, checkSampleResidue, extractLayoutSection, extractSlidePlainText,
  isBuiltinStyleId, listStyleCatalogs, parseLayoutsFromHtml, readStyleDetail, readStyleLayoutEntries,
  reconcileDeckChrome, styleDir, translateCheckWhy,
} from './ppt-styles';
import { getPlaybookGuidanceLabels } from './studio-playbooks/policies';
import { formatCardsAsSpeakerNotes } from './studio-pptx-export';
import { defaultBannedWords, speakerStylePrompt } from './script-style';
import { buildAgentSystemPrompt } from './studio-agent';
import { displayElementRole, displayLayoutIssue, displayPlaybook, displayStyle, displayStyleDetail } from './studio-locale';
import { listDeckPlaybookCatalogItems } from './studio-playbooks/registry';
import { extractSourceCitations } from './wiki-compiler';
import { defaultPageMarkdown, defaultSchemaMarkdown, isPlaceholderPage, renderQaBankMarkdown } from './wiki-store';
import {
  canonicalQaBadge,
  displayQaBadge,
  EMPTY_WIKI_PAGE,
  EMPTY_WIKI_PAGE_EN,
  QA_BADGE_ENGLISH,
  QA_BADGE_KEYS,
} from './wiki-locale';
import { englishTemplateHtml } from './template-preview';
import { missingFfmpegError } from './meeting-audio';
import { linkedEditRequest } from './studio-ref-target';
import { growthAnnotation } from './studio-charts/finance';
import { preparePage } from './studio-charts/render';

afterEach(() => setUiLocale('zh-CN'));

test('system locale, explicit overrides and invalid saved preferences', () => {
  for (const lang of ['en', 'EN-gb', 'en_US', 'en-AU']) assert.equal(resolveUiLocale('system', lang), 'en');
  for (const lang of ['zh-TW', 'zh-CN', 'english', 'fr', undefined]) {
    assert.equal(resolveUiLocale('system', lang), 'zh-CN');
  }
  assert.equal(resolveUiLocale('zh-CN', 'en-US'), 'zh-CN');
  assert.equal(resolveUiLocale('en', 'zh-CN'), 'en');
  for (const value of ['en-US', 'toString', null, {}, 12]) assert.equal(languagePreference(value), 'system');
  for (const value of ['zh-CN', 'system', 'en']) assert.equal(languagePreference(value), value);
});

test('a live language change notifies subscribers once and preserves old default labels', () => {
  const changes: string[] = [];
  const off = subscribeUiLocale(() => changes.push(tr('设置')));
  setUiLocale('en');
  setUiLocale('en');
  assert.ok(matchesMessage('新对话', '新对话'));
  off();
  setUiLocale('zh-CN');
  assert.equal(uiLocale(), 'zh-CN');
  assert.ok(matchesMessage('New chat', '新对话'));
  assert.deepEqual(changes, ['Settings']);
});

test('catalog preserves all argument slots and contains no untranslated UI strings', () => {
  const slots = (s: string) => [...s.matchAll(/\{(\d+)\}/g)].map(m => m[1]).sort();
  for (const [key, copy] of Object.entries(english)) {
    assert.ok(copy.trim(), key);
    assert.doesNotMatch(copy, /[\p{Script=Han}，。；！（）：、？【】「」]/u, key);
    assert.deepEqual(slots(copy), slots(key), key);
    for (const m of copy.matchAll(/\{(\d+):e?s\}/g)) assert.ok(slots(key).includes(m[1]), key);
    const args = slots(key).map((_, i) => 'arg-' + i);
    for (const lang of ['en', 'zh-CN'] as const) {
      setUiLocale(lang);
      const rendered = tr(key as Message, ...args);
      assert.doesNotMatch(rendered, /\{\d+(?::\w+)?\}/, key);
    }
  }
});

test('interpolation is single-pass and never translates the user’s title or replacement syntax', () => {
  const name = '设置 {1} $& $1';
  assert.equal(tr('「{0}」', name), '「' + name + '」');
  setUiLocale('en');
  assert.equal(tr('「{0}」', name), '“' + name + '”');
  assert.equal(tr('{0} 页', 0), '0 slides');
  assert.equal(tr('{0} 页', 1), '1 slide');
  assert.equal(tr('{0} 页', 2), '2 slides');
  assert.equal(tr('其他分类中有 {0} 项匹配结果', 1), '1 match in other categories');
  assert.equal(tr('其他分类中有 {0} 项匹配结果', 2), '2 matches in other categories');
  assert.equal(tr('· {0} 页口播稿和时长对不上', 0), '· 0 timing mismatches');
  assert.equal(countNoun('版式', 1), 'layout');
  assert.equal(countNoun('版式', 2), 'layouts');
  assert.equal(countNoun('字', -1), 'word');
  assert.equal(tr('正在将第 {0} 页切换为版式「{1}」…', 3, name), 'Applying “' + name + '” to slide 3…');
});

test('built-in template and playbook translations never modify original or custom content', () => {
  const catalogs = listStyleCatalogs().filter(item => item.source === 'builtin');
  assert.ok(catalogs.length >= 8);
  for (const style of catalogs) {
    const snapshot = structuredClone(style);
    const localized = displayStyle(style, 'en');
    assert.equal(localized.id, style.id);
    assert.equal(localized.layoutsUrl, style.layoutsUrl + '?lang=en');
    assert.equal(localized.coverUrl, style.coverUrl + '?lang=en');
    assert.equal(localized.previewUrl, style.previewUrl.replace('preview.jpg', 'preview-en.jpg'));
    assert.deepEqual(displayStyle(localized, 'en'), localized);
    assert.deepEqual(localized.layouts.map(l => l.id), style.layouts.map(l => l.id));
    assert.doesNotMatch([localized.name, localized.vibe, localized.suitableFor, localized.dnaSummary].join(' '), /\p{Script=Han}/u);
    for (const entry of localized.layouts) {
      assert.doesNotMatch([entry.name, entry.usage, entry.capacity, entry.images].join(' '), /\p{Script=Han}/u, style.id + '/' + entry.id);
    }
    const detail = readStyleDetail(style.id);
    assert.ok(detail);
    const translated = displayStyleDetail(detail, 'en');
    assert.equal(translated.styleMd, detail.styleMdEn);
    assert.ok(translated.styleMd.startsWith('# ' + localized.name + '\n'));
    assert.match(translated.styleMd, /^## Final checks$/m);
    assert.doesNotMatch(translated.styleMd + translated.layoutsMd, /\p{Script=Han}/u);
    assert.ok(statSync(join(styleDir(style.id), 'preview-en.jpg')).size > 0);
    const custom = { ...style, source: 'custom' as const, name: '我的模板' };
    assert.equal(displayStyle(custom, 'en'), custom);
    assert.equal(displayStyle(style, 'zh-CN'), style);
    assert.deepEqual(style, snapshot);
  }
  const catalog = listDeckPlaybookCatalogItems().filter(item => item.source === 'builtin');
  assert.ok(catalog.length >= 8);
  for (const item of catalog) {
    const en = displayPlaybook(item, 'en');
    assert.doesNotMatch([en.name, en.summary, en.playbookMd, en.defaultChapterFallback].join(' '), /\p{Script=Han}/u);
    assert.equal(en.id, item.id);
    assert.equal(displayPlaybook(item, 'zh-CN'), item);
    const custom = { ...item, source: 'custom' as const, name: '自定义' };
    assert.equal(displayPlaybook(custom, 'en'), custom);
  }
});

test('English gallery, covers and new copies share the same examples and media', () => {
  const sources = (html: string) => [...html.matchAll(/\b(?:src|href)="[^"]+"/g)].map(m => m[0].replaceAll('&amp;', '&'));
  for (const style of listStyleCatalogs().filter(item => item.source === 'builtin')) {
    const id = style.id;
    assert.ok(isBuiltinStyleId(id));
    const raw = readFileSync(join(styleDir(id), 'layouts.html'), 'utf8');
    const translated = englishTemplateHtml(id, raw);
    assert.match(translated, /<html lang="en">/);
    assert.match(translated, /<deck-stage\b[^>]+data-auro-language="en"/);
    assert.deepEqual(sources(translated), sources(raw), id);
    const visible = translated.replace(/<!--[\s\S]*?-->/g, '');
    assert.equal(visible.match(/.{0,20}\p{Script=Han}.{0,30}/u)?.[0], undefined, id);
    const originals = readStyleLayoutEntries(id);
    const copy = displayStyle(style, 'en');
    const { entries } = parseLayoutsFromHtml(translated);
    assert.equal(entries.length, originals.length);
    for (const [i, entry] of entries.entries()) {
      const { sectionHtml } = entry;
      const label = 'data-label="L' + String(i + 1).padStart(2, '0') + ' ' + copy.layouts[i].name + '"';
      assert.ok(sectionHtml.includes(label), id + ' ' + label);
      assert.equal(entry.meta.id, originals[i].meta.id);
      assert.equal(sectionHtml, englishTemplateHtml(id, originals[i].sectionHtml), id + '/' + entry.meta.id);
    }
    assert.deepEqual(readStyleLayoutEntries(id), originals);
  }
});

test('canvas controls localize protocol labels without changing selected content', () => {
  setUiLocale('en');
  assert.equal(displayElementRole('页面标题 · 设置'), 'Slide title · 设置');
  assert.equal(displayElementRole('自定义标题'), '自定义标题');
  assert.equal(displayLayoutIssue('文字横向被裁切 14px'), 'Text clipped horizontally by 14px');
});

test('standard frames and inserted layouts follow the slide language without translating user text', () => {
  const visible = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');
  for (const style of listStyleCatalogs().filter(item => item.source === 'builtin')) {
    const id = style.id;
    setUiLocale('zh-CN');
    const content = { title: 'Our results', chapter: 'Research', conclusion: 'A clear improvement' };
    const shell = visible(buildStandardPageShell(id, 1, 4, content));
    assert.doesNotMatch(shell, /\p{Script=Han}/u, id);
    assert.doesNotMatch(shell, /#8D91AD/, id);
    const title = 'Our results · 核心结论';
    assert.ok(buildStandardPageShell(id, 1, 4, { ...content, language: 'en', title }).includes(title));
    const cover = visible(extractLayoutSection(id, 'cover', { label: '01 Overview' }));
    assert.doesNotMatch(cover, /\p{Script=Han}/u, id);
    setUiLocale('en');
    assert.match(visible(extractLayoutSection(id, 'cover', { label: '01 封面' })), /\p{Script=Han}/u);
    assert.equal(visible(buildStandardPageShell(id, 1, 4, content)), shell);
  }
  const residue = checkSampleResidue([{ slide: 1, label: 'Cover', texts: [
    'Brand strategy', 'Customer support', 'How CloudLink grew from a pilot to a platform for everyday operations.',
  ] }], 'Annual report', '');
  assert.equal(residue.fatal.length, 1);
  assert.match(residue.fatal[0].text, /CloudLink/);
});

test('deck language comes from the content and special characters in a title stay literal', () => {
  const render = (title: string) => assembleDeckHtml('cobalt-white', { title }, ['<section></section>']);
  assert.match(render('Quarterly report'), /<html lang="en"/);
  setUiLocale('en');
  assert.match(render('季度经营汇报'), /<html lang="zh-CN"/);
  assert.match(render('Q4 $& results'), /<title>Q4 \$&amp; results<\/title>/);
});

test('chapter labels follow deck content and keep brand and title replacement syntax intact', () => {
  const chapter = '<section data-layout="chapter"><span data-studio-role="chapter-label">第一章</span>' +
    '<div data-studio-role="brand-name">品牌名称</div></section>';
  const opts = { brandName: 'Auro $1', slideTitles: ['Overview', 'Revenue'] };
  const slides = reconcileDeckChrome([chapter, chapter], 'cobalt-white', opts);
  assert.match(slides[0], />Chapter 1</);
  assert.match(slides[1], />Chapter 2</);
  assert.match(slides[1], />Auro \$1</);
  const shell = buildStandardPageShell('cobalt-white', 0, 1, { title: 'Q4 $& {{BRAND}}' });
  assert.match(shell, /Q4 \$&amp; \{\{BRAND\}\}/);
  setUiLocale('en');
  assert.deepEqual(reconcileDeckChrome(slides, 'cobalt-white', opts), slides);
  const chinese = reconcileDeckChrome(slides, 'cobalt-white', { slideTitles: ['简介', '营收'] });
  assert.match(chinese[1], />第二章</);
  assert.equal(extractSlidePlainText('<section></section>').title, 'Untitled slide');
  assert.equal(adjustSectionStepCount('<section></section>', 1).message, 'No steps or cards to adjust in this layout.');
});

test('English word counts and pace do not change stored script timing', () => {
  const source = 'This **short** script / takes five seconds.';
  const counts = scriptCounts(source);
  assert.equal(scriptSize(counts).label, '12 字');
  setUiLocale('en');
  assert.deepEqual(scriptCounts(source), counts);
  assert.equal(scriptSize(counts).label, '6 words');
  assert.equal(scriptSize(scriptCounts('Yes!')).label, '1 word');
  assert.equal(scriptSize(scriptCounts('Don’t forget the café’s 1,200 well-known recipes.')).label, '7 words');
  assert.equal(scriptSize(scriptCounts('大家好，**Auro**！')).label, '7 chars');
  assert.equal(displaySpeechUnits(240), 120);
  assert.equal(hudClock(123), '3 min left');
  assert.equal(hudClock(-8), '0:08 over');
});

test('playbook guidance, layout feedback and speaker notes follow live language changes', () => {
  const cached = getPlaybookGuidanceLabels('product-showcase');
  assert.equal(cached.headlineLabel, '亮点体感');
  setUiLocale('en');
  assert.equal(cached.headlineLabel, 'User benefit');
  for (const item of listDeckPlaybookCatalogItems().filter(item => item.source === 'builtin')) {
    for (const mode of ['training', 'live-talk', 'handout']) {
      const labels = getPlaybookGuidanceLabels(item.id, mode);
      assert.doesNotMatch(Object.values(labels).join(' '), /\p{Script=Han}/u);
    }
  }
  assert.equal(translateCheckWhy('overlapping text blocks'), 'Text blocks overlap.');
  const notes = formatCardsAsSpeakerNotes({
    verbatim: { script: 'First / open **Auro**. / Keep CI/CD, LMS / CMS and https://example.org/a/b.' },
    guidance: { headline: '客户', keyFacts: ['Fact A', 'Fact B'], flow: ['One'], transition: '' },
  });
  assert.match(notes, /First, open Auro\. Keep CI\/CD, LMS \/ CMS and https:\/\/example.org\/a\/b\./);
  assert.match(notes, /Main point · 客户/);
  assert.match(notes, /Key facts · Fact A · Fact B/);
  assert.doesNotMatch(notes, /[【】｜]/);
  setUiLocale('zh-CN');
  assert.equal(cached.headlineLabel, '亮点体感');
  assert.equal(translateCheckWhy('overlapping text blocks'), '文字块发生重叠遮挡');
});

test('language guidance applies to new content and preserves explicit style instructions', () => {
  const original = buildAgentSystemPrompt();
  setUiLocale('en');
  assert.match(buildAgentSystemPrompt(), /concise, idiomatic English/);
  assert.doesNotMatch(speakerStylePrompt('natural', ''), /\p{Script=Han}/u);
  assert.ok(defaultBannedWords().includes('leverage'));
  const custom = speakerStylePrompt('natural', '保留原文', { bannedWords: ['严禁照抄'] });
  assert.match(custom, /保留原文/);
  assert.match(custom, /严禁照抄/);
  setUiLocale('zh-CN');
  assert.equal(buildAgentSystemPrompt(), original);
});

test('wiki placeholders and citations remain usable after switching in both directions', () => {
  const old = defaultPageMarkdown('facts-and-metrics');
  setUiLocale('en');
  const current = defaultPageMarkdown('facts-and-metrics');
  assert.doesNotMatch(current, /[一-龥]/);
  assert.ok(isPlaceholderPage(old));
  assert.ok(isPlaceholderPage(current));
  assert.equal(isPlaceholderPage('# Report\nOriginal evidence'), false);
  assert.doesNotMatch(defaultSchemaMarkdown('New project'), /[一-龥]/);
  assert.doesNotMatch(renderQaBankMarkdown('New project', []), /[一-龥]/);
  assert.equal(displayQaBadge('待补方案'), 'Follow-ups');
  assert.equal(displayQaBadge('客户指定'), '客户指定');
  setUiLocale('zh-CN');
  assert.ok(isPlaceholderPage(current));
  assert.equal(displayQaBadge('Follow-ups'), '待补方案');
  assert.deepEqual([...extractSourceCitations('[来源: 项目.md] [Source: Brief.pdf] [source: brief.pdf]')], ['项目.md', 'brief.pdf']);
});

test('review regressions: paths, lazy errors, QA badges, English titles, speaker notes, linked edits and chart formatting', async () => {
  // 1. No accidental unescaped newline in Windows path placeholders
  assert.equal(
    english['C:\\Users\\<用户>\\AppData\\Roaming\\npm\\codex.cmd'],
    'C:\\Users\\<user>\\AppData\\Roaming\\npm\\codex.cmd',
  );
  assert.doesNotMatch(english['C:\\Users\\<用户>\\AppData\\Roaming\\npm\\codex.cmd'], /\n/);

  // 2. Lazy FFmpeg error follows live UI locale
  assert.match(missingFfmpegError(), /FFmpeg 音频转码/);
  setUiLocale('en');
  assert.doesNotMatch(missingFfmpegError(), /\p{Script=Han}/u);
  assert.match(missingFfmpegError(), /FFmpeg/i);

  // 3. All built-in QA badges canonicalize & localize symmetrically, and inlined wiki-locale constants match english[] verbatim
  assert.equal(EMPTY_WIKI_PAGE_EN, english[EMPTY_WIKI_PAGE]);
  assert.equal(Object.keys(QA_BADGE_ENGLISH).length, QA_BADGE_KEYS.length);
  for (const key of QA_BADGE_KEYS) {
    assert.equal(QA_BADGE_ENGLISH[key], english[key], `wiki-locale English parity mismatch for ${key}`);
    assert.equal(canonicalQaBadge(key), key);
    assert.equal(canonicalQaBadge(english[key]), key);
    assert.equal(displayQaBadge(key), english[key]);
  }
  const wikiLocaleSrc = readFileSync(join(__dirname, '..', 'electron', 'wiki-locale.ts'), 'utf8');
  assert.doesNotMatch(wikiLocaleSrc, /from\s+['"]\.\/locales\/en['"]/, 'wiki-locale.ts must not statically import ./locales/en');
  assert.equal(canonicalQaBadge('数据安全'), '数据安全');

  // 4. checkSampleResidue catches English built-in template <title>
  const enTitleResidue = checkSampleResidue(
    [{ slide: 1, label: 'Cover', texts: ['Quarterly Review'] }],
    'Cobalt White · Tech · Layouts',
    '',
  );
  assert.equal(enTitleResidue.fatal.length, 1);

  // 5. Speaker notes follow slide content language, independent of UI locale
  const zhNotesUnderEnUi = formatCardsAsSpeakerNotes({
    verbatim: { script: '这一页重点汇报本季度营收增长情况。' },
    guidance: { headline: '营收增长 35%', keyFacts: ['华东区领先', '毛利率提升'], flow: ['先看趋势'], transition: '' },
  });
  assert.match(zhNotesUnderEnUi, /【核心定调】营收增长 35%/);
  assert.match(zhNotesUnderEnUi, /华东区领先 ｜ 毛利率提升/);
  setUiLocale('zh-CN');
  const enNotesUnderZhUi = formatCardsAsSpeakerNotes({
    verbatim: { script: 'This slide covers quarterly revenue growth across regions.' },
    guidance: { headline: 'Revenue grew 35%', keyFacts: ['EMEA led', 'Margins up'], flow: ['Review trend'], transition: '' },
  });
  assert.match(enNotesUnderZhUi, /Main point · Revenue grew 35%/);
  assert.match(enNotesUnderZhUi, /EMEA led · Margins up/);

  // 6. linkedEditRequest accepts natural English sync clauses and still rejects unsafe prompts
  assert.deepEqual(linkedEditRequest('Change 2026 revenue to 192 and update related figures'), {
    command: 'Change 2026 revenue to 192',
    sync: true,
  });
  assert.deepEqual(linkedEditRequest('Set Q3 to 160 and Q4 to 192 and sync linked metrics.'), {
    command: 'Set Q3 to 160 and Q4 to 192',
    sync: true,
  });
  assert.equal(linkedEditRequest('Do not set Q4 to 192 and update related figures').sync, false);
  assert.equal(linkedEditRequest('Set to 192 and update related figures?').sync, false);

  // 7. English currency prefix formatting on growth annotations & donut totals
  const ann = growthAnnotation(
    { from: 'r1', to: 'r2', column: 'value' },
    [
      { id: 'r1', label: 'Q1', cells: [{ amount: 0n }] },
      { id: 'r2', label: 'Q2', cells: [{ amount: 15_000_000n }] },
    ],
    [{ id: 'value', type: 'number', label: 'Net', unit: '$' }],
    'en',
  );
  assert.match(ann.label, /Net change \+\$15$/);

  const donutHtml = preparePage({
    styleId: 'cobalt-white',
    slideIndex: 0,
    totalSlides: 1,
    brandName: 'Auro',
    projectName: 'Review',
    chapter: 'Mix',
    conclusion: '',
    title: 'Revenue Mix',
    spec: {
      version: 1,
      locale: 'en',
      layout: 'full',
      datasets: [{
        id: 't1',
        columns: [
          { id: 'category', type: 'text', label: 'Channel' },
          { id: 'value', type: 'number', label: 'Revenue', unit: '$' },
        ],
        rows: [
          { id: 'r1', cells: { category: { kind: 'text', value: 'Direct' }, value: { kind: 'number', value: '300', original: '300' } } },
          { id: 'r2', cells: { category: { kind: 'text', value: 'Partner' }, value: { kind: 'number', value: '150', original: '150' } } },
        ],
      }],
      blocks: [{ id: 'chart', kind: 'donut', title: 'Mix', series: ['value'] }],
    },
  }).render({ chart: { width: 1200, height: 600 } }).sectionHtml;
  assert.match(donutHtml, /Total \$450/);

  // 8. macOS permissionStringsUpdate prunes unused .lproj dirs and is idempotent
  const { permissionStringsUpdate } = await import(join(__dirname, '..', 'scripts', 'mac-permissions.mjs'));
  const tmpRes = mkdtempSync(join(tmpdir(), 'auro-mac-perm-'));
  try {
    mkdirSync(join(tmpRes, 'fr.lproj'), { recursive: true });
    mkdirSync(join(tmpRes, 'ja.lproj'), { recursive: true });
    mkdirSync(join(tmpRes, 'zh_CN.lproj'), { recursive: true });
    const apply = permissionStringsUpdate(join(__dirname, '..'), tmpRes);
    assert.ok(apply);
    apply();
    const lprojs = readdirSync(tmpRes).filter(n => n.endsWith('.lproj')).sort();
    assert.deepEqual(lprojs, ['en.lproj', 'en_GB.lproj', 'zh_CN.lproj', 'zh_TW.lproj']);
    assert.equal(permissionStringsUpdate(join(__dirname, '..'), tmpRes), null);
  } finally {
    rmSync(tmpRes, { recursive: true, force: true });
  }
});
