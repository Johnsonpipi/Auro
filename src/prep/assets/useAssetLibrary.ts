import { tr, uiLocale } from '../../../electron/i18n';
import { useMemo } from 'react';
import type { AssetKind, AssetScope, AssetSummary, WikiSummary } from '../../../electron/types';
import { useAssetLibraryContext, type AssetLibraryContextValue } from './AssetLibraryContext';
import {
  ASSET_KIND_META,
  isAssetKindMatchTab,
  isLogoDarkSlot,
  type AssetKindTab,
} from './assetUrl';

/**
 * Scope filter values used in `AssetBrowser` / `AssetsPage`:
 *  - `'all'`: all accessible assets (global + all projects)
 *  - `'global'`: global assets only
 *  - `'project'`: all project-scoped assets (or current `activeWikiId` when combined with `activeWikiId`)
 *  - `'context'`: current project (`activeWikiId`) + global assets (ideal for Studio pickers & `@` mention)
 *  - `'wiki:<wikiId>'`: assets belonging to a specific project space
 */
export type AssetScopeFilter = 'all' | 'global' | 'project' | 'context' | `wiki:${string}`;

export interface UseAssetLibraryOptions {
  activeWikiId?: string | null;
  wikis?: WikiSummary[];
  kind?: AssetKindTab | AssetKind;
  scopeFilter?: AssetScopeFilter;
  lockScope?: { scope: AssetScope; wikiId?: string | null };
  tag?: string | null;
  query?: string;
}

export interface AssetBrandDefaults {
  light?: AssetSummary;
  dark?: AssetSummary;
  source: 'project' | 'global' | 'mixed' | 'none';
}

export interface UseAssetLibraryResult extends AssetLibraryContextValue {
  /** All assets ranked by wiki priority (current project → global default Logo → global frequent → rest). */
  rankedAssets: AssetSummary[];
  /** Assets filtered by scope / lockScope (before kind/tag/query), useful for tab & tag counts. */
  scopedAssets: AssetSummary[];
  /** Assets filtered by scope + kind + tag + query, sorted deterministically. */
  filteredAssets: AssetSummary[];
  /** Live counts for the 5 primary AssetKindTab segments within the current scope. */
  tabCounts: Record<AssetKindTab, number>;
  /** High-frequency tags sorted by frequency within the current scope & kind. */
  topTags: Array<{ tag: string; count: number }>;
  /** Effective brand default Logos resolved for `activeWikiId` (project overrides global per slot). */
  brandDefaults: AssetBrandDefaults;
  /** Map from wikiId to wiki display name (when `wikis` provided). */
  wikiNameMap: ReadonlyMap<string, string>;
}

function priorityTier(asset: AssetSummary, activeWikiId?: string | null): number {
  const inActiveProject = Boolean(activeWikiId && asset.scope === 'project' && asset.wikiId === activeWikiId);
  if (inActiveProject) {
    if (asset.kind === 'logo' && asset.isBrandDefault) return 0;
    return 1;
  }
  if (asset.scope === 'global') {
    if (asset.kind === 'logo' && asset.isBrandDefault) return 2;
    if ((asset.usageCount || 0) > 0) return 3;
    return 4;
  }
  // Other projects' assets
  return 5;
}

/**
 * Deterministic ranking by `wikiId`:
 *  1. Current project's default brand Logo
 *  2. Current project's assets (usageCount desc → updatedAt desc)
 *  3. Global default brand Logo
 *  4. Global frequently used assets (usageCount desc → lastUsedAt/updatedAt desc)
 *  5. Remaining global assets (updatedAt desc)
 *  6. Other project-scoped assets (usageCount desc → updatedAt desc)
 */
export function rankAssetsForWiki(
  assets: readonly AssetSummary[],
  activeWikiId?: string | null,
): AssetSummary[] {
  if (assets.length <= 1) return [...assets];
  return [...assets].sort((a, b) => {
    const tierDiff = priorityTier(a, activeWikiId) - priorityTier(b, activeWikiId);
    if (tierDiff !== 0) return tierDiff;

    const usageDiff = (b.usageCount || 0) - (a.usageCount || 0);
    if (usageDiff !== 0) return usageDiff;

    const aTime = b.lastUsedAt || b.updatedAt || '';
    const bTime = a.lastUsedAt || a.updatedAt || '';
    if (aTime !== bTime) return aTime.localeCompare(bTime);

    return a.name.localeCompare(b.name, uiLocale());
  });
}

/**
 * Client-side instant substring/token search matching name, originalFileName, tags,
 * user description, AI description, kind label, file extension, and project space name.
 */
export function matchesAssetQuery(
  asset: AssetSummary,
  rawQuery: string,
  wikiNameMap?: ReadonlyMap<string, string>,
): boolean {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) return true;
  const terms = trimmed.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;

  const kindMeta = ASSET_KIND_META[asset.kind];
  const projectName = asset.scope === 'project' && asset.wikiId ? wikiNameMap?.get(asset.wikiId) ?? '' : tr('全局');
  const haystack = [
    asset.name,
    asset.originalFileName,
    asset.description,
    asset.aiDescription ?? '',
    asset.aiDescriptionEn ?? '',
    asset.tags.join(' '),
    kindMeta?.label ?? '',
    kindMeta?.shortLabel ?? '',
    asset.ext,
    projectName,
    asset.isBrandDefault ? '默认 logo brand' : '',
    asset.svgTintable ? '单色 currentcolor svg' : '',
  ]
    .join(' ')
    .toLowerCase();

  return terms.every((t) => haystack.includes(t));
}

