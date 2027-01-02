import { tr } from '../i18n';
import { businessLines, resolveBusiness } from './business';
import { createHash } from 'node:crypto';
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { resolveDeckThemeTokens, sanitizeSectionHtml } from '../ppt-styles';
import {
  assertShowcaseSubtreeIntact,
  validateShowcaseComposition,
  validateShowcasePoint,
} from '../studio-showcase/snapshot';
import type { DeckBrief, SlideRevision, StudioComposition, StudioProject, StudioRefTarget, StudioSlide, StudioSlideView } from '../types';
import { resolveComposition, type ChartSpec, type ChartPage } from './model';

export const CHART_VERSION = 'echarts.v1';
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
export const themeKey = (p: Pick<ChartPage, 'styleId' | 'themeOverrides'>) =>
  digest([p.styleId, resolveDeckThemeTokens(p.styleId, p.themeOverrides)]);
export const editKey = (revision: number, specKey: string, theme: string) => digest([revision, specKey, theme]);
export const stale = () => new Error(tr('组件已变化或版本不兼容，请重新选择。若仍不可编辑，请明确重建该页。'));
const transient = new Set(['data-studio-hover', 'data-studio-selected', 'data-studio-overflow',
  'data-studio-point-hover', 'data-studio-point-target', 'contenteditable', 'spellcheck']);
const elements = (el: Tree.ParentNode) => el.childNodes.filter((n): n is Tree.Element => 'tagName' in n);
const attr = (el: Tree.Element, key: string) => el.attrs.find(a => a.name === key)?.value;

function canonical(node: Tree.ChildNode): unknown {
  if ('value' in node) return node.value;
  if (!('tagName' in node)) return null;
  const attrs = node.attrs.filter(a => !transient.has(a.name)).map(a => [a.prefix, a.name, a.value]).sort();
  return [node.tagName, attrs, node.childNodes.map(canonical)];
}

// Compare the managed subtree only. Outer chrome and page stamps change on reorder and save.
function readTree(html: string, prefix: string) {
  const clean = sanitizeSectionHtml(html);
  const sections = elements(parseFragment(clean, { sourceCodeLocationInfo: true }));
  if (sections.length !== 1 || sections[0].tagName !== 'section') return;
  const section = sections[0];
  const roots: Tree.Element[] = [];
  const blocks: Tree.Element[] = [];
  function visit(el: Tree.Element) {
    if (attr(el, prefix + 'root') !== undefined) roots.push(el);
    if (attr(el, prefix + 'id') !== undefined) blocks.push(el);
    elements(el).forEach(visit);
  }
  visit(section);
  const [root] = roots;
  if (roots.length !== 1 || !blocks.length ||
      blocks.some(b => b.parentNode !== root) || !root.sourceCodeLocation) return;
  const { startOffset, endOffset } = root.sourceCodeLocation;
  const blockKeys = Object.fromEntries(blocks.map(b => [attr(b, prefix + 'id')!, digest(canonical(b))]));
  return { section, root, blocks, blockKeys, bodyHtml: clean.slice(startOffset, endOffset), bodyKey: digest(canonical(root)),
    shellHtml: clean.slice(0, startOffset) + '<!-- CONTENT_AREA -->' + clean.slice(endOffset) };
}

function tree(html: string) {
  const parsed = readTree(html, 'data-chart-');
  if (!parsed) throw stale();
  return parsed;
}

// Only the old data and outer page survive a renderer change. An out-of-sync
// snapshot must never replace user-edited markup with its older dataset.
export function legacyShell(slide: Pick<StudioSlide, 'sectionHtml' | 'composition'>) {
  const c = slide.composition!;
  const parsed = readTree(slide.sectionHtml, 'data-primitive-');
  if (parsed && parsed.bodyKey === c.bodyKey && c.specKey === digest(c.spec)) return parsed.shellHtml;
}

export function snapshot(page: ChartPage, html: string): StudioComposition {
  const { bodyKey, blockKeys } = tree(html);
  return { rendererVersion: CHART_VERSION, revision: page.revision ?? 1, spec: structuredClone(page.spec),
    themeKey: themeKey(page), specKey: digest(page.spec), bodyKey, blockKeys };
}

export function resolvePageData(spec: ChartSpec) {
  if (spec.layout === 'split-4-8') return { spec, ...resolveComposition(spec) };
  return { spec, ...resolveBusiness(spec) };
}

export function validateComposition(slide: Pick<StudioSlide, 'sectionHtml' | 'composition'>) {
  const c = slide.composition;
  if (!c || c.rendererVersion !== CHART_VERSION || !Number.isSafeInteger(c.revision) || c.revision < 1 ||
      c.specKey !== digest(c.spec)) throw stale();
  const data = resolvePageData(c.spec);
  const dom = tree(slide.sectionHtml);
  const key = editKey(c.revision, c.specKey, c.themeKey);
  if (attr(dom.root, 'data-chart-root') !== c.spec.layout || dom.blocks.length !== c.spec.blocks.length ||
      dom.bodyKey !== c.bodyKey || attr(dom.root, 'data-chart-key') !== key ||
      attr(dom.root, 'data-chart-revision') !== String(c.revision) ||
      c.spec.blocks.some((b, i) => attr(dom.blocks[i], 'data-chart-id') !== b.id ||
        attr(dom.blocks[i], 'data-chart-kind') !== b.kind || c.blockKeys?.[b.id] !== dom.blockKeys[b.id])) throw stale();
  return { ...dom, key, data, composition: c };
}

