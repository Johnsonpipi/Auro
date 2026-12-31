// Pure Node lazy loader & zero-dependency BM25 search over the bundled offline RemixIcon SVG subset
// (`resources/ppt-studio/builtin-icons/remix-subset.json`). Kept free of Electron imports so unit
// tests run directly via `node --test`.

import { existsSync, readFileSync } from 'fs';
import * as path from 'path';
import {
  isDangerousInlineCssStyle,
  sanitizeStyleSheetCss,
  SVG_CSS_SANITIZE_OPTIONS,
} from './css-sanitize';
import { indexPassages, topPassagesScored, type Passage, type PassageIndex } from './recall';

export type BuiltinIconCategory =
  | 'business'
  | 'tech'
  | 'security'
  | 'data'
  | 'product'
  | 'workflow'
  | 'communication'
  | 'people'
  | 'media'
  | 'general';

export interface BuiltinIconCategoryMeta {
  id: BuiltinIconCategory;
  label: string;
  labelEn: string;
}

export const BUILTIN_ICON_CATEGORIES: readonly BuiltinIconCategoryMeta[] = Object.freeze([
  { id: 'business', label: '商业与金融', labelEn: 'Business' },
  { id: 'tech', label: '科技与架构', labelEn: 'Tech' },
  { id: 'security', label: '安全与合规', labelEn: 'Security' },
  { id: 'data', label: '数据与图表', labelEn: 'Data' },
  { id: 'product', label: '产品与创新', labelEn: 'Product' },
  { id: 'workflow', label: '流程与协同', labelEn: 'Workflow' },
  { id: 'communication', label: '沟通与通知', labelEn: 'Communication' },
  { id: 'people', label: '团队与客户', labelEn: 'People' },
  { id: 'media', label: '文档与媒体', labelEn: 'Media' },
  { id: 'general', label: '行业与通用', labelEn: 'General' },
]);

const VALID_CATEGORIES = new Set<string>(BUILTIN_ICON_CATEGORIES.map((c) => c.id));

export interface BuiltinIconEntry {
  id: string;
  name: string;
  nameEn: string;
  category: BuiltinIconCategory;
  tags: string[];
  viewBox: string;
  d: string;
}

export interface BuiltinIconSummary {
  id: string;
  name: string;
  nameEn: string;
  category: BuiltinIconCategory;
  tags: string[];
  viewBox: string;
  d: string;
}

export interface BuiltinIconInlineSvgOptions {
  style?: string;
  className?: string;
  extraAttrs?: string;
}

export interface SearchBuiltinIconsOptions {
  category?: string;
  limit?: number;
}

export interface ListBuiltinIconSummariesOptions {
  category?: string;
  query?: string;
  limit?: number;
}

export const BUILTIN_ICON_ID_RE = /^builtin:ri-[a-z0-9-]+$/;

const SAFE_VIEWBOX_RE = /^-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?){3}$/;
const SAFE_SVG_PATH_D_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\seE]+$/;
const FORBIDDEN_SVG_PAYLOAD_RE = /<script|<style|<use|gradient|filter|evenodd|javascript:/i;

const DEFAULT_SEARCH_LIMIT = 24;
const WEIGHT_NAME = 3.2;
const WEIGHT_TAGS = 2.8;
const WEIGHT_ID_CAT = 1.6;

interface LoadedBuiltinIconStore {
  entries: readonly BuiltinIconEntry[];
  byId: ReadonlyMap<string, BuiltinIconEntry>;
  orderById: ReadonlyMap<string, number>;
  nameIndex: PassageIndex;
  tagsIndex: PassageIndex;
  idCatIndex: PassageIndex;
}

let cachedStore: LoadedBuiltinIconStore | null = null;

export function isBuiltinIconId(id: string): boolean {
  return typeof id === 'string' && BUILTIN_ICON_ID_RE.test(id);
}

/**
 * Resolves the bundled `remix-subset.json` path across development, compiled tests (`build-test/`),
 * and packaged Electron builds (`process.resourcesPath/ppt-studio/...`), matching `electron/ppt-styles.ts`.
 */