/**
 * Resolves effective light & dark default Logos for a given `wikiId`
 * (project default overrides global default per light/dark slot).
 */
export function resolveBrandDefaultsForWiki(
  assets: readonly AssetSummary[],
  wikiId?: string | null,
): AssetBrandDefaults {
  const findSlot = (dark: boolean): { asset?: AssetSummary; fromProject: boolean } => {
    if (wikiId) {
      const proj = assets.find(
        (a) =>
          a.kind === 'logo' &&
          a.isBrandDefault &&
          a.scope === 'project' &&
          a.wikiId === wikiId &&
          isLogoDarkSlot(a.logoVariant) === dark,
      );
      if (proj) return { asset: proj, fromProject: true };
    }
    const glob = assets.find(
      (a) =>
        a.kind === 'logo' &&
        a.isBrandDefault &&
        a.scope === 'global' &&
        isLogoDarkSlot(a.logoVariant) === dark,
    );
    return { asset: glob, fromProject: false };
  };

  const light = findSlot(false);
  const dark = findSlot(true);

  if (!light.asset && !dark.asset) {
    return { source: 'none' };
  }
  const hasProj = Boolean((light.asset && light.fromProject) || (dark.asset && dark.fromProject));
  const hasGlob = Boolean((light.asset && !light.fromProject) || (dark.asset && !dark.fromProject));
  const source: AssetBrandDefaults['source'] =
    hasProj && hasGlob ? 'mixed' : hasProj ? 'project' : 'global';

  return {
    light: light.asset,
    dark: dark.asset,
    source,
  };
}

export function useAssetLibrary(options?: UseAssetLibraryOptions): UseAssetLibraryResult {
  const ctx = useAssetLibraryContext();
  const activeWikiId = options?.lockScope?.scope === 'project'
    ? (options.lockScope.wikiId ?? options?.activeWikiId ?? null)
    : (options?.activeWikiId ?? null);
  const kind = options?.kind ?? 'all';
  const scopeFilter = options?.scopeFilter ?? 'all';
  const lockScope = options?.lockScope;
  const tag = options?.tag?.trim() || null;
  const query = options?.query ?? '';
  const wikis = options?.wikis;

  const wikiNameMap = useMemo<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    if (wikis) {
      for (const w of wikis) {
        map.set(w.id, w.name);
      }
    }
    return map;
  }, [wikis]);

  const rankedAssets = useMemo(
    () => rankAssetsForWiki(ctx.assets, activeWikiId),
    [ctx.assets, activeWikiId],
  );

  const scopedAssets = useMemo(() => {
    if (lockScope) {
      if (lockScope.scope === 'global') {
        return rankedAssets.filter((a) => a.scope === 'global');
      }
      const targetWiki = lockScope.wikiId ?? null;
      return rankedAssets.filter((a) => a.scope === 'project' && (a.wikiId ?? null) === targetWiki);
    }

    if (scopeFilter === 'global') {
      return rankedAssets.filter((a) => a.scope === 'global');
    }
    if (scopeFilter === 'project') {
      return rankedAssets.filter((a) => a.scope === 'project');
    }
    if (scopeFilter === 'context') {
      return rankedAssets.filter(
        (a) => a.scope === 'global' || (Boolean(activeWikiId) && a.scope === 'project' && a.wikiId === activeWikiId),
      );
    }
    if (scopeFilter.startsWith('wiki:')) {
      const targetWiki = scopeFilter.slice(5);
      return rankedAssets.filter((a) => a.scope === 'project' && a.wikiId === targetWiki);
    }
    return rankedAssets;
  }, [rankedAssets, lockScope, scopeFilter, activeWikiId]);

  const tabCounts = useMemo<Record<AssetKindTab, number>>(() => {
    const counts: Record<AssetKindTab, number> = {
      all: scopedAssets.length,
      logo: 0,
      icon: 0,
      product: 0,
      media: 0,
    };
    for (const a of scopedAssets) {
      if (a.kind === 'logo') counts.logo += 1;
      else if (a.kind === 'icon') counts.icon += 1;
      else if (a.kind === 'product') counts.product += 1;
      else counts.media += 1;
    }
    return counts;
  }, [scopedAssets]);

  const kindFilteredAssets = useMemo(() => {
    if (kind === 'all') return scopedAssets;
    return scopedAssets.filter((a) => isAssetKindMatchTab(a.kind, kind));
  }, [scopedAssets, kind]);

  const topTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const asset of kindFilteredAssets) {
      for (const t of asset.tags) {
        const clean = t.trim();
        if (!clean) continue;
        counts.set(clean, (counts.get(clean) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0], uiLocale())))
      .slice(0, 14)
      .map(([t, count]) => ({ tag: t, count }));
  }, [kindFilteredAssets, uiLocale()]);

  const filteredAssets = useMemo(() => {
    let list = kindFilteredAssets;
    if (tag) {
      const tagLower = tag.toLowerCase();
      list = list.filter((a) => a.tags.some((t) => t.toLowerCase() === tagLower));
    }
    if (query.trim()) {
      list = list.filter((a) => matchesAssetQuery(a, query, wikiNameMap));
    }
    return list;
  }, [kindFilteredAssets, tag, query, wikiNameMap]);

  const brandDefaults = useMemo(
    () => resolveBrandDefaultsForWiki(ctx.assets, activeWikiId),
    [ctx.assets, activeWikiId],
  );

  return {
    ...ctx,
    rankedAssets,
    scopedAssets,
    filteredAssets,
    tabCounts,
    topTags,
    brandDefaults,
    wikiNameMap,
  };
}
