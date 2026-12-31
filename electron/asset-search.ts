import { computeSvgTintable, isAssetVisibleForWiki } from './asset-store';
import {
  BUILTIN_ICON_CATEGORIES,
  getAllBuiltinIcons,
  isBuiltinIconId,
  searchBuiltinIcons,
  type BuiltinIconEntry,
} from './builtin-icons';
import { indexPassages } from './recall';
import type {
  AssetKind,
  AssetSearchHit,
  AssetSearchParams,
  AssetSearchResponse,
  LibraryAssetRecord,
} from './types';

export const DEFAULT_ASSET_SEARCH_LIMIT = 8;
export const MAX_ASSET_SEARCH_LIMIT = 14;
export const MAX_SEARCH_HIT_CHARS = 200;
export const MAX_SEARCH_RESPONSE_CHARS = 2799;

const WEIGHT_NAME = 3.0;
const WEIGHT_USER_TAGS = 2.8;
const WEIGHT_USER_DESCRIPTION = 2.4;
const WEIGHT_AI_TAGS = 1.8;
const WEIGHT_AI_SUMMARY = 1.5;
const WEIGHT_FILE_AND_VISION = 1.5;

const BOOST_ACTIVE_PROJECT = 1.5;
const BOOST_ORIENTATION = 1.2;
const BOOST_RECOMMENDED_BG = 1.2;
export const BOOST_CUSTOM_ICON = 1.6;

const BUILTIN_CATEGORY_LABELS = new Map<string, string>(
  BUILTIN_ICON_CATEGORIES.map((c) => [c.id, c.label]),
);

const KIND_LABELS: Record<AssetKind, string> = {
  logo: 'Logo',
  product: '产品素材',
  icon: '图标',
  photo: '实拍/照片',
  illustration: '插画',
};

const KIND_ORDER: AssetKind[] = ['logo', 'product', 'icon', 'photo', 'illustration'];

function expandCamelCaseText(raw: string): string {
  const str = String(raw || '').trim();
  if (!str) return '';
  const split = str
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-/.]+/g, ' ');
  return split === str ? str : `${str} ${split}`;
}

function sanitizeCompactText(raw: string): string {
  return String(raw || '')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|private|opt|etc)\/)[^\s"'<>]+/g, '')
    .replace(/\b(?:blobs|thumbs|ai-cache)\/[a-f0-9]{2}\/[a-f0-9]{16,}[^\s"'<>]*/gi, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return text.slice(0, 1);
  return `${text.slice(0, maxChars - 1)}…`;
}

function buildAiTagsCorpus(rec: LibraryAssetRecord): string {
  const tags = rec.aiMeta?.suggestedTags ?? [];
  return tags.length > 0 ? expandCamelCaseText(tags.join(' ')) : '';
}

function buildAiSummaryCorpus(rec: LibraryAssetRecord): string {
  const parts: string[] = [];
  if (rec.aiMeta?.summaryZh) parts.push(rec.aiMeta.summaryZh);
  if (rec.aiMeta?.summaryEn) parts.push(expandCamelCaseText(rec.aiMeta.summaryEn));
  if (rec.aiDescription && rec.aiDescription !== rec.aiMeta?.summaryZh) {
    parts.push(rec.aiDescription);
  }
  return parts.join(' ').trim();
}

function buildFileAndVisionCorpus(rec: LibraryAssetRecord): string {
  const parts: string[] = [];
  if (rec.originalFileName) {
    const stem = rec.originalFileName.replace(/\.(?:png|jpe?g|webp|gif|avif|svg)$/i, '');
    parts.push(expandCamelCaseText(stem));
  }
  const vs = rec.visionSummary;
  if (vs) {
    if (vs.screenTitle) parts.push(vs.screenTitle);
    if (vs.visibleControls?.length) parts.push(vs.visibleControls.join(' '));
    if (vs.suggestedStepHint) parts.push(vs.suggestedStepHint);
    if (vs.candidateRegions?.length) {
      parts.push(vs.candidateRegions.map((r) => r.label).join(' '));
    }
  }
  return parts.join(' ').trim();
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;

function scoreMultiFieldBm25(
  records: LibraryAssetRecord[],
  fields: ReadonlyArray<{ weight: number; extractor: (rec: LibraryAssetRecord) => string }>,
  query: string,
): Map<string, number> {
  const out = new Map<string, number>();
  if (records.length === 0 || !query.trim()) return out;

  const queryCounts = indexPassages([{ source: '__q', text: query }]).counts[0];
  const queryTerms = queryCounts ? [...queryCounts.keys()] : [];
  if (queryTerms.length === 0) return out;

  const fieldIndexes = fields.map((f) => {
    const idx = indexPassages(records.map((rec) => ({ source: rec.id, text: f.extractor(rec) })));
    let nonEmptyCount = 0;
    let totalLen = 0;
    for (const len of idx.lengths) {
      if (len > 0) {
        nonEmptyCount += 1;
        totalLen += len;
      }
    }
    const avgdl = nonEmptyCount > 0 ? totalLen / nonEmptyCount : 1;
    return { weight: f.weight, idx, avgdl };
  });

  // Shared document frequency (BM25F): one consistent IDF per query term across all fields,
  // and non-empty field avgdl so sparse user-edited fields are never penalized against dense AI fields.
  const nDocs = records.length;
  const termIdf = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (let i = 0; i < nDocs; i += 1) {
      if (fieldIndexes.some((fi) => fi.idx.counts[i].has(term))) {
        df += 1;
      }
    }
    if (df > 0) {
      termIdf.set(term, Math.log(1 + (nDocs - df + 0.5) / (df + 0.5)));
    }
  }
  if (termIdf.size === 0) return out;

  for (let i = 0; i < nDocs; i += 1) {
    let totalScore = 0;
    for (const { weight, idx, avgdl } of fieldIndexes) {
      const len = idx.lengths[i];
      if (len === 0) continue;
      const counts = idx.counts[i];
      let fieldScore = 0;
      for (const [term, idf] of termIdf) {
        const tf = counts.get(term);
        if (!tf) continue;
        fieldScore += (idf * tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * len) / avgdl));
      }
      if (fieldScore > 0) {
        totalScore += Number(fieldScore.toFixed(3)) * weight;
      }
    }
    if (totalScore > 0) {
      out.set(records[i].id, totalScore);
    }
  }

  return out;
}