export function resolveBuiltinIconsFilePath(): string {
  const local = path.resolve(
    __dirname,
    '..',
    'resources',
    'ppt-studio',
    'builtin-icons',
    'remix-subset.json',
  );
  if (existsSync(local)) return local;
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resPath) {
    const packaged = path.join(resPath, 'ppt-studio', 'builtin-icons', 'remix-subset.json');
    if (existsSync(packaged)) return packaged;
  }
  return local;
}

function normalizeIconIdTokens(id: string): string {
  return id
    .replace(/^builtin:ri-/, '')
    .replace(/-(?:line|fill)$/, '')
    .replace(/-/g, ' ')
    .trim();
}

function validateAndFreezeEntry(raw: unknown): BuiltinIconEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  const nameEn = typeof rec.nameEn === 'string' ? rec.nameEn.trim() : '';
  const category = typeof rec.category === 'string' ? rec.category.trim() : '';
  const viewBox = typeof rec.viewBox === 'string' ? rec.viewBox.trim() : '0 0 24 24';
  const d = typeof rec.d === 'string' ? rec.d.trim() : '';

  if (!isBuiltinIconId(id)) return null;
  if (!name || !nameEn) return null;
  if (!VALID_CATEGORIES.has(category)) return null;
  if (!SAFE_VIEWBOX_RE.test(viewBox)) return null;
  if (!d || !SAFE_SVG_PATH_D_RE.test(d) || FORBIDDEN_SVG_PAYLOAD_RE.test(d)) return null;

  const tags = Array.isArray(rec.tags)
    ? [...new Set(rec.tags.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean))]
    : [];

  return Object.freeze({
    id,
    name,
    nameEn,
    category: category as BuiltinIconCategory,
    tags: Object.freeze(tags) as unknown as string[],
    viewBox,
    d,
  });
}

function loadStore(): LoadedBuiltinIconStore {
  if (cachedStore) return cachedStore;

  const filePath = resolveBuiltinIconsFilePath();
  if (!existsSync(filePath)) {
    throw new Error(`Built-in icons dataset not found: ${filePath}`);
  }

  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { icons?: unknown[] }).icons)
      ? (parsed as { icons: unknown[] }).icons
      : [];

  const entries: BuiltinIconEntry[] = [];
  const byId = new Map<string, BuiltinIconEntry>();
  const orderById = new Map<string, number>();

  for (const raw of rawList) {
    const entry = validateAndFreezeEntry(raw);
    if (!entry || byId.has(entry.id)) continue;
    orderById.set(entry.id, entries.length);
    entries.push(entry);
    byId.set(entry.id, entry);
  }

  const namePassages: Passage[] = entries.map((e) => ({
    source: e.id,
    text: `${e.name} ${e.nameEn}`,
  }));
  const tagsPassages: Passage[] = entries.map((e) => ({
    source: e.id,
    text: e.tags.join(' '),
  }));
  const idCatPassages: Passage[] = entries.map((e) => ({
    source: e.id,
    text: `${normalizeIconIdTokens(e.id)} ${e.category}`,
  }));

  cachedStore = {
    entries: Object.freeze(entries),
    byId,
    orderById,
    nameIndex: indexPassages(namePassages),
    tagsIndex: indexPassages(tagsPassages),
    idCatIndex: indexPassages(idCatPassages),
  };
  return cachedStore;
}

export function getAllBuiltinIcons(): readonly BuiltinIconEntry[] {
  return loadStore().entries;
}

export function getBuiltinIconById(id: string): BuiltinIconEntry | null {
  if (!isBuiltinIconId(id)) return null;
  return loadStore().byId.get(id) ?? null;
}

function escapeAttrValue(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const SAFE_EXTRA_ATTR_NAME_RE =
  /^(?:width|height|id|role|focusable|tabindex|preserveaspectratio|data-[a-z0-9-]+|aria-[a-z0-9-]+)$/i;
const RESERVED_SVG_ATTRS = new Set([
  'xmlns',
  'data-studio-icon',
  'data-studio-icon-applied',
  'viewbox',
  'fill',
  'fill-rule',
  'aria-hidden',
  'style',
  'class',
]);
const EXTRA_ATTR_PAIR_RE =
  /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function sanitizeExtraSvgAttrs(rawExtra: string): string[] {
  const trimmed = String(rawExtra || '').trim();
  if (!trimmed) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  EXTRA_ATTR_PAIR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXTRA_ATTR_PAIR_RE.exec(trimmed)) !== null) {
    const rawName = m[1];
    const lower = rawName.toLowerCase();
    if (
      lower.startsWith('on') ||
      RESERVED_SVG_ATTRS.has(lower) ||
      !SAFE_EXTRA_ATTR_NAME_RE.test(lower) ||
      seen.has(lower)
    ) {
      continue;
    }
    seen.add(lower);
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    out.push(`${rawName}="${escapeAttrValue(val)}"`);
  }
  return out;
}

