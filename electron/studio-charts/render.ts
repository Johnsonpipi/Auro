import { translateFor, type UiLocale } from '../i18n';
import { digest, editKey, resolvePageData, snapshot, themeKey } from './snapshot';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import {
  assembleDeckHtml, buildStandardPageShell, buildStudioSectionCoverHtml, isBuiltinStyleId, isDarkHexColor, isValidStyleId,
  normalizeThemeTokenKey, resolveDeckThemeTokens, sanitizeSectionHtml, type StudioThemeTokenKey,
} from '../ppt-styles';
import { columnPlot, renderPlot, type Size } from './echarts';
import { blockNames, type ResolvedBlock } from './business';
import { ChartError, type ChartPage } from './model';
import { chartQuantity } from './units';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Locate the real comment. A marker inside an attribute, script or template is not a body slot.
function bodySlot(html: string) {
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
  const elements = fragment.childNodes.filter(n => 'tagName' in n);
  const locations: { startOffset: number; endOffset: number }[] = [];
  function walk(node: DefaultTreeAdapterTypes.Node) {
    if ('tagName' in node && ['svg', 'template', 'style', 'script'].includes(node.tagName)) return;
    if ('attrs' in node && node.attrs.some(a => a.name.startsWith('data-chart-'))) {
      throw new ChartError('SHELL', 'reserved attribute');
    }
    if ('data' in node && node.data.trim() === 'CONTENT_AREA' && node.sourceCodeLocation) {
      locations.push(node.sourceCodeLocation);
    }
    if ('childNodes' in node) node.childNodes.forEach(walk);
  }
  if (elements.length !== 1 || elements[0].tagName !== 'section') throw new ChartError('SHELL', 'section');
  walk(elements[0]);
  if (locations.length !== 1) throw new ChartError('SHELL', 'CONTENT_AREA');
  return locations[0];
}

const heading = 'font-family:var(--font-heading);font-weight:700;line-height:1.25;';
const card = 'background:var(--surface);border-radius:var(--radius-card);padding:32px;justify-content:center;';
const title = (s: string) => `<div data-chart-text style="${heading}font-size:32px;">${esc(s)}</div>`;
const number = (value: string, size: number, attrs = '') =>
  `<div data-chart-text ${attrs} style="${heading}color:var(--accent);font-size:${size}px;">${esc(value)}</div>`;

function table(b: Extract<ResolvedBlock, { kind: 'table' }>, locale: UiLocale) {
  const cell = 'flex:1 1 0;min-width:0;padding:10px 16px;overflow-wrap:anywhere;';
  const row = 'display:flex;align-items:center;flex:1;min-height:0;border-bottom:1px solid var(--line);';
  const headers = [b.category, ...b.fields.map(f => f.label + (f.unit ? translateFor(locale, '（{0}）', f.unit) : ''))];
  return title(b.title) + `<div style="display:flex;font-weight:700;color:var(--muted);">` +
    headers.map(h => `<div style="${cell}">${esc(h)}</div>`).join('') + '</div>' +
    b.rows.map(r => `<div style="${row}${r.highlighted ? 'background:var(--surface);font-weight:700;color:var(--accent);' : ''}">` +
      `<div style="${cell}">${esc(r.label)}</div>` + r.cells.map(c =>
        `<div data-chart-part="${c.part}" data-label="${esc(c.label)}" style="${cell}">${esc(c.display)}</div>`).join('') + '</div>').join('');
}

