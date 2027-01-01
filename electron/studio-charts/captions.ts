import { tr } from '../i18n';
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { businessFigures, type BusinessData } from './business';
import type { Composition } from './model';

type Data = Composition | BusinessData;
type Field = 'title' | 'conclusion';
const normalized = (text: string) => text.replace(/-(?=\d)/g, '−').replace(/％/g, '%');
const signed = (plus: string, value: string) => plus && !/^[+−-]/.test(value) ? '+' + value : value;

// Preserve an explicit plus sign as a formatting preference, including in saved +{cell:…} templates.
export function bindCaptions(data: Data, slide: Record<Field, string>) {
  const figures = 'blocks' in data ? businessFigures(data) : [];
  const bind = (text: string) => text.replace(/(?<![\w.])[+−-]?\d+(?:\.\d+)?/g, (literal, offset) => {
    const suffix = normalized(text.slice(offset + literal.length).trimStart());
    const number = normalized(literal).replace(/^\+/, '');
    const plus = literal.startsWith('+') ? '+' : '';
    if ('blocks' in data) {
      const matches = figures.filter(c => c.unit && suffix.startsWith(c.unit) && c.display === number);
      return matches.length === 1 ? plus + '{cell:' + matches[0].id + '}' : literal;
    }
    if (data.unit && suffix.startsWith(data.unit)) {
      const key = Object.entries(data.captionValues).find(([, value]) => value === number)?.[0];
      if (key) return plus + '{' + key + '}';
    }
    if (suffix.startsWith('%') && data.metricValue.replace(/^\+/, '') === number + '%') return plus + '{rate}';
    return literal;
  });
  return { title: bind(slide.title), conclusion: bind(slide.conclusion) };
}

function caption(template: string, data: Data) {
  if ('blocks' in data) {
    const values = new Map(businessFigures(data).map(c => [c.id, c]));
    return template.replace(/(\+?)\{cell:([\w-]+)\}/g, (token, plus, part, offset) => {
      const figure = values.get(part);
      if (!figure) throw new Error(tr('关联文案引用了不存在的图表数据项：') + part);
      const suffix = normalized(template.slice(offset + token.length).trimStart());
      if (part.endsWith('_growth') && figure.unit && !suffix.startsWith(figure.unit)) {
        throw new Error(tr('基期变化后增幅和绝对变化的单位不同，请先核对关联文案。'));
      }
      return signed(plus, figure.display);
    });
  }
  const growth = data.metricValue.replace(/^\+/, '');
  const values = { ...data.captionValues, metric: data.metricValue, growth, rate: growth.replace(/%$/, '') };
  return template.replace(/(\+?)\{(from|to|delta|metric|growth|rate)\}/g, (_, plus, k: keyof typeof values) => {
    if ((k === 'growth' || k === 'metric' || k === 'rate') && !data.metricValue.endsWith('%')) {
      throw new Error(tr('基期不为正数，无法同步增幅，请先核对关联文案。'));
    }
    return signed(plus, values[k]);
  });
}

// Template conclusion bars can have a decorative prefix. The caption is the final text node.
// Use its offsets so identical text in the other field, footer or chart is never replaced.
export function captionSlots(html: string | Tree.Element) {
  const slots: Partial<Record<Field, Tree.TextNode>> = {};
  function visit(node: Tree.ChildNode, field?: Field) {
    if ('value' in node && field && node.value.trim()) slots[field] = node;
    if (!('tagName' in node) || node.attrs.some(a => a.name === 'data-chart-root')) return;
    if (node.tagName === 'h1') field = 'title';
    if (node.attrs.some(a => a.name === 'data-studio-role' && a.value === 'conclusion-bar')) field = 'conclusion';
    node.childNodes.forEach(child => visit(child, field));
  }
  const parent = typeof html === 'string' ? parseFragment(html, { sourceCodeLocationInfo: true }) : html;
  parent.childNodes.forEach(node => visit(node));
  return slots;
}

export function replaceCaption(html: string, node: Tree.TextNode, next: string) {
  const { startOffset, endOffset } = node.sourceCodeLocation!;
  const escaped = next.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return html.slice(0, startOffset) + escaped + html.slice(endOffset);
}

export function updateCaptions(slide: Record<Field, string>, shellHtml: string, before: Data, after: Data,
  captions: Partial<Record<Field, string>> = {}) {
  const next = { title: slide.title, conclusion: slide.conclusion, shellHtml };
  for (const field of ['title', 'conclusion'] as const) {
    const template = captions[field];
    if (!template) continue;
    const node = captionSlots(next.shellHtml)[field];
    const old = caption(template, before);
    if (!node || normalized(slide[field]) !== normalized(old) || normalized(node.value.trim()) !== normalized(old)) {
      // The user owns this field now. Leave other linked fields intact.
      delete captions[field];
      continue;
    }
    const value = caption(template, after);
    if (value === old) continue;
    next[field] = value;
    next.shellHtml = replaceCaption(next.shellHtml, node, value);
  }
  return next;
}