/**
 * Generates a safe monochrome inline `<svg>` element that inherits CSS `currentColor`, carries the
 * dual-attribute icon fingerprint (`data-studio-icon` + `data-studio-icon-applied`), omits
 * `fill-rule="evenodd"`, and passes straight through `deck_export.js:svgShapes()` into native
 * PowerPoint `<a:custGeom>` vector shapes.
 */
export function buildBuiltinIconInlineSvg(
  entry: BuiltinIconEntry,
  opts?: BuiltinIconInlineSvgOptions,
): string {
  if (!entry || !isBuiltinIconId(entry.id)) {
    throw new Error(`Invalid built-in icon id: ${String(entry?.id ?? '')}`);
  }
  const viewBox = typeof entry.viewBox === 'string' && SAFE_VIEWBOX_RE.test(entry.viewBox.trim())
    ? entry.viewBox.trim()
    : '0 0 24 24';
  const d = typeof entry.d === 'string' ? entry.d.trim() : '';
  if (!d || !SAFE_SVG_PATH_D_RE.test(d) || FORBIDDEN_SVG_PAYLOAD_RE.test(d)) {
    throw new Error(`Invalid SVG path data for built-in icon: ${entry.id}`);
  }

  const attrs: string[] = [
    'xmlns="http://www.w3.org/2000/svg"',
    `data-studio-icon="${escapeAttrValue(entry.id)}"`,
    `data-studio-icon-applied="${escapeAttrValue(entry.id)}"`,
    `viewBox="${escapeAttrValue(viewBox)}"`,
    'fill="currentColor"',
    'aria-hidden="true"',
  ];

  const className = typeof opts?.className === 'string' ? opts.className.trim() : '';
  if (className) {
    attrs.push(`class="${escapeAttrValue(className)}"`);
  }

  const rawStyle = typeof opts?.style === 'string' ? opts.style.trim() : '';
  if (rawStyle) {
    const sanitizedStyle = sanitizeStyleSheetCss(rawStyle, SVG_CSS_SANITIZE_OPTIONS)
      .replace(/(?:^|;)\s*fill-rule\s*:[^;]*/gi, '')
      .replace(/^;+/, '')
      .trim();
    if (sanitizedStyle && !isDangerousInlineCssStyle(sanitizedStyle, SVG_CSS_SANITIZE_OPTIONS)) {
      attrs.push(`style="${escapeAttrValue(sanitizedStyle)}"`);
    }
  }

  if (typeof opts?.extraAttrs === 'string' && opts.extraAttrs.trim()) {
    attrs.push(...sanitizeExtraSvgAttrs(opts.extraAttrs));
  }

  return `<svg ${attrs.join(' ')}><path d="${escapeAttrValue(d)}"/></svg>`;
}

function normalizeCategoryFilter(raw?: string): BuiltinIconCategory | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'all') return null;
  return VALID_CATEGORIES.has(trimmed) ? (trimmed as BuiltinIconCategory) : null;
}

function isUnknownCategoryFilter(raw?: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim().toLowerCase();
  return Boolean(trimmed && trimmed !== 'all' && !VALID_CATEGORIES.has(trimmed));
}

function normalizeLimit(rawLimit: number | undefined, fallback: number): number {
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit)) return fallback;
  if (rawLimit <= 0) return 0;
  return Math.floor(rawLimit);
}