export function preparePage(page: ChartPage) {
  if (!isValidStyleId(page.styleId)) throw new ChartError('SHELL', 'styleId');
  const data = resolvePageData(page.spec);
  const theme = resolveDeckThemeTokens(page.styleId, page.themeOverrides);
  const series = isDarkHexColor(theme['--bg'])
    ? ['#FFBA74', '#61DDAA', '#BEA4FF', '#F994B4', '#62C9FA', '#FFDE70', '#A7D88A']
    : ['#AE571D', '#11765C', '#72459F', '#BC3969', '#176A94', '#946615', '#4E7639'];
  const colors = [...new Set([theme['--accent'], ...series])];
  const locale = page.spec.locale ?? 'zh-CN';
  // Keep the original series colors. On the light cards in these two
  // built-ins the same swatches are too pale for labels and KPI values.
  const textTokens: Partial<Record<StudioThemeTokenKey, string>> = {};
  if (locale === 'en' && isBuiltinStyleId(page.styleId)) {
    const overrides = new Set(Object.keys(page.themeOverrides ?? {}).map(normalizeThemeTokenKey));
    if (page.styleId === 'ink-grid' && !overrides.has('--muted')) textTokens['--muted'] = '#5F646A';
    if (page.styleId === 'vitality-green' && !overrides.has('--accent')) textTokens['--accent'] = '#47730E';
    for (const key of ['--font-body', '--font-heading'] as const) {
      if (!overrides.has(key)) textTokens[key] = `'Helvetica Neue',Arial,${theme[key]}`;
    }
  }
  const textStyle = Object.entries(textTokens).map(([key, value]) => `${key}:${esc(value)};`).join('');
  Object.assign(theme, textTokens);
  const palette = { colors, font: theme['--font-body'], ink: theme['--ink'], line: theme['--line'],
    background: theme['--bg'], muted: theme['--muted'] };
  const revision = page.revision ?? 1;
  const key = editKey(revision, digest(page.spec), themeKey(page));
  const shell = page.shellHtml ?? buildStandardPageShell(page.styleId, page.slideIndex, page.totalSlides, { ...page, language: locale });
  const slot = bodySlot(shell);
  const layout = page.spec.layout;
  const columns = { 'split-4-8': '1fr 2fr', 'split-8-4': '2fr 1fr', 'split-6-6': '1fr 1fr',
    full: '1fr', 'kpi-row': 'repeat(3,1fr)', 'matrix-2x2': '1fr 1fr',
    'kpi-top': `repeat(${page.spec.blocks.length - 1},1fr)` }[layout];
  const rows = layout === 'kpi-top' ? '200px minmax(0,1fr)' : layout === 'matrix-2x2' ? '1fr 1fr' : 'minmax(0,1fr)';
  const grid = `${textStyle}display:grid;grid-template-columns:${columns};grid-template-rows:${rows};gap:24px;flex:1 1 0%;width:100%;min-width:0;min-height:0;font:24px/1.35 var(--font-body);color:var(--ink);`;
  function block(id: string, kind: keyof typeof blockNames, name: string, contents: string) {
    const extra = (kind === 'insight' || kind === 'kpi' ? card : '') +
      (layout === 'kpi-top' && kind !== 'kpi' ? 'grid-column:1/-1;' : '');
    return `<div data-chart-id="${id}" data-chart-kind="${kind}" data-label="${esc(name)}" style="position:relative;display:flex;flex-direction:column;gap:12px;min-width:0;min-height:0;box-sizing:border-box;${extra}">${contents}</div>`;
  }
  type Sizes = Record<string, Size>;
  function plot(b: Parameters<typeof renderPlot>[0], sizes?: Sizes) {
    // A data edit can change only a label inside SVG, which plain-text extraction omits.
    const values = digest(b.rows.map(r => [r.label, ...r.cells.map(c => [c.label, c.value, c.display])]));
    const svg = sizes ? renderPlot(b, palette, sizes[b.id]) : '';
    const name = b.title + (b.kind === 'ranking' && b.top ? ' · Top ' + b.top : '');
    const label = name + ' · ' + translateFor(locale, blockNames[b.kind]);
    const caption = b.donut
      ? translateFor(locale, '合计') + ' ' + chartQuantity(b.donut.total, b.unit, locale)
      : translateFor(locale, '单位 ·') + ' ' + b.unit;
    const head = `<div style="display:flex;justify-content:space-between;align-items:center;">${title(name)}` +
      (b.growth ? `<div style="color:var(--accent);font-weight:700;">${esc(b.growth.label)}</div>` : '') +
      `<div style="color:var(--muted);">${esc(caption)}</div></div>`;
    return block(b.id, b.kind, label, head + `<div data-plot="${b.id}" data-chart-values="${values}" style="position:relative;flex:1;min-height:0;">${svg}</div>`);
  }
  function content(sizes?: Sizes) {
    if ('blocks' in data) return data.blocks.map(b => {
      if (b.kind === 'table') return block(b.id, b.kind, b.title, table(b, locale));
      if (b.kind !== 'kpi') return plot(b, sizes);
      const attrs = `data-chart-part="${b.current.part}" data-label="${esc(b.current.label)}"`;
      return block(b.id, b.kind, b.title, title(b.title) +
        number(chartQuantity(b.current.display, b.unit, locale, true), layout === 'kpi-top' ? 44 : 60, attrs) +
        `<div style="color:var(--muted);">${esc(b.detail)}</div>`);
    }).join('');
    const summary = title(data.headline) + `<div style="color:var(--muted);">${esc(data.period)} · ${esc(data.metricLabel)}</div>` +
      number(data.metricValue, 80) + data.endpoints.map(p =>
        `<div style="display:flex;justify-content:space-between;border-top:1px solid var(--line);padding-top:18px;"><div>${esc(p.label)}</div><div>${esc(p.display)}</div></div>`).join('');
    return block(data.insightId, 'insight', translateFor(locale, '结论卡'), summary) + plot(columnPlot(data), sizes);
  }
  const section = (sizes?: Sizes) => sanitizeSectionHtml(shell.slice(0, slot.startOffset) +
    `<div data-chart-revision="${revision}" data-chart-key="${key}" data-chart-root="${layout}" style="${grid}">${content(sizes)}</div>` +
    shell.slice(slot.endOffset));
  return {
    get document() {
      const empty = section();
      // Grid measurement needs only the template's inline CSS. Keep it independent of the network.
      return buildStudioSectionCoverHtml(assembleDeckHtml(page.styleId, page, [empty]), empty)
        .replace(/<link\b[^>]*>/gi, '');
    },
    render(sizes: Record<string, Size>) {
      const sectionHtml = section(sizes);
      return { sectionHtml, composition: snapshot(page, sectionHtml) };
    },
  };
}