interface SlideViewValidationCacheEntry {
  sectionHtml: string;
  domain: 'chart' | 'showcase';
  compositionRef?: StudioComposition;
  showcaseRef?: StudioSlide['showcase'];
  revision: number;
  rendererVersion: string;
  specKey: string;
  bodyKey: string;
  themeKey: string;
  status: 'ready' | 'stale';
  blocks: Array<{ id: string; kind: string }>;
}

const SLIDE_VIEW_CACHE_MAX = 256;
const slideViewValidationCache = new Map<string, SlideViewValidationCacheEntry>();

interface SourceChangedCacheEntry {
  text: string | undefined;
  changed: boolean;
}

const SOURCE_CHANGED_CACHE_MAX = 256;
const sourceChangedCache = new Map<string, SourceChangedCacheEntry>();

function lruTouch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

function lruPut<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function sourceChanged(slide: StudioSlide, brief: DeckBrief): boolean {
  const source = slide.composition?.spec.datasets[0].source;
  if (!source || ['大纲', '用户指令', '关联资料'].includes(source.name)) return false;
  const text = source.name === '补充资料' ? brief.notes : source.name === '背景' ? brief.background :
    brief.files.find(f => f.name === source.name)?.text;
  const key = `${source.name}\0${source.firstLine}\0${source.lastLine}\0${source.hash}`;
  const hit = lruTouch(sourceChangedCache, key);
  if (hit && hit.text === text) return hit.changed;
  const changed = text === undefined || digest(text.split(/\r?\n/).slice(source.firstLine - 1, source.lastLine)) !== source.hash;
  lruPut(sourceChangedCache, key, { text, changed }, SOURCE_CHANGED_CACHE_MAX);
  return changed;
}

export function slideView(slide: StudioSlide, brief?: DeckBrief): StudioSlideView {
  const { composition, showcase, ...view } = slide;
  if (composition) {
    const cacheKey = `chart:${slide.id}`;
    const hit = lruTouch(slideViewValidationCache, cacheKey);
    let status: 'ready' | 'stale';
    let blocks: Array<{ id: string; kind: string }>;
    if (
      hit &&
      hit.domain === 'chart' &&
      hit.sectionHtml === slide.sectionHtml &&
      hit.compositionRef === composition &&
      hit.revision === composition.revision &&
      hit.rendererVersion === composition.rendererVersion &&
      hit.specKey === composition.specKey &&
      hit.bodyKey === composition.bodyKey &&
      hit.themeKey === composition.themeKey
    ) {
      status = hit.status;
      blocks = hit.blocks;
    } else {
      try {
        validateComposition(slide);
        status = 'ready';
        blocks = composition.spec.blocks.map(({ id, kind }) => ({ id, kind }));
      } catch {
        status = 'stale';
        blocks = [];
      }
      lruPut(
        slideViewValidationCache,
        cacheKey,
        {
          sectionHtml: slide.sectionHtml,
          domain: 'chart',
          compositionRef: composition,
          revision: composition.revision,
          rendererVersion: composition.rendererVersion,
          specKey: composition.specKey,
          bodyKey: composition.bodyKey,
          themeKey: composition.themeKey,
          status,
          blocks,
        },
        SLIDE_VIEW_CACHE_MAX,
      );
    }
    return status === 'ready'
      ? {
          ...view,
          componentInfo: {
            domain: 'chart',
            status: 'ready',
            revision: composition.revision,
            ...(brief && sourceChanged(slide, brief) && { sourceChanged: true }),
            blocks: blocks.map((b) => ({ ...b })),
          },
        }
      : { ...view, componentInfo: { domain: 'chart', status: 'stale', revision: 0, blocks: [] } };
  }
  if (showcase) {
    const cacheKey = `showcase:${slide.id}`;
    const hit = lruTouch(slideViewValidationCache, cacheKey);
    let status: 'ready' | 'stale';
    let blocks: Array<{ id: string; kind: string }>;
    if (
      hit &&
      hit.domain === 'showcase' &&
      hit.sectionHtml === slide.sectionHtml &&
      hit.showcaseRef === showcase &&
      hit.revision === showcase.revision &&
      hit.rendererVersion === showcase.rendererVersion &&
      hit.specKey === showcase.specKey &&
      hit.bodyKey === showcase.bodyKey &&
      hit.themeKey === showcase.themeKey
    ) {
      status = hit.status;
      blocks = hit.blocks;
    } else {
      const check = validateShowcaseComposition(slide);
      if (check?.status === 'ready') {
        status = 'ready';
        blocks = showcase.spec.blocks.map(({ id, kind }) => ({ id, kind }));
      } else {
        status = 'stale';
        blocks = [];
      }
      lruPut(
        slideViewValidationCache,
        cacheKey,
        {
          sectionHtml: slide.sectionHtml,
          domain: 'showcase',
          showcaseRef: showcase,
          revision: showcase.revision,
          rendererVersion: showcase.rendererVersion,
          specKey: showcase.specKey,
          bodyKey: showcase.bodyKey,
          themeKey: showcase.themeKey,
          status,
          blocks,
        },
        SLIDE_VIEW_CACHE_MAX,
      );
    }
    return {
      ...view,
      componentInfo:
        status === 'ready'
          ? {
              domain: 'showcase',
              status: 'ready',
              revision: showcase.revision,
              blocks: blocks.map((b) => ({ ...b })),
            }
          : { domain: 'showcase', status: 'stale', revision: 0, blocks: [] },
    };
  }
  return view;
}