function scoreFieldBm25(
  records: LibraryAssetRecord[],
  extractor: (rec: LibraryAssetRecord) => string,
  query: string,
): Map<string, number> {
  return scoreMultiFieldBm25(records, [{ weight: 1, extractor }], query);
}

function isProjectRecordForWiki(
  rec: LibraryAssetRecord,
  activeWikiId?: string | null,
): boolean {
  if (rec.scope !== 'project') return false;
  if (activeWikiId === undefined) return true;
  return Boolean(activeWikiId && rec.wikiId === activeWikiId);
}

function compareBrowsePriority(
  a: LibraryAssetRecord,
  b: LibraryAssetRecord,
  activeWikiId: string | null | undefined,
  orientation?: AssetSearchParams['orientation'],
  recommendedBg?: AssetSearchParams['recommendedBg'],
): number {
  const projA = isProjectRecordForWiki(a, activeWikiId) ? 1 : 0;
  const projB = isProjectRecordForWiki(b, activeWikiId) ? 1 : 0;
  if (projB !== projA) return projB - projA;

  const brandA = a.isBrandDefault ? 1 : 0;
  const brandB = b.isBrandDefault ? 1 : 0;
  if (brandB !== brandA) return brandB - brandA;

  if ((orientation && orientation !== 'any') || (recommendedBg && recommendedBg !== 'any')) {
    const attrScore = (rec: LibraryAssetRecord) => {
      let s = 0;
      if (orientation && orientation !== 'any' && rec.pixelMeta?.orientation === orientation) s += 1;
      if (recommendedBg && recommendedBg !== 'any' && rec.pixelMeta?.recommendedBg === recommendedBg) s += 1;
      return s;
    };
    const diff = attrScore(b) - attrScore(a);
    if (diff !== 0) return diff;
  }

  const usageDiff = (b.usageCount || 0) - (a.usageCount || 0);
  if (usageDiff !== 0) return usageDiff;

  const updDiff = (b.updatedAt || '').localeCompare(a.updatedAt || '');
  if (updDiff !== 0) return updDiff;

  return a.id.localeCompare(b.id);
}