function expandSearchQuery(raw: string): string {
  const str = String(raw || '').trim();
  if (!str) return '';
  const split = str
    .replace(/^builtin:/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-/.:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return split === str ? str : `${str} ${split}`;
}

/**
 * Zero-dependency local bilingual BM25 search over the bundled RemixIcon subset, reusing
 * `electron/recall.ts`. Empty query falls back to deterministic curated category browsing.
 */
export function searchBuiltinIcons(
  query: string,
  opts?: SearchBuiltinIconsOptions,
): Array<{ entry: BuiltinIconEntry; score: number }> {
  const store = loadStore();
  const limit = normalizeLimit(opts?.limit, DEFAULT_SEARCH_LIMIT);
  if (limit === 0) return [];
  if (isUnknownCategoryFilter(opts?.category)) return [];

  const categoryFilter = normalizeCategoryFilter(opts?.category);
  const trimmedQuery = typeof query === 'string' ? query.trim() : '';

  if (!trimmedQuery) {
    const browsed = categoryFilter
      ? store.entries.filter((e) => e.category === categoryFilter)
      : store.entries;
    return browsed.slice(0, limit).map((entry) => ({ entry, score: 0 }));
  }

  const expandedQuery = expandSearchQuery(trimmedQuery);
  const total = store.entries.length;
  const nameHits = new Map(
    topPassagesScored(store.nameIndex, expandedQuery, total).map((s) => [s.passage.source, s.score]),
  );
  const tagHits = new Map(
    topPassagesScored(store.tagsIndex, expandedQuery, total).map((s) => [s.passage.source, s.score]),
  );
  const idCatHits = new Map(
    topPassagesScored(store.idCatIndex, expandedQuery, total).map((s) => [s.passage.source, s.score]),
  );

  const queryLower = trimmedQuery.toLowerCase();
  const queryIdNorm = queryLower.startsWith('builtin:')
    ? queryLower
    : queryLower.startsWith('ri-')
      ? `builtin:${queryLower}`
      : '';
  const queryTerms = queryLower.split(/\s+/).filter(Boolean);

  const scored: Array<{ entry: BuiltinIconEntry; score: number; order: number }> = [];

  for (const entry of store.entries) {
    if (categoryFilter && entry.category !== categoryFilter) continue;

    let score =
      (nameHits.get(entry.id) ?? 0) * WEIGHT_NAME +
      (tagHits.get(entry.id) ?? 0) * WEIGHT_TAGS +
      (idCatHits.get(entry.id) ?? 0) * WEIGHT_ID_CAT;

    const nameLower = entry.name.toLowerCase();
    const nameEnLower = entry.nameEn.toLowerCase();

    if (entry.id === queryLower || (queryIdNorm && entry.id === queryIdNorm)) {
      score += 12;
    } else if (nameLower === queryLower || nameEnLower === queryLower) {
      score += 2.5;
    } else if (entry.tags.some((t) => t.toLowerCase() === queryLower)) {
      score += 2.0;
    } else if (
      queryTerms.length === 1 &&
      queryLower.length >= 2 &&
      (nameLower.includes(queryLower) || nameEnLower.includes(queryLower))
    ) {
      score += 0.8;
    }

    if (score <= 0) continue;

    scored.push({
      entry,
      score: Number(score.toFixed(3)),
      order: store.orderById.get(entry.id) ?? 0,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.order - b.order;
  });

  return scored.slice(0, limit).map(({ entry, score }) => ({ entry, score }));
}

function toSummary(entry: BuiltinIconEntry): BuiltinIconSummary {
  return {
    id: entry.id,
    name: entry.name,
    nameEn: entry.nameEn,
    category: entry.category,
    tags: [...entry.tags],
    viewBox: entry.viewBox,
    d: entry.d,
  };
}

/**
 * Returns lightweight frontend-ready icon summaries (`id`, `name`, `nameEn`, `category`, `tags`,
 * `viewBox`, `d`), supporting optional category filtering, bilingual BM25 search, and pagination limit.
 */
export function listBuiltinIconSummaries(
  opts?: ListBuiltinIconSummariesOptions,
): BuiltinIconSummary[] {
  const store = loadStore();
  const limit = normalizeLimit(opts?.limit, store.entries.length);
  if (limit === 0) return [];
  if (isUnknownCategoryFilter(opts?.category)) return [];

  const query = typeof opts?.query === 'string' ? opts.query.trim() : '';
  if (query) {
    return searchBuiltinIcons(query, { category: opts?.category, limit }).map((hit) =>
      toSummary(hit.entry),
    );
  }

  const categoryFilter = normalizeCategoryFilter(opts?.category);
  const filtered = categoryFilter
    ? store.entries.filter((e) => e.category === categoryFilter)
    : store.entries;
  return filtered.slice(0, limit).map(toSummary);
}
