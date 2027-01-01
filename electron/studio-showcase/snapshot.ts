/**
 * Snapshot hashing, DOM subtree integrity checking, and LLM-friendly state inspection
 * for Studio Showcase visual primitives (`data-primitive-root="showcase"`).
 */

import { tr } from '../i18n';
import * as crypto from 'node:crypto';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { isValidStyleId, resolveDeckThemeTokens } from '../ppt-styles';
import type { StudioProject, StudioRefTarget, StudioSlide } from '../types';
import {
  SHOWCASE_BLOCK_NAMES,
  SHOWCASE_RENDERER_VERSION,
  ShowcaseError,
  type ShowcaseBlock,
  type ShowcasePage,
  type StudioShowcaseComposition,
  type StudioThemeOverrides,
} from './types';

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort()
      .map((k) => [k, canonical(record[k])]),
  );
}

export function showcaseDigest(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex').slice(0, 24);
}

export function showcaseEditKey(revision: number, specKey: string, themeKey: string): string {
  return showcaseDigest([SHOWCASE_RENDERER_VERSION, revision, specKey, themeKey]);
}

export function showcaseThemeKey(input: {
  styleId: string;
  themeOverrides?: StudioThemeOverrides;
}): string {
  return showcaseDigest(resolveDeckThemeTokens(input.styleId, input.themeOverrides));
}

const isElement = (node: Node): node is Element => 'tagName' in node;
const attr = (el: Element, name: string) => el.attrs.find((a) => a.name === name)?.value;

const TRANSIENT_SHOWCASE_ATTRS = new Set([
  'data-primitive-revision',
  'data-primitive-key',
  'data-studio-hover',
  'data-studio-selected',
  'data-studio-overflow',
  'data-studio-point-hover',
  'data-studio-point-target',
  'contenteditable',
  'spellcheck',
]);

// Older guests can serialize image-slot.js state. Ignore only these runtime flags
// and the deck-assigned slot ID, keeping media sources and layout protected.
const TRANSIENT_SLOT_ATTRS = new Set([
  'id', 'data-filled', 'data-editable', 'data-video', 'data-no-poster', 'data-swapping',
  'data-attribution-error', 'data-credit', 'data-reframe', 'data-panning', 'data-over',
]);