export function validatePoint(slide: StudioSlide, ref: StudioRefTarget) {
  if (slide.showcase && !slide.composition) {
    validateShowcasePoint(slide, ref);
    return;
  }
  if (!ref.blockId && !slide.composition) return;
  if (!slide.composition || ref.slideId !== slide.id || !ref.elementPath?.length) throw stale();
  const current = validateComposition(slide);
  const { section, root, key, composition } = current;
  let el = section;
  let blockId: string | undefined;
  let partId: string | undefined;
  for (const index of ref.elementPath) {
    el = elements(el).filter(e => !['style', 'script'].includes(e.tagName))[index];
    if (!el || !Number.isInteger(index)) throw stale();
    if (el.parentNode === root) blockId = attr(el, 'data-chart-id');
    partId = attr(el, 'data-chart-part') ?? partId;
  }
  if (blockId !== ref.blockId || partId !== ref.partId ||
      (blockId && (ref.compositionRevision !== composition.revision || ref.compositionKey !== key))) throw stale();
  return current;
}

export function protectBody(slide: StudioSlide, html: string) {
  if (slide.showcase) {
    assertShowcaseSubtreeIntact(slide.sectionHtml, html);
    return;
  }
  if (!slide.composition) return;
  const previous = validateComposition(slide);
  compareChartBodies(previous, html);
}

// Inline edits can update the shell even when the dataset has gone stale.
export function compareChartBodies(before: string | ReturnType<typeof tree>, after: string) {
  const previous = typeof before === 'string' ? tree(before) : before;
  const next = tree(after);
  if (next.bodyKey !== previous.bodyKey) {
    throw new Error(tr('组件内容受保护，请通过「指哪改哪」或 edit_chart 修改。'));
  }
  return { previous: previous.section, next: next.section };
}

export function revisionFields(s: StudioSlide): Pick<SlideRevision, 'composition' | 'showcase' | 'chartMeta'> {
  return {
    ...(s.composition && { composition: structuredClone(s.composition) }),
    ...(s.showcase && { showcase: structuredClone(s.showcase) }),
    chartMeta: { title: s.title, conclusion: s.conclusion, chapter: s.chapter, budgetSec: s.budgetSec, skip: s.skip,
      cardsHtmlHash: s.cardsHtmlHash,
      cardsStale: s.cardsStale, outlineSpecHash: s.outlineSpecHash } };
}

export function restoreComposition(project: StudioProject, slide: StudioSlide, rev: SlideRevision) {
  const touchedManaged = Boolean(slide.composition || rev.composition || slide.showcase || rev.showcase);
  if (!touchedManaged) return;
  if (rev.composition) slide.composition = structuredClone(rev.composition);
  else delete slide.composition;
  if (rev.showcase) slide.showcase = structuredClone(rev.showcase);
  else delete slide.showcase;
  if (!rev.chartMeta) return;
  const { title, conclusion, outlineSpecHash } = rev.chartMeta;
  Object.assign(slide, { title, conclusion, outlineSpecHash });
  const os = project.outline?.slides.find(o => o.id === slide.id);
  if (os) Object.assign(os, { title, conclusion, layoutId: rev.layoutId });
}

// Narration and copy review need each category once, without plot ticks or repeated endpoints.
export function semanticSection(slide: StudioSlide): string {
  if (!slide.composition) return slide.sectionHtml;
  try {
    const { shellHtml, data: c } = validateComposition(slide);
    const lines = 'blocks' in c ? businessLines(c) : [c.headline, c.title, ...c.points.map(p => p.label + ' ' + p.display + c.unit),
      [c.period, c.metricLabel, c.metricValue].join(' ')];
    const body = lines.map(line => '<p>' + line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p>').join('');
    return shellHtml.replace('<!-- CONTENT_AREA -->', () => body);
  } catch {
    return slide.sectionHtml;
  }
}
