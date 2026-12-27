import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync } from 'fs';
import * as path from 'path';
import { pptStudioRoot } from '../ppt-styles';
import {
  BUILTIN_PLAYBOOK_COPY_POLICIES,
  type PlaybookCopyPolicy,
} from './policies';
import {
  BUILTIN_PLAYBOOK_IDS,
  type BuiltinPlaybookId,
  type DeckDeliveryMode,
  type DeckPlaybookCatalogItem,
  type DeckPlaybookId,
  type PptStyleId,
  type SlideArchetype,
  type SlideChromeMode,
  type StudioOutlineSlide,
} from '../types';

export type { PlaybookCopyPolicy } from './policies';
export { BUILTIN_PLAYBOOK_COPY_POLICIES } from './policies';

export const DEFAULT_PLAYBOOK_ID: BuiltinPlaybookId = 'solution-pitch';

export const VALID_DELIVERY_MODES: ReadonlySet<DeckDeliveryMode> = new Set([
  'live-talk',
  'training',
  'handout',
]);

export const VALID_CHROME_MODES: ReadonlySet<SlideChromeMode> = new Set([
  'standard',
  'no-conclusion',
  'compact',
]);

export const VALID_SLIDE_ARCHETYPES: ReadonlySet<SlideArchetype> = new Set([
  'auto',
  'argument',
  'architecture',
  'comparison',
  'data-chart',
  'hero-feature',
  'bento-grid',
  'scenario-flow',
  'ui-walkthrough',
  'prereq-checklist',
  'troubleshoot-faq',
]);

export interface DeckPlaybookManifest {
  id: DeckPlaybookId;
  version: number;
  name: string;
  summary: string;
  defaultDeliveryMode: DeckDeliveryMode;
  defaultChromeMode: SlideChromeMode;
  defaultProjectTitleFallback: string;
  defaultChapterFallback: string;
  recommendedArchetypes: SlideArchetype[];
  copyPolicy: PlaybookCopyPolicy;
  triggerKeywords?: string[];
  pairedStyleId?: PptStyleId;
  createdAt?: string;
  updatedAt?: string;
}

export interface LoadedDeckPlaybook extends DeckPlaybookManifest {
  source: 'builtin' | 'custom';
  playbookMd: string;
  contentHash: string;
}

const MAX_PLAYBOOK_MD_CHARS = 12_000;
const STRUCTURAL_LAYOUT_IDS = new Set(['cover', 'toc', 'chapter', 'closing']);

const FALLBACK_SOLUTION_PLAYBOOK: LoadedDeckPlaybook = {
  id: 'solution-pitch',
  version: 1,
  name: '商业与政企解决方案',
  summary:
    '面向汇报答辩、售前方案与立项评审：按听众问题链组织章节，判断式长标题搭配底部核心结论收口，突出架构边界与投入产出。',
  defaultDeliveryMode: 'live-talk',
  defaultChromeMode: 'standard',
  defaultProjectTitleFallback: '专项解决方案汇报',
  defaultChapterFallback: '核心方案',
  recommendedArchetypes: ['argument', 'architecture', 'comparison', 'data-chart'],
  copyPolicy: {
    requireConclusion: true,
    allowActionStepList: false,
    allowBreadcrumbArrows: false,
    titleMaxChars: 16,
  },
  source: 'builtin',
  playbookMd:
    '## 当前体裁规范：商业与政企解决方案（`solution-pitch`）\n- 按听众问题链组织章节，页标题采用带主语动词的直接判断，正文页默认保留底部核心结论条收口。',
  contentHash: 'fallback-solution-pitch',
};

let configuredCustomPlaybooksRoot: string | null = null;
let cachedPlaybooks: Map<string, LoadedDeckPlaybook> | null = null;

export function invalidatePlaybookCache(): void {
  cachedPlaybooks = null;
}

export function setCustomPlaybooksRoot(dir: string | null): void {
  configuredCustomPlaybooksRoot = dir ? path.resolve(dir) : null;
  invalidatePlaybookCache();
}

export function customPlaybooksRoot(): string | null {
  if (process.env.STUDIO_CUSTOM_PLAYBOOKS_ROOT) {
    return path.resolve(process.env.STUDIO_CUSTOM_PLAYBOOKS_ROOT);
  }
  return configuredCustomPlaybooksRoot;
}