function normalizeDom(node: Node): unknown {
  if ('value' in node) {
    const text = node.value.trim();
    return text ? ['t', text] : null;
  }
  if (!isElement(node)) return null;
  const attrs = node.attrs
    .filter(
      (a) =>
        !TRANSIENT_SHOWCASE_ATTRS.has(a.name) &&
        !(node.tagName === 'image-slot' && TRANSIENT_SLOT_ATTRS.has(a.name)),
    )
    .map((a) => [a.name, a.value] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return ['e', node.tagName, attrs, node.childNodes.map(normalizeDom).filter(Boolean)];
}

export function parseShowcaseSection(html: string): {
  section: Element;
  root: Element;
  blocks: Record<string, string>;
  bodyKey: string;
} {
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
  const top = fragment.childNodes.filter(isElement);
  if (top.length !== 1 || top[0].tagName !== 'section') {
    throw new ShowcaseError('SHELL', tr('展示原语页面必须包含唯一的顶层 <section>。'));
  }
  const roots: Element[] = [];
  const blocks: Record<string, string> = {};
  const walk = (node: Node) => {
    if (!isElement(node)) return;
    if (attr(node, 'data-primitive-root') === 'showcase') roots.push(node);
    node.childNodes.forEach(walk);
  };
  walk(top[0]);
  if (roots.length !== 1) {
    throw new ShowcaseError('PROTECTED', tr('受保护的展示原语根节点缺失或重复，请使用 edit_showcase_block 修改。'));
  }
  const root = roots[0];
  for (const child of root.childNodes.filter(isElement)) {
    const id = attr(child, 'data-primitive-id');
    if (!id || blocks[id]) {
      throw new ShowcaseError('PROTECTED', tr('展示原语区块标识异常，禁止直接手改组件 DOM。'));
    }
    blocks[id] = showcaseDigest(normalizeDom(child));
  }
  return {
    section: top[0],
    root,
    blocks,
    bodyKey: showcaseDigest(normalizeDom(root)),
  };
}

export function snapshotShowcase(
  page: ShowcasePage,
  sectionHtml: string,
  warnings?: string[],
): StudioShowcaseComposition {
  const { blocks, bodyKey } = parseShowcaseSection(sectionHtml);
  const tKey = showcaseThemeKey(page);
  const sKey = showcaseDigest(page.spec);
  const revision = page.revision ?? 1;
  return {
    domain: 'showcase',
    rendererVersion: SHOWCASE_RENDERER_VERSION,
    revision,
    themeKey: tKey,
    specKey: sKey,
    bodyKey,
    blockKeys: blocks,
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
    spec: structuredClone(page.spec),
  };
}

/**
 * Re-compute `bodyKey` and `blockKeys` after outer slot-ID deduplication (`dedupeSlideImageSlotIds`)
 * or slide duplication so the showcase composition snapshot remains `'ready'`.
 */
export function resyncShowcaseDomKeys(
  showcase: StudioShowcaseComposition,
  sectionHtml: string,
): StudioShowcaseComposition {
  const { blocks, bodyKey } = parseShowcaseSection(sectionHtml);
  return {
    ...structuredClone(showcase),
    bodyKey,
    blockKeys: blocks,
  };
}

export function validateShowcaseComposition(
  slide: Pick<StudioSlide, 'showcase' | 'sectionHtml'>,
  project?: Pick<StudioProject, 'outline' | 'templateDraft'>,
): { status: 'ready' | 'stale' } | undefined {
  const sc = slide.showcase;
  if (!sc) return undefined;
  let parsed: ReturnType<typeof parseShowcaseSection> | undefined;
  try {
    parsed = parseShowcaseSection(slide.sectionHtml);
  } catch {
    return { status: 'stale' };
  }
  const styleId = project?.outline?.styleId ?? project?.templateDraft?.styleId;
  const overrides = project?.outline?.themeOverrides ?? project?.templateDraft?.themeOverrides;
  const themeReady =
    !styleId ||
    (isValidStyleId(styleId) && showcaseThemeKey({ styleId, themeOverrides: overrides }) === sc.themeKey);
  const ready =
    sc.rendererVersion === SHOWCASE_RENDERER_VERSION &&
    themeReady &&
    showcaseDigest(sc.spec) === sc.specKey &&
    parsed.bodyKey === sc.bodyKey &&
    showcaseDigest(parsed.blocks) === showcaseDigest(sc.blockKeys);
  return { status: ready ? 'ready' : 'stale' };
}

function summarizeBlockForAgent(block: ShowcaseBlock): Record<string, unknown> {
  if (block.kind === 'window-frame') {
    return {
      id: block.id,
      kind: block.kind,
      label: tr(SHOWCASE_BLOCK_NAMES[block.kind]),
      asset: block.asset,
      mediaType: block.mediaType ?? 'image',
      chrome: block.chrome,
      ...(block.windowTitle ? { windowTitle: block.windowTitle } : {}),
      ...(block.urlText ? { urlText: block.urlText } : {}),
      ...(block.caption ? { caption: block.caption } : {}),
      parts: ['window-chrome'],
    };
  }
  if (block.kind === 'ui-callout') {
    return {
      id: block.id,
      kind: block.kind,
      label: tr(SHOWCASE_BLOCK_NAMES[block.kind]),
      asset: block.asset,
      mediaType: block.mediaType ?? 'image',
      chrome: block.chrome,
      ...(block.windowTitle ? { windowTitle: block.windowTitle } : {}),
      ...(block.urlText ? { urlText: block.urlText } : {}),
      ...(block.autoFocus ? { autoFocus: true, coordinates: tr('原图归一化坐标。移动、增删标注后自动重新裁切和放大。') } : {}),
      markers: block.markers.map((m) => ({
        partId: `marker-${m.num}`,
        num: m.num,
        label: m.label,
        box: m.box ?? null,
        anchor: m.anchor ?? 'top-left',
      })),
    };
  }
  if (block.kind === 'step-rail') {
    return {
      id: block.id,
      kind: block.kind,
      label: tr(SHOWCASE_BLOCK_NAMES[block.kind]),
      ...(block.title ? { title: block.title } : {}),
      steps: block.steps.map((s) => ({
        partId: `step-${s.num}`,
        num: s.num,
        action: s.action,
        ...(s.menuPath?.length ? { menuPath: s.menuPath } : {}),
        ...(s.keys?.length ? { keys: s.keys } : {}),
        ...(s.expected ? { expected: s.expected } : {}),
      })),
      ...(block.notice ? { notice: { partId: 'notice', ...block.notice } } : {}),
    };
  }
  return {
    id: block.id,
    kind: block.kind,
    label: tr(SHOWCASE_BLOCK_NAMES[block.kind]),
    preset: block.preset,
    cells: block.cells.map((c, idx) => ({
      partId: `cell-${idx + 1}`,
      cellIndex: idx + 1,
      title: c.title,
      ...(c.metric ? { metric: c.metric } : {}),
      ...(c.tag ? { tag: c.tag } : {}),
      caption: c.caption,
      ...(c.asset ? { asset: c.asset, chrome: c.chrome ?? 'macos' } : {}),
    })),
  };
}

/**
 * Compact structured description returned in `read_slide` and `edit_showcase_block`,
 * folding the verbose compiled HTML inside `[data-primitive-root="showcase"]` into a clean marker
 * so the Agent uses `edit_showcase_block` instead of fragile raw DOM edits.
 */
export function describeShowcaseSlide(
  slide: Pick<StudioSlide, 'id' | 'showcase' | 'sectionHtml'>,
  project?: Pick<StudioProject, 'outline' | 'templateDraft'>,
): {
  sectionHtml: string;
  showcase?: Record<string, unknown>;
} {
  const sc = slide.showcase;
  if (!sc) return { sectionHtml: slide.sectionHtml };
  const check = validateShowcaseComposition(slide, project);
  if (check?.status !== 'ready') {
    return {
      sectionHtml: slide.sectionHtml,
      showcase: {
        domain: 'showcase',
        status: 'stale',
        revision: sc.revision,
        note: tr('展示原语 DOM 已偏离快照；如需恢复结构化编辑，请调用 generate_slides_batch 或 write_slide 重建本页。'),
      },
    };
  }

  let foldedHtml = slide.sectionHtml;
  try {
    const { root } = parseShowcaseSection(slide.sectionHtml);
    if (root.sourceCodeLocation) {
      const { startOffset, endOffset } = root.sourceCodeLocation;
      foldedHtml =
        slide.sectionHtml.slice(0, startOffset) +
        `<!-- SHOWCASE_MANAGED_ROOT: revision=${sc.revision} layout=${sc.spec.layout} (请通过 edit_showcase_block 修改组件，勿用 edit_slide 改内部 DOM) -->` +
        slide.sectionHtml.slice(endOffset);
    }
  } catch {
    // keep original sectionHtml if location unavailable
  }

  return {
    sectionHtml: foldedHtml,
    showcase: {
      domain: 'showcase',
      status: 'ready',
      slideId: slide.id,
      revision: sc.revision,
      key: showcaseEditKey(sc.revision, sc.specKey, sc.themeKey),
      layout: sc.spec.layout,
      ...(sc.warnings?.length ? { warnings: sc.warnings } : {}),
      blocks: sc.spec.blocks.map(summarizeBlockForAgent),
    },
  };
}

/**
 * Verify that an inline caption edit or outer shell `edit_slide` did NOT tamper with
 * `[data-primitive-root="showcase"]`. Throws `ShowcaseError('PROTECTED', ...)` if the showcase subtree changed.
 */
export function assertShowcaseSubtreeIntact(previousHtml: string, nextHtml: string) {
  const prev = parseShowcaseSection(previousHtml);
  let next: ReturnType<typeof parseShowcaseSection>;
  try {
    next = parseShowcaseSection(nextHtml);
  } catch {
    throw new ShowcaseError(
      'PROTECTED',
      tr('受保护的产品/手册展示组件不可直接通过 HTML 篡改，请改用 edit_showcase_block 工具。'),
    );
  }
  if (prev.bodyKey !== next.bodyKey) {
    throw new ShowcaseError(
      'PROTECTED',
      tr('受保护的产品/手册展示组件不可直接通过 edit_slide 修改，请改用 edit_showcase_block 工具。'),
    );
  }
  return { previousRoot: prev.root, nextRoot: next.root };
}

// Only the shell belongs to the inline editor. Retain the original component
// markup, including its slot IDs and point-selection key, even with an older guest.
export function mergeShowcaseShellEdit(previousHtml: string, nextHtml: string): string {
  const { previousRoot, nextRoot } = assertShowcaseSubtreeIntact(previousHtml, nextHtml);
  const before = previousRoot.sourceCodeLocation;
  const after = nextRoot.sourceCodeLocation;
  if (!before || !after) throw new ShowcaseError('SHELL', tr('无法定位展示原语根节点源码范围。'));
  return nextHtml.slice(0, after.startOffset) +
    previousHtml.slice(before.startOffset, before.endOffset) +
    nextHtml.slice(after.endOffset);
}

export function validateShowcasePoint(
  slide: Pick<StudioSlide, 'id' | 'showcase' | 'sectionHtml'>,
  ref: StudioRefTarget,
  project?: Pick<StudioProject, 'outline' | 'templateDraft'>,
): void {
  if (!ref.blockId && !slide.showcase) return;
  const sc = slide.showcase;
  if (!sc || ref.slideId !== slide.id || !ref.elementPath?.length) {
    throw new ShowcaseError('STALE', tr('组件已变化或版本过期，请重新在画布上点选要修改的元素。'));
  }
  const check = validateShowcaseComposition(slide, project);
  if (check?.status !== 'ready') {
    throw new ShowcaseError('STALE', tr('组件快照已过期，请重新选择或重建本页。'));
  }
  const { section, root } = parseShowcaseSection(slide.sectionHtml);
  const expectedKey = showcaseEditKey(sc.revision, sc.specKey, sc.themeKey);
  let cur: Element | undefined = section;
  let blockId: string | undefined;
  let partId: string | undefined;
  for (const index of ref.elementPath) {
    const kids: Element[] = cur.childNodes
      .filter(isElement)
      .filter((e) => e.tagName !== 'style' && e.tagName !== 'script');
    cur = Number.isInteger(index) && index >= 0 ? kids[index] : undefined;
    if (!cur) {
      throw new ShowcaseError('STALE', tr('选中的元素位置已变化，请重新点选。'));
    }
    if (cur.parentNode === root) {
      blockId = attr(cur, 'data-primitive-id') ?? blockId;
    }
    partId = attr(cur, 'data-primitive-part') ?? partId;
  }
  if (
    blockId !== ref.blockId ||
    partId !== ref.partId ||
    (blockId && (ref.compositionRevision !== sc.revision || ref.compositionKey !== expectedKey))
  ) {
    throw new ShowcaseError('STALE', tr('选中的组件版本已过期，请重新点选。'));
  }
}
