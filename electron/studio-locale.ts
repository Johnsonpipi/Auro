import { uiLocale, type UiLocale } from './i18n';
import { loadSyncStudioEnglish, type StudioEnglishBundle } from './locales/studio-en-sync';
import type {
  BuiltinPlaybookId,
  BuiltinPptStyleId,
  DeckPlaybookCatalogItem,
  StyleCatalog,
  StyleDetail,
  TemplateSlideLayoutMeta,
} from './types';

let studioEnglish: StudioEnglishBundle | null = loadSyncStudioEnglish();

export function registerStudioEnglish(bundle: StudioEnglishBundle): void {
  studioEnglish = bundle;
}

export function hasStudioEnglish(): boolean {
  return studioEnglish !== null;
}

// Display copies only. Never mutate a cached catalog, a project or an imported
// template. Only the preview URLs change. The style ID stays the same.
export function displayStyleName(style: Pick<StyleCatalog, 'source' | 'id' | 'name'>): string {
  const en = studioEnglish;
  return uiLocale() === 'en' && en && style.source === 'builtin' && Object.hasOwn(en.styles, style.id)
    ? en.styles[style.id as BuiltinPptStyleId].name : style.name;
}

export function displayPlaybookName(item: Pick<DeckPlaybookCatalogItem, 'source' | 'id' | 'name'>): string {
  const en = studioEnglish;
  return uiLocale() === 'en' && en && item.source === 'builtin' && Object.hasOwn(en.playbooks, item.id)
    ? en.playbooks[item.id as BuiltinPlaybookId].name : item.name;
}

export function displayStyle<T extends StyleCatalog>(style: T, locale: UiLocale): T {
  const en = studioEnglish;
  if (locale !== 'en' || !en || style.source !== 'builtin' || !Object.hasOwn(en.styles, style.id)) return style;
  const id = style.id as BuiltinPptStyleId;
  const { name, vibe, suitableFor, dnaSummary } = en.styles[id];
  const base = `studio://styles/${id}/`;
  return {
    ...style, name, vibe, suitableFor, dnaSummary,
    coverUrl: base + 'cover.html?lang=en',
    layoutsUrl: base + 'layouts.html?lang=en',
    previewUrl: base + 'preview-en.jpg',
    layouts: style.layouts.map((layout) => {
      const copy = en.layouts[id][layout.id];
      if (!copy) return layout;
      const [name, usage, capacity] = copy;
      const images = layout.hasUserImageSlot ? '1 screenshot' : layout.hasImageSlot ? '1 image' : 'None';
      return { ...layout, name, usage, capacity, images };
    }),
  };
}

export function englishLayoutsMarkdown(name: string, entries: TemplateSlideLayoutMeta[]): string {
  const cell = (s: string) => (s || '—').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
  return [
    '# ' + name + ' · Layouts', '',
    '| ID | Name | Use | Capacity | Images |',
    '|---|---|---|---|---|',
    ...entries.map(l => '| ' + [l.id, l.name, l.usage, l.capacity, l.images || 'None'].map(cell).join(' | ') + ' |'),
    '', '## Steps and arrows',
    '- Use one arrow between each pair of steps. Remove any arrows at the ends.',
    '- When adding or removing cards, update `grid-template-columns` to match.',
    '',
  ].join('\n');
}

export function displayStyleDetail<T extends StyleDetail | null>(detail: T, locale: UiLocale): T {
  const en = studioEnglish;
  if (!detail || !en) return detail;
  const localized = displayStyle(detail, locale);
  if (localized === detail) return detail;
  const guide = en.styles[detail.id as BuiltinPptStyleId];
  return {
    ...localized,
    layoutsMd: englishLayoutsMarkdown(localized.name, localized.layouts),
    styleMd: detail.styleMdEn || [
      '## ' + guide.name, guide.suitableFor,
      '### Typography', guide.typography,
      '### Layout', guide.layout,
      '### Imagery', guide.imagery,
    ].join('\n\n'),
  };
}

export function displayPlaybook(item: DeckPlaybookCatalogItem, locale: UiLocale): DeckPlaybookCatalogItem {
  const en = studioEnglish;
  if (locale !== 'en' || !en || item.source !== 'builtin' || !Object.hasOwn(en.playbooks, item.id)) return item;
  const copy = en.playbooks[item.id as BuiltinPlaybookId];
  return { ...item, ...copy, defaultProjectTitleFallback: copy.name };
}

// The selection protocol uses stable Chinese role IDs for quick edits.
// Translate only the role, leaving any selected text after the separator intact.
const roles = new Map<string, string>([
  ['页面元素', 'Element'], ['展示子项', 'Item'], ['展示原语组件', 'Component'],
  ['柱形', 'Bar'], ['数据标签', 'Data label'], ['结论卡', 'Insight'], ['柱状图', 'Bar chart'],
  ['配图槽位', 'Image slot'], ['自定义图标', 'Custom icon'], ['图标', 'Icon'], ['资源库图片', 'Library image'],
  ['数据表格', 'Table'], ['矢量图示', 'Vector'], ['表格行', 'Row'], ['单元格', 'Cell'],
  ['多栏区域', 'Columns'], ['图示容器', 'Graphic frame'], ['配图容器', 'Image frame'],
  ['结论条', 'Takeaway'], ['卡片区块', 'Card'], ['内容区块', 'Block'], ['页面标题', 'Slide title'],
  ['模块小标题', 'Heading'], ['文本块', 'Text'], ['配图', 'Image'], ['视频', 'Video'],
  ['调大字号', 'Larger text'], ['调小字号', 'Smaller text'], ['删除画布元素', 'Delete element'],
]);

export function displayElementRole(role: string): string {
  if (uiLocale() !== 'en') return role;
  const [key, ...rest] = role.split(' · ');
  const name = roles.get(key);
  if (name) return rest.length ? name + ' · ' + rest.join(' · ') : name;
  const tail = rest.at(-1);
  if (tail === '柱形' || tail === '数据标签') {
    rest[rest.length - 1] = roles.get(tail)!;
    return [key, ...rest].join(' · ');
  }
  return role;
}

export function displayLayoutIssue(why: string): string {
  if (uiLocale() !== 'en') return why;
  if (why === '文字超出幻灯片画布边界') return 'Text outside the slide';
  return why
    .replace(/^文字横向被裁切 (\d+px)$/, 'Text clipped horizontally by $1')
    .replace(/^文字纵向被裁切 (\d+px)$/, 'Text clipped vertically by $1')
    .replace(/^文字超出所在卡片\/容器约 (\d+px)$/, 'Text exceeds its frame by about $1')
    .replace(/^短标题折行掉出单字“(.+)”$/, 'Heading wraps to a single character “$1”');
}