export function isBuiltinPlaybookId(id: unknown): id is BuiltinPlaybookId {
  return typeof id === 'string' && (BUILTIN_PLAYBOOK_IDS as readonly string[]).includes(id);
}

export function isSafePlaybookId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{1,56}$/i.test(id);
}

export function slugifyPlaybookId(nameOrId: string, fallbackSuffix?: string): string {
  const ascii = String(nameOrId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = (fallbackSuffix || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 8);
  if (ascii.length >= 3 && !isBuiltinPlaybookId(ascii)) {
    return suffix ? `${ascii}-${suffix}` : ascii;
  }
  const hash = createHash('sha256')
    .update(`${nameOrId}:${suffix || Date.now()}`)
    .digest('hex')
    .slice(0, 8);
  return ascii ? `pb-${ascii}-${hash}` : `custom-pb-${suffix || hash}`;
}

export function normalizeDeliveryMode(
  raw: unknown,
  fallback: DeckDeliveryMode = 'live-talk',
): DeckDeliveryMode {
  if (typeof raw === 'string' && VALID_DELIVERY_MODES.has(raw.trim() as DeckDeliveryMode)) {
    return raw.trim() as DeckDeliveryMode;
  }
  return fallback;
}

export function normalizeSlideChromeMode(raw: unknown): SlideChromeMode | undefined {
  if (typeof raw === 'string' && VALID_CHROME_MODES.has(raw.trim() as SlideChromeMode)) {
    return raw.trim() as SlideChromeMode;
  }
  return undefined;
}

export function normalizeSlideArchetype(raw: unknown): SlideArchetype | undefined {
  if (typeof raw === 'string' && VALID_SLIDE_ARCHETYPES.has(raw.trim() as SlideArchetype)) {
    return raw.trim() as SlideArchetype;
  }
  return undefined;
}

export function sanitizePlaybookMarkdown(raw: string): string {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim()
    .slice(0, MAX_PLAYBOOK_MD_CHARS);
}

function parsePlaybookDir(
  dir: string,
  expectedId: string,
  source: 'builtin' | 'custom',
): LoadedDeckPlaybook | null {
  const manifestPath = path.join(dir, 'manifest.json');
  const mdPath = path.join(dir, 'playbook.md');
  if (!existsSync(manifestPath) || !existsSync(mdPath)) return null;

  try {
    const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) return null;
    const obj = rawManifest as Record<string, unknown>;

    const id = typeof obj.id === 'string' ? obj.id.trim() : expectedId;
    if (!isSafePlaybookId(id) || id !== expectedId) return null;
    if (source === 'custom' && isBuiltinPlaybookId(id)) return null;

    const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 48) : '';
    const summary = typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 240) : '';
    if (!name || !summary) return null;

    const playbookMd = sanitizePlaybookMarkdown(readFileSync(mdPath, 'utf8'));
    if (!playbookMd) return null;

    const defaultDeliveryMode = normalizeDeliveryMode(obj.defaultDeliveryMode, 'live-talk');
    const defaultChromeMode = normalizeSlideChromeMode(obj.defaultChromeMode) ?? 'standard';
    const defaultProjectTitleFallback =
      (typeof obj.defaultProjectTitleFallback === 'string' && obj.defaultProjectTitleFallback.trim().slice(0, 32)) ||
      '专项演示文稿';
    const defaultChapterFallback =
      (typeof obj.defaultChapterFallback === 'string' && obj.defaultChapterFallback.trim().slice(0, 16)) ||
      '核心内容';

    const recommendedArchetypes: SlideArchetype[] = Array.isArray(obj.recommendedArchetypes)
      ? obj.recommendedArchetypes
          .map((a) => normalizeSlideArchetype(a))
          .filter((a): a is SlideArchetype => Boolean(a))
      : ['auto'];

    const rawPolicy =
      obj.copyPolicy && typeof obj.copyPolicy === 'object' && !Array.isArray(obj.copyPolicy)
        ? (obj.copyPolicy as Record<string, unknown>)
        : {};
    const titleMaxRaw = Number(rawPolicy.titleMaxChars);
    const copyPolicy: PlaybookCopyPolicy = {
      requireConclusion:
        typeof rawPolicy.requireConclusion === 'boolean'
          ? rawPolicy.requireConclusion
          : defaultChromeMode === 'standard',
      allowActionStepList: Boolean(rawPolicy.allowActionStepList),
      allowBreadcrumbArrows: Boolean(rawPolicy.allowBreadcrumbArrows),
      titleMaxChars:
        Number.isFinite(titleMaxRaw) && titleMaxRaw >= 8 && titleMaxRaw <= 36
          ? Math.round(titleMaxRaw)
          : 16,
    };

    const version = Number.isInteger(obj.version) && Number(obj.version) > 0 ? Number(obj.version) : 1;
    const triggerKeywords = Array.isArray(obj.triggerKeywords)
      ? obj.triggerKeywords
          .map((k) => String(k || '').trim().slice(0, 24))
          .filter((k) => k.length >= 2)
          .slice(0, 12)
      : undefined;
    const pairedStyleId =
      typeof obj.pairedStyleId === 'string' && /^[a-z0-9][a-z0-9_-]{1,56}$/i.test(obj.pairedStyleId.trim())
        ? obj.pairedStyleId.trim()
        : undefined;
    const createdAt = typeof obj.createdAt === 'string' && obj.createdAt.trim() ? obj.createdAt.trim() : undefined;
    const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt.trim() : undefined;
    const contentHash = createHash('sha256')
      .update(JSON.stringify({ id, version, defaultDeliveryMode, defaultChromeMode, copyPolicy, playbookMd }))
      .digest('hex')
      .slice(0, 12);

    return {
      id,
      version,
      name,
      summary,
      defaultDeliveryMode,
      defaultChromeMode,
      defaultProjectTitleFallback,
      defaultChapterFallback,
      recommendedArchetypes: recommendedArchetypes.length > 0 ? recommendedArchetypes : (['auto'] as SlideArchetype[]),
      copyPolicy,
      ...(triggerKeywords && triggerKeywords.length > 0 ? { triggerKeywords } : {}),
      ...(pairedStyleId ? { pairedStyleId } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      source,
      playbookMd,
      contentHash,
    };
  } catch {
    return null;
  }
}