function toCompactSearchHit(rec: LibraryAssetRecord, maxChars = MAX_SEARCH_HIT_CHARS): AssetSearchHit {
  const safeName = truncateText(sanitizeCompactText(rec.name) || rec.id, 24);
  const svgTintable = computeSvgTintable(rec);
  const hasUiRegions = Boolean(rec.visionSummary?.candidateRegions && rec.visionSummary.candidateRegions.length > 0);
  const size =
    rec.width && rec.height && rec.width > 0 && rec.height > 0
      ? `${rec.width}x${rec.height}`
      : undefined;
  const rawRatio =
    rec.aspectRatio && rec.aspectRatio > 0
      ? rec.aspectRatio
      : rec.width && rec.height && rec.height > 0
        ? rec.width / rec.height
        : undefined;
  const ratio = rawRatio !== undefined ? Number(rawRatio.toFixed(2)) : undefined;
  const bg = rec.pixelMeta?.backgroundType;
  const recommendedBg =
    rec.pixelMeta?.recommendedBg && rec.pixelMeta.recommendedBg !== 'any'
      ? rec.pixelMeta.recommendedBg
      : undefined;

  const cleanTags: string[] = [];
  const seenTagKeys = new Set<string>();
  for (const rawTag of [...(rec.tags ?? []), ...(rec.aiMeta?.suggestedTags ?? [])]) {
    const cleaned = truncateText(sanitizeCompactText(rawTag), 10);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seenTagKeys.has(key)) continue;
    seenTagKeys.add(key);
    cleanTags.push(cleaned);
    if (cleanTags.length >= 3) break;
  }

  const rawSummary = sanitizeCompactText(
    rec.description ||
      rec.aiMeta?.summaryZh ||
      rec.aiMeta?.summaryEn ||
      rec.aiDescription ||
      rec.visionSummary?.screenTitle ||
      '',
  );

  const hit: AssetSearchHit = {
    assetId: rec.id,
    name: safeName,
    kind: rec.kind,
    scope: rec.scope,
    ...(size ? { size } : {}),
    ...(ratio !== undefined ? { ratio } : {}),
    ...(bg ? { bg } : {}),
    ...(recommendedBg ? { recommendedBg } : {}),
    ...(svgTintable ? { svgTintable: true } : {}),
    ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
    ...(rawSummary ? { summary: truncateText(rawSummary, 32) } : {}),
    ...(hasUiRegions ? { hasUiRegions: true } : {}),
  };

  return enforceCompactHitCeiling(hit, maxChars);
}

function enforceCompactHitCeiling(hit: AssetSearchHit, maxChars: number): AssetSearchHit {
  // Enforce strict per-hit serialized char limit (<= 200 chars)
  const len = () => JSON.stringify(hit).length;
  if (len() <= maxChars) return hit;

  if (hit.summary) {
    const excess = len() - maxChars;
    const targetLen = hit.summary.length - excess;
    if (targetLen >= 4) {
      hit.summary = truncateText(hit.summary, targetLen);
    } else {
      delete hit.summary;
    }
  }
  if (len() <= maxChars) return hit;

  while (hit.tags && hit.tags.length > 0 && len() > maxChars) {
    hit.tags = hit.tags.slice(0, -1);
    if (hit.tags.length === 0) delete hit.tags;
  }
  if (len() <= maxChars) return hit;

  if (hit.ratio !== undefined && hit.size) {
    delete hit.ratio;
  }
  if (len() <= maxChars) return hit;

  if (hit.bg === 'mixed') {
    delete hit.bg;
  }
  if (len() <= maxChars) return hit;

  if (hit.recommendedBg !== undefined) {
    delete hit.recommendedBg;
  }
  if (len() <= maxChars) return hit;

  if (hit.bg !== undefined) {
    delete hit.bg;
  }
  if (len() <= maxChars) return hit;

  if (hit.size !== undefined) {
    delete hit.size;
  }
  if (len() <= maxChars) return hit;

  if (hit.name.length > 2) {
    const excess = len() - maxChars;
    hit.name = truncateText(hit.name, Math.max(2, hit.name.length - excess));
  }
  return hit;
}

function toCompactBuiltinIconHit(
  entry: BuiltinIconEntry,
  maxChars = MAX_SEARCH_HIT_CHARS,
): AssetSearchHit {
  const safeName = truncateText(sanitizeCompactText(entry.name) || entry.id, 24);
  const cleanTags = (entry.tags ?? [])
    .map((t) => truncateText(sanitizeCompactText(t), 10))
    .filter(Boolean)
    .slice(0, 3);
  const catLabel = BUILTIN_CATEGORY_LABELS.get(entry.category) || entry.category;
  const rawSummary = sanitizeCompactText(`${catLabel} · ${entry.nameEn}`);

  const hit: AssetSearchHit = {
    assetId: entry.id,
    name: safeName,
    kind: 'icon',
    scope: 'builtin',
    svgTintable: true,
    ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
    ...(rawSummary ? { summary: truncateText(rawSummary, 32) } : {}),
  };

  return enforceCompactHitCeiling(hit, maxChars);
}

type RankedSearchItem =
  | { kind: 'custom'; rec: LibraryAssetRecord }
  | { kind: 'builtin'; entry: BuiltinIconEntry };

