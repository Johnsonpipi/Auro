import { parse, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import { sampleText } from './locales/samples-en';
import { layouts, styles } from './locales/studio-en';
import type { BuiltinPptStyleId } from './types';

const sampleAttributes = new Set(['placeholder', 'alt', 'title', 'aria-label', 'data-label', 'data-prompt']);

// Some original bilingual headings already have an English eyebrow. Avoid
// repeating it in the heading. Page references describe the bundled layouts.
type Copy = Readonly<Record<string, string>>;
const localCopy: Partial<Record<BuiltinPptStyleId, Record<string, Copy>>> = {
  'ink-grid': {
    toc: {
      'CONTENTS': 'SIX PARTS',
      '03': '01', '04': '03', '06': '10', '09': '06', '10': '12',
      '11': '04', '12': '09', '13': '11', '14': '13',
    },
    closing: { 'THANK YOU': 'CONTACT' },
  },
  'vitality-green': { toc: { '目录': 'Guide' } },
  'cobalt-risograph': { toc: { 'P.09 — 11': 'P.09 — 10', 'P.12 — 14': 'P.11 — 12', '14': '12' } },
};

function sampleCopy(value: string, overrides?: Copy): string {
  const key = value.trim();
  if (overrides && Object.hasOwn(overrides, key)) return value.replace(key, () => overrides[key]);
  return Object.hasOwn(sampleText, key) ? value.replace(key, () => sampleText[key]) : value;
}

// Keep the captions and section numbers readable in scaled-down previews.
const captionInk: Readonly<Record<string, string>> = {
  '#8D91AD': '#686D88', '#999999': '#737373', '#A3A3A3': '#767676',
  '#D4D4D2': '#868684', '#A8A69E': '#6F6D65', '#9DA0A5': '#787C81',
  '#B084E6': '#8651C3', '#BDC852': '#68731A', '#F5945C': '#BB5720',
};

// CJK fonts can give Latin punctuation full-width spacing or project outside
// the tight line boxes used by display headings. Keep them as fallbacks.
function latinType(css: string): string {
  if (/font-family:'(?:Songti SC|Noto Serif SC)'/.test(css)) {
    css = css.replace('line-height:1;', 'line-height:1.18;');
  }
  return css
    .replace(/(font-family:\s*)(?='(?:Songti SC|Noto Serif SC)')/gi, '$1Georgia,')
    .replace(/(font-family:\s*)(?='(?:Inter|PingFang SC|Noto Sans SC)')/gi, "$1'Helvetica Neue',Arial,")
    .replace('background:#38B2AC;color:#FBFBF8', 'background:#20808D;color:#FBFBF8')
    .replace(/(^|;)color:(#[0-9A-F]{6})(?=;|$)/g, (raw, start, value) =>
      captionInk[value] ? start + 'color:' + captionInk[value] : raw);
}

// Only for the bundled shell, layouts.html or an original section. Run
// before inserting the author's content, never on edited or imported HTML.
export function englishTemplateHtml(id: BuiltinPptStyleId, html: string): string {
  const root = /^\s*<section\b/i.test(html) ? parseFragment(html) : parse(html);
  function visit(parent: DefaultTreeAdapterTypes.ParentNode, overrides?: Copy): void {
    for (const node of parent.childNodes) {
      if ('value' in node) {
        node.value = sampleCopy(node.value, overrides);
        continue;
      }
      if (!('tagName' in node) || node.tagName === 'script' || node.tagName === 'style') continue;
      if (node.tagName === 'html') {
        const lang = node.attrs.find(attr => attr.name === 'lang');
        if (lang) lang.value = 'en';
      } else if (node.tagName === 'deck-stage') {
        const langAttr = node.attrs.find(attr => attr.name === 'data-auro-language');
        if (langAttr) langAttr.value = 'en';
        else node.attrs.push({ name: 'data-auro-language', value: 'en' });
      } else if (node.tagName === 'title' && 'tagName' in parent && parent.tagName === 'head') {
        const text = node.childNodes[0];
        if (text && 'value' in text) text.value = styles[id].name + ' · Layouts';
      }
      const layout = node.tagName === 'section' ? node.attrs.find(a => a.name === 'data-layout')?.value : undefined;
      for (const attr of node.attrs) {
        if (attr.name === 'style') {
          attr.value = latinType(attr.value);
        } else if (attr.name === 'data-label' && layout) {
          const name = layouts[id][layout]?.[0];
          if (name) attr.value = (attr.value.match(/^L\d+\s+/)?.[0] ?? '') + name;
        } else if (sampleAttributes.has(attr.name)) {
          attr.value = sampleCopy(attr.value);
        }
      }
      visit(node, layout ? localCopy[id]?.[layout] : overrides);
    }
  }
  visit(root);
  return serialize(root);
}

// A sample token blocks *every* deck that contains it, even in a longer
// sentence. Carry over example names and addresses, never generic English
// terms such as “Brand” or “Strategy team”. Full sample sentences are
// checked separately by checkSampleResidue.
const sampleNames = new Set([
  '智联云数平台解决方案', '智研研究院', '星澜咨询', '前沿科技研究院', '星云数智', '李明远',
]);

export function englishTemplateTokens(tokens: string[], kind: 'sample' | 'keep'): string[] {
  const result = new Set<string>();
  for (const token of tokens) {
    if (kind === 'sample' && /\p{Script=Han}/u.test(token) && !sampleNames.has(token)) continue;
    const text = sampleCopy(token);
    if (!/\p{Script=Han}/u.test(text)) result.add(text);
  }
  return [...result];
}