function ensurePlaybookMap(): Map<string, LoadedDeckPlaybook> {
  if (cachedPlaybooks) return cachedPlaybooks;
  const map = new Map<string, LoadedDeckPlaybook>();

  const builtinRoot = path.join(pptStudioRoot(), 'playbooks');
  for (const id of BUILTIN_PLAYBOOK_IDS) {
    const loaded = parsePlaybookDir(path.join(builtinRoot, id), id, 'builtin');
    if (loaded) {
      map.set(id, loaded);
    }
  }
  if (!map.has(DEFAULT_PLAYBOOK_ID)) {
    map.set(DEFAULT_PLAYBOOK_ID, FALLBACK_SOLUTION_PLAYBOOK);
  }

  const cRoot = customPlaybooksRoot();
  if (cRoot && existsSync(cRoot)) {
    try {
      const entries = readdirSync(cRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && isSafePlaybookId(d.name) && !isBuiltinPlaybookId(d.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const loaded = parsePlaybookDir(path.join(cRoot, entry.name), entry.name, 'custom');
        if (loaded) {
          map.set(loaded.id, loaded);
        }
      }
    } catch {
      // Ignore unreadable custom playbooks directory
    }
  }

  cachedPlaybooks = map;
  return map;
}

export function listDeckPlaybooks(): LoadedDeckPlaybook[] {
  return [...ensurePlaybookMap().values()];
}

export function toPlaybookCatalogItem(pb: LoadedDeckPlaybook): DeckPlaybookCatalogItem {
  return {
    id: pb.id,
    version: pb.version,
    name: pb.name,
    summary: pb.summary,
    source: pb.source,
    defaultDeliveryMode: pb.defaultDeliveryMode,
    defaultChromeMode: pb.defaultChromeMode,
    defaultProjectTitleFallback: pb.defaultProjectTitleFallback,
    defaultChapterFallback: pb.defaultChapterFallback,
    recommendedArchetypes: [...pb.recommendedArchetypes],
    ...(pb.triggerKeywords?.length ? { triggerKeywords: [...pb.triggerKeywords] } : {}),
    ...(pb.pairedStyleId ? { pairedStyleId: pb.pairedStyleId } : {}),
    titleMaxChars: pb.copyPolicy.titleMaxChars,
    requireConclusion: pb.copyPolicy.requireConclusion,
    allowActionStepList: pb.copyPolicy.allowActionStepList,
    allowBreadcrumbArrows: pb.copyPolicy.allowBreadcrumbArrows,
    playbookMd: pb.playbookMd,
    ...(pb.createdAt ? { createdAt: pb.createdAt } : {}),
    ...(pb.updatedAt ? { updatedAt: pb.updatedAt } : {}),
  };
}

export function listDeckPlaybookCatalogItems(): DeckPlaybookCatalogItem[] {
  return listDeckPlaybooks().map(toPlaybookCatalogItem);
}

export function resolveCustomPlaybookDir(playbookId: string): string | null {
  const cRoot = customPlaybooksRoot();
  if (!cRoot) return null;
  const trimmed = String(playbookId || '').trim();
  if (!isSafePlaybookId(trimmed) || isBuiltinPlaybookId(trimmed)) return null;
  const dir = path.join(cRoot, trimmed);
  return existsSync(path.join(dir, 'manifest.json')) ? dir : null;
}

export function listDeckPlaybookIds(): DeckPlaybookId[] {
  return [...ensurePlaybookMap().keys()];
}

export function isValidPlaybookId(id: unknown): id is DeckPlaybookId {
  return typeof id === 'string' && isSafePlaybookId(id) && ensurePlaybookMap().has(id.trim());
}

export function resolveValidPlaybookId(raw: unknown): DeckPlaybookId | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!isSafePlaybookId(trimmed)) return null;
  return ensurePlaybookMap().has(trimmed) ? trimmed : null;
}