/**
 * Zero-dependency local multi-field weighted BM25 search + zero-query browse over Asset Library records
 * and optional offline bundled RemixIcon vector subset (`builtin:ri-*`).
 * Enforces User-Wins weights, custom-icon 1.6x priority over built-in icons, visibility scope isolation,
 * <=200 chars/hit, and <2800 chars total JSON response.
 */
export function searchAssetLibrary(
  records: LibraryAssetRecord[],
  params: AssetSearchParams = {},
  activeWikiId?: string | null,
): AssetSearchResponse {
  const query = typeof params.query === 'string' ? params.query.trim() : '';
  const scopeFilter = params.scope ?? 'auto';
  const kindFilter = params.kind && params.kind !== 'all' ? params.kind : undefined;
  const orientation = params.orientation ?? 'any';
  const recommendedBg = params.recommendedBg ?? 'any';
  const includeBuiltinIcons =
    typeof params.includeBuiltinIcons === 'boolean'
      ? params.includeBuiltinIcons && (!kindFilter || kindFilter === 'icon')
      : kindFilter === 'icon' && scopeFilter !== 'project';

  const rawLimit = typeof params.limit === 'number' && Number.isFinite(params.limit)
    ? Math.floor(params.limit)
    : DEFAULT_ASSET_SEARCH_LIMIT;
  const limit = Math.max(1, Math.min(MAX_ASSET_SEARCH_LIMIT, rawLimit));
  const rawOffset = typeof params.offset === 'number' && Number.isFinite(params.offset)
    ? Math.floor(params.offset)
    : 0;
  const offset = Math.max(0, rawOffset);

  // 1. Visibility & hard scope/kind filtering
  const candidates = (records ?? []).filter((rec) => {
    if (!isAssetVisibleForWiki(rec, activeWikiId)) return false;
    if (scopeFilter === 'project' && rec.scope !== 'project') return false;
    if (scopeFilter === 'global' && rec.scope !== 'global') return false;
    if (kindFilter && rec.kind !== kindFilter) return false;
    return true;
  });

  let ranked: RankedSearchItem[];
  const mode: 'search' | 'browse' = query ? 'search' : 'browse';

  if (!query) {
    // Zero-query browse mode: custom assets (project-scoped -> brand default -> attr -> usageCount -> updatedAt),
    // followed by curated offline built-in icons when enabled.
    const customSorted = [...candidates]
      .sort((a, b) => compareBrowsePriority(a, b, activeWikiId, orientation, recommendedBg))
      .map((rec): RankedSearchItem => ({ kind: 'custom', rec }));

    if (includeBuiltinIcons) {
      const allBuiltin = getAllBuiltinIcons();
      const builtinItems = searchBuiltinIcons('', { limit: allBuiltin.length }).map(
        (hit): RankedSearchItem => ({ kind: 'builtin', entry: hit.entry }),
      );
      ranked = [...customSorted, ...builtinItems];
    } else {
      ranked = customSorted;
    }
  } else {
    const expandedQuery = expandCamelCaseText(query);
    const bm25Scores = scoreMultiFieldBm25(
      candidates,
      [
        { weight: WEIGHT_NAME, extractor: (r) => expandCamelCaseText(r.name) },
        { weight: WEIGHT_USER_TAGS, extractor: (r) => r.tags.join(' ') },
        { weight: WEIGHT_USER_DESCRIPTION, extractor: (r) => r.description || '' },
        { weight: WEIGHT_AI_TAGS, extractor: buildAiTagsCorpus },
        { weight: WEIGHT_AI_SUMMARY, extractor: buildAiSummaryCorpus },
        { weight: WEIGHT_FILE_AND_VISION, extractor: buildFileAndVisionCorpus },
      ],
      expandedQuery,
    );

    const queryLower = query.toLowerCase();
    const queryBuiltinExactId = queryLower.startsWith('builtin:')
      ? queryLower
      : queryLower.startsWith('ri-')
        ? `builtin:${queryLower}`
        : '';

    const customScored: Array<{
      rec: LibraryAssetRecord;
      baseScore: number;
      boostedScore: number;
      isExactId: boolean;
    }> = [];

    for (const rec of candidates) {
      const baseScore = bm25Scores.get(rec.id) ?? 0;

      const isExactId = rec.id.toLowerCase() === queryLower;
      if (baseScore <= 0 && !isExactId) continue;

      let boostedScore = baseScore;
      if (activeWikiId && rec.scope === 'project' && rec.wikiId === activeWikiId) {
        boostedScore *= BOOST_ACTIVE_PROJECT;
      }
      if (orientation !== 'any' && rec.pixelMeta?.orientation === orientation) {
        boostedScore *= BOOST_ORIENTATION;
      }
      if (recommendedBg !== 'any' && rec.pixelMeta?.recommendedBg === recommendedBg) {
        boostedScore *= BOOST_RECOMMENDED_BG;
      }

      customScored.push({ rec, baseScore, boostedScore, isExactId });
    }

    if (!includeBuiltinIcons) {
      customScored.sort((a, b) => {
        const sa = a.boostedScore + (a.isExactId ? 10 : 0);
        const sb = b.boostedScore + (b.isExactId ? 10 : 0);
        if (sb !== sa) return sb - sa;
        return compareBrowsePriority(a.rec, b.rec, activeWikiId, orientation, recommendedBg);
      });
      ranked = customScored.map((e): RankedSearchItem => ({ kind: 'custom', rec: e.rec }));
    } else {
      const allBuiltin = getAllBuiltinIcons();
      const builtinHits = searchBuiltinIcons(query, { limit: allBuiltin.length });

      // Align small custom corpora with the 293-icon built-in corpus IDF scale before applying
      // BOOST_CUSTOM_ICON (1.6x), guaranteeing user custom icons always outrank built-in icons
      // on same-term lexical hits while preserving relative ordering within each pool.
      let maxCustomBase = 0;
      for (const c of customScored) {
        if (c.baseScore > maxCustomBase) maxCustomBase = c.baseScore;
      }

      const builtinNormalized = builtinHits.map((hit, builtinOrder) => {
        const isExactId =
          hit.entry.id === queryLower || (Boolean(queryBuiltinExactId) && hit.entry.id === queryBuiltinExactId);
        // Strip searchBuiltinIcons' +12 exact-ID bonus from the BM25 scale estimate
        const bm25Score = isExactId ? Math.max(0.001, hit.score - 12) : hit.score;
        return { entry: hit.entry, bm25Score, isExactId, builtinOrder };
      });

      let maxBuiltinBm25 = 0;
      for (const b of builtinNormalized) {
        if (b.bm25Score > maxBuiltinBm25) maxBuiltinBm25 = b.bm25Score;
      }

      const corpusScale =
        maxCustomBase > 0 && maxBuiltinBm25 > 0 ? Math.max(1, maxBuiltinBm25 / maxCustomBase) : 1;

      type MergedScored =
        | { kind: 'custom'; rec: LibraryAssetRecord; mergedScore: number }
        | { kind: 'builtin'; entry: BuiltinIconEntry; mergedScore: number; builtinOrder: number };

      const merged: MergedScored[] = [
        ...customScored.map((c): MergedScored => ({
          kind: 'custom',
          rec: c.rec,
          mergedScore: c.boostedScore * corpusScale * BOOST_CUSTOM_ICON + (c.isExactId ? 100 : 0),
        })),
        ...builtinNormalized.map((b): MergedScored => ({
          kind: 'builtin',
          entry: b.entry,
          mergedScore: b.bm25Score + (b.isExactId ? 100 : 0),
          builtinOrder: b.builtinOrder,
        })),
      ];

      merged.sort((a, b) => {
        if (b.mergedScore !== a.mergedScore) return b.mergedScore - a.mergedScore;
        if (a.kind !== b.kind) return a.kind === 'custom' ? -1 : 1;
        if (a.kind === 'custom' && b.kind === 'custom') {
          return compareBrowsePriority(a.rec, b.rec, activeWikiId, orientation, recommendedBg);
        }
        if (a.kind === 'builtin' && b.kind === 'builtin') {
          return a.builtinOrder - b.builtinOrder;
        }
        return 0;
      });

      ranked = merged.map((item): RankedSearchItem =>
        item.kind === 'custom'
          ? { kind: 'custom', rec: item.rec }
          : { kind: 'builtin', entry: item.entry },
      );
    }
  }

  const totalMatched = ranked.length;
  const pageItems = ranked.slice(offset, offset + limit);
  const hits = pageItems.map((item) =>
    item.kind === 'custom'
      ? toCompactSearchHit(item.rec, MAX_SEARCH_HIT_CHARS)
      : toCompactBuiltinIconHit(item.entry, MAX_SEARCH_HIT_CHARS),
  );

  const response: AssetSearchResponse = {
    ok: true,
    query: truncateText(sanitizeCompactText(query), 80),
    mode,
    totalMatched,
    returned: hits.length,
    offset,
    hasMore: offset + hits.length < totalMatched,
    hits,
  };

  // Hard ceiling: < 2800 chars serialized JSON (well below antigravity-cli 3400 char MCP ceiling)
  while (response.hits.length > 0 && JSON.stringify(response).length >= 2800) {
    response.hits.pop();
    response.returned = response.hits.length;
    response.hasMore = offset + response.hits.length < totalMatched;
    response.truncated = true;
  }

  return response;
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function commonPrefixLen(a: string, b: string): number {
  const lim = Math.min(a.length, b.length);
  let i = 0;
  while (i < lim && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function findClosestBuiltinIconIds(invalidId: string, limit: number): string[] {
  if (limit <= 0) return [];
  const all = getAllBuiltinIcons();
  if (all.length === 0) return [];

  const cleanInvalid = String(invalidId || '').trim().toLowerCase();
  const strippedInvalid = cleanInvalid
    .replace(/^asset:\/\//i, '')
    .replace(/^builtin:/i, '')
    .replace(/^ri-/i, '')
    .replace(/-(?:line|fill)$/i, '');
  const semanticQuery = expandCamelCaseText(strippedInvalid.replace(/[_-]+/g, ' '));

  const bm25Scores = new Map<string, number>();
  if (semanticQuery) {
    for (const hit of searchBuiltinIcons(semanticQuery, { limit: all.length })) {
      bm25Scores.set(hit.entry.id, hit.score);
    }
  }

  const targetCompare = cleanInvalid.startsWith('builtin:') ? cleanInvalid : `builtin:ri-${strippedInvalid}`;
  const prefixBaseLen = 'builtin:ri-'.length;

  const ranked = all.map((entry, idx) => {
    const idLower = entry.id.toLowerCase();
    const maxLen = Math.max(targetCompare.length, idLower.length, 1);
    const editDist = levenshteinDistance(targetCompare, idLower);
    const editSim = Math.max(0, 1 - editDist / maxLen);
    const prefix = commonPrefixLen(targetCompare, idLower);
    const prefixBonus =
      prefix > prefixBaseLen
        ? ((prefix - prefixBaseLen) / Math.max(1, idLower.length - prefixBaseLen)) * 3.0
        : 0;
    const semanticScore = (bm25Scores.get(entry.id) ?? 0) * 1.2;
    const score = editSim * 4.0 + prefixBonus + semanticScore;
    return { id: entry.id, score, idx };
  });

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.idx - b.idx;
  });

  return ranked.slice(0, limit).map((item) => item.id);
}

/**
 * Finds the closest real asset IDs when an LLM hallucinates or typos an `assetId`.
 * Combines Levenshtein/prefix similarity on IDs with BM25 matching on name/tags/filename,
 * and supplements real `builtin:ri-*` IDs when `invalidId` targets `builtin:` or no close
 * custom asset exists.
 */
export function findClosestAssetIds(
  invalidId: string,
  visibleRecords: LibraryAssetRecord[],
  limit = 3,
): string[] {
  if (limit <= 0) return [];
  const cleanInvalid = String(invalidId || '').trim().toLowerCase();

  if (cleanInvalid.startsWith('builtin:') || isBuiltinIconId(cleanInvalid)) {
    return findClosestBuiltinIconIds(cleanInvalid, limit);
  }

  if (!visibleRecords || visibleRecords.length === 0) {
    return findClosestBuiltinIconIds(cleanInvalid, limit);
  }

  const semanticQuery = expandCamelCaseText(
    cleanInvalid.replace(/^asset:\/\//i, '').replace(/^ast_/, '').replace(/[_-]+/g, ' '),
  );

  const bm25Scores = semanticQuery
    ? scoreFieldBm25(
        visibleRecords,
        (rec) =>
          [
            expandCamelCaseText(rec.name),
            rec.tags.join(' '),
            buildAiTagsCorpus(rec),
            expandCamelCaseText(rec.originalFileName),
            rec.kind,
          ].join(' '),
        semanticQuery,
      )
    : new Map<string, number>();

  let maxEditSim = 0;
  const ranked = visibleRecords.map((rec) => {
    const idLower = rec.id.toLowerCase();
    const maxLen = Math.max(cleanInvalid.length, idLower.length, 1);
    const editDist = levenshteinDistance(cleanInvalid, idLower);
    const editSim = Math.max(0, 1 - editDist / maxLen);
    if (editSim > maxEditSim) maxEditSim = editSim;
    const prefix = commonPrefixLen(cleanInvalid, idLower);
    const prefixBonus = prefix > 4 ? ((prefix - 4) / Math.max(1, idLower.length - 4)) * 2.5 : 0;
    const semanticScore = (bm25Scores.get(rec.id) ?? 0) * 1.5;
    const score = editSim * 4.0 + prefixBonus + semanticScore;
    return { rec, score };
  });

  if (!cleanInvalid.startsWith('ast_') && bm25Scores.size === 0 && maxEditSim < 0.45) {
    return findClosestBuiltinIconIds(cleanInvalid, limit);
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const usageDiff = (b.rec.usageCount || 0) - (a.rec.usageCount || 0);
    if (usageDiff !== 0) return usageDiff;
    const updDiff = (b.rec.updatedAt || '').localeCompare(a.rec.updatedAt || '');
    if (updDiff !== 0) return updDiff;
    return a.rec.id.localeCompare(b.rec.id);
  });

  const customIds = ranked.slice(0, limit).map((item) => item.rec.id);
  if (customIds.length < limit) {
    const extras = findClosestBuiltinIconIds(cleanInvalid, limit - customIds.length);
    for (const extra of extras) {
      if (!customIds.includes(extra)) customIds.push(extra);
    }
  }
  return customIds.slice(0, limit);
}

/**
 * 0ms local BM25 pre-recall of candidate icons for a single slide (`title` + `pointsMarkdown`).
 * Prioritizes user custom icons and automatically backfills remaining slots up to `limit` with
 * high-relevance offline `builtin:ri-*` RemixIcon entries.
 * Outputs compact line summaries without physical paths or raw SVG markup.
 */
export function preRecallCandidateIconsForSlide(
  title: string,
  pointsMarkdown: string,
  visibleRecords: LibraryAssetRecord[],
  limit = 6,
  activeWikiId?: string | null,
): string {
  const safeLimit = Math.max(1, Math.min(12, Math.floor(limit || 6)));
  const icons = (visibleRecords ?? []).filter((rec) => {
    if (rec.kind !== 'icon') return false;
    if (activeWikiId !== undefined && !isAssetVisibleForWiki(rec, activeWikiId)) return false;
    return true;
  });

  const query = expandCamelCaseText(`${title || ''}\n${pointsMarkdown || ''}`);
  let selectedCustom: LibraryAssetRecord[] = [];
  let selectedBuiltin: BuiltinIconEntry[] = [];

  if (query.trim()) {
    if (icons.length > 0) {
      const iconScores = scoreMultiFieldBm25(
        icons,
        [
          { weight: WEIGHT_NAME, extractor: (r) => expandCamelCaseText(r.name) },
          { weight: WEIGHT_USER_TAGS, extractor: (r) => r.tags.join(' ') },
          { weight: WEIGHT_USER_DESCRIPTION, extractor: (r) => r.description || '' },
          { weight: WEIGHT_AI_TAGS, extractor: buildAiTagsCorpus },
          { weight: WEIGHT_AI_SUMMARY, extractor: buildAiSummaryCorpus },
          { weight: WEIGHT_FILE_AND_VISION, extractor: buildFileAndVisionCorpus },
        ],
        query,
      );

      const scored = icons
        .map((rec) => {
          let score = iconScores.get(rec.id) ?? 0;
          if (score > 0 && isProjectRecordForWiki(rec, activeWikiId)) {
            score *= BOOST_ACTIVE_PROJECT;
          }
          return { rec, score };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return compareBrowsePriority(a.rec, b.rec, activeWikiId);
        });

      selectedCustom = scored.slice(0, safeLimit).map((s) => s.rec);
    }

    const remaining = safeLimit - selectedCustom.length;
    if (remaining > 0) {
      selectedBuiltin = searchBuiltinIcons(query, { limit: remaining }).map((h) => h.entry);
    }

    // Fallback when slide wording had zero lexical overlap with both custom and built-in icons
    if (selectedCustom.length === 0 && selectedBuiltin.length === 0) {
      if (icons.length > 0) {
        selectedCustom = [...icons]
          .sort((a, b) => compareBrowsePriority(a, b, activeWikiId))
          .slice(0, Math.min(safeLimit, 4));
      }
      const rem = safeLimit - selectedCustom.length;
      if (rem > 0) {
        selectedBuiltin = searchBuiltinIcons('', { limit: rem }).map((h) => h.entry);
      }
    }
  } else {
    if (icons.length > 0) {
      selectedCustom = [...icons]
        .sort((a, b) => compareBrowsePriority(a, b, activeWikiId))
        .slice(0, Math.min(safeLimit, icons.length));
    }
    const rem = safeLimit - selectedCustom.length;
    if (rem > 0) {
      selectedBuiltin = searchBuiltinIcons('', { limit: rem }).map((h) => h.entry);
    }
  }

  const lines: string[] = [];

  for (const rec of selectedCustom) {
    const name = truncateText(sanitizeCompactText(rec.name) || rec.id, 22);
    const modeLabel = computeSvgTintable(rec)
      ? '单色矢量'
      : rec.ext === 'svg'
        ? '多色SVG'
        : '位图';
    const scopeLabel = rec.scope === 'project' ? '项目' : '全局';
    const tags = [...(rec.tags ?? []), ...(rec.aiMeta?.suggestedTags ?? [])]
      .map((t) => truncateText(sanitizeCompactText(t), 10))
      .filter(Boolean)
      .filter((t, i, arr) => arr.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i)
      .slice(0, 3)
      .join('/');
    const note = truncateText(
      sanitizeCompactText(
        rec.description || rec.aiMeta?.summaryZh || rec.aiMeta?.summaryEn || rec.aiDescription || '',
      ),
      28,
    );
    const meta = [modeLabel, scopeLabel, tags].filter(Boolean).join('·');
    lines.push(`- \`${rec.id}\` ${name} [${meta}]${note ? `：${note}` : ''}`);
  }

  for (const entry of selectedBuiltin) {
    const name = truncateText(sanitizeCompactText(entry.name) || entry.id, 22);
    const tags = (entry.tags ?? [])
      .map((t) => truncateText(sanitizeCompactText(t), 10))
      .filter(Boolean)
      .slice(0, 3)
      .join('/');
    const meta = ['单色矢量', '内置', tags].filter(Boolean).join('·');
    lines.push(`- \`${entry.id}\` ${name} [${meta}]`);
  }

  return lines.join('\n');
}

function formatKindBreakdown(records: LibraryAssetRecord[]): string {
  const counts = new Map<AssetKind, number>();
  for (const rec of records) {
    counts.set(rec.kind, (counts.get(rec.kind) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const k of KIND_ORDER) {
    const n = counts.get(k) ?? 0;
    if (n > 0) parts.push(`${KIND_LABELS[k]} ${n}`);
  }
  return parts.join(' / ');
}

/**
 * Lightweight (~90 tokens) dynamic library summary + Top 12 frequent tags.
 * MUST ONLY be placed into `dynamicSuffix`, NEVER into `staticPrefix` (preserves KV cache & CLI session reuse).
 */
export function formatDynamicAssetLibrarySummary(
  visibleRecords: LibraryAssetRecord[],
  activeWikiId?: string | null,
): string {
  const filtered = (visibleRecords ?? []).filter((rec) =>
    activeWikiId === undefined ? true : isAssetVisibleForWiki(rec, activeWikiId),
  );
  if (filtered.length === 0) return '';

  const projectRecs = filtered.filter((rec) => isProjectRecordForWiki(rec, activeWikiId));
  const globalRecs = filtered.filter((rec) => rec.scope === 'global');

  const segments: string[] = [];
  if (projectRecs.length > 0) {
    const breakdown = formatKindBreakdown(projectRecs);
    segments.push(`当前项目专属 ${projectRecs.length} 项${breakdown ? `（${breakdown}）` : ''}`);
  }
  if (globalRecs.length > 0) {
    const breakdown = formatKindBreakdown(globalRecs);
    segments.push(`全局库 ${globalRecs.length} 项${breakdown ? `（${breakdown}）` : ''}`);
  }

  // Top 12 frequent tags (case-insensitive dedup, count desc, project-tag priority tie-break)
  const tagStats = new Map<string, { display: string; count: number; fromProject: boolean }>();
  for (const rec of filtered) {
    const fromProject = isProjectRecordForWiki(rec, activeWikiId);
    for (const rawTag of rec.tags ?? []) {
      const cleaned = truncateText(sanitizeCompactText(rawTag), 16);
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      const existing = tagStats.get(key);
      if (existing) {
        existing.count += 1;
        if (fromProject) existing.fromProject = true;
      } else {
        tagStats.set(key, { display: cleaned, count: 1, fromProject });
      }
    }
  }

  const topTags = [...tagStats.values()]
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (a.fromProject !== b.fromProject) return a.fromProject ? -1 : 1;
      return a.display.localeCompare(b.display);
    })
    .slice(0, 12)
    .map((t) => t.display);

  const tagClause = topTags.length > 0 ? `；高频标签：${topTags.join('、')}` : '';
  return `可用资源库：${segments.join('；')}${tagClause}。涉及品牌 Logo、产品截图或自定义图标时请调用 search_asset_library 按需检索。`;
}