/**
 * Resolves a Playbook by ID; missing, legacy, or deleted custom IDs silently fall back
 * to `solution-pitch` so historical projects never break or auto-rebuild.
 */
export function getDeckPlaybook(playbookId?: unknown): LoadedDeckPlaybook {
  const map = ensurePlaybookMap();
  if (typeof playbookId === 'string' && isSafePlaybookId(playbookId.trim())) {
    const hit = map.get(playbookId.trim());
    if (hit) return hit;
  }
  return map.get(DEFAULT_PLAYBOOK_ID) ?? FALLBACK_SOLUTION_PLAYBOOK;
}

/**
 * Resolves the effective chrome mode for a content slide:
 * 1. Structural slides (`cover` / `toc` / `chapter` / `closing`) keep `'standard'`.
 * 2. Explicit `slideSpec.chromeMode` wins when valid.
 * 3. Empty `conclusion` automatically omits the bottom conclusion bar (`'no-conclusion'` or Playbook's `'compact'`).
 * 4. Otherwise falls back to `'standard'` when `conclusion` is present, or `playbook.defaultChromeMode`.
 */
export function resolveSlideChromeMode(
  slideSpec: Pick<StudioOutlineSlide, 'layoutId' | 'conclusion' | 'chromeMode' | 'archetype'>,
  playbook?: LoadedDeckPlaybook,
): SlideChromeMode {
  const lid = (slideSpec.layoutId || '').trim().toLowerCase();
  if (STRUCTURAL_LAYOUT_IDS.has(lid)) return 'standard';
  const explicit = normalizeSlideChromeMode(slideSpec.chromeMode);
  if (explicit) return explicit;

  const hasConclusion = Boolean((slideSpec.conclusion || '').trim());
  const pb = playbook ?? getDeckPlaybook(DEFAULT_PLAYBOOK_ID);
  if (!hasConclusion) {
    return pb.defaultChromeMode === 'compact' ? 'compact' : 'no-conclusion';
  }
  if (
    (slideSpec.archetype === 'ui-walkthrough' || slideSpec.archetype === 'hero-feature') &&
    !pb.copyPolicy.requireConclusion
  ) {
    return pb.defaultChromeMode === 'compact' ? 'compact' : 'no-conclusion';
  }
  return 'standard';
}

export function formatPlaybooksCatalogForAgent(): string {
  return listDeckPlaybooks()
    .map(
      (pb) =>
        `- \`${pb.id}\`（${pb.name}${pb.source === 'custom' ? ' · 自定义' : ''}）：${pb.summary}（默认交付 \`${pb.defaultDeliveryMode}\`，默认页框 \`${pb.defaultChromeMode}\`${
          pb.triggerKeywords?.length ? `，适用场景：${pb.triggerKeywords.slice(0, 5).join('/')}` : ''
        }）`,
    )
    .join('\n');
}
