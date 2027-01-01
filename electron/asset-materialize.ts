import { tr } from './i18n';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import { findClosestAssetIds } from './asset-search';
import {
  assetBlobAbsPath,
  buildNormalizedInlineSvg,
  computeSvgTintable,
  isAssetVisibleForWiki,
  isSafeAssetId,
  readAssetAiCacheVisionSummary,
} from './asset-store';
import {
  buildBuiltinIconInlineSvg,
  getBuiltinIconById,
  isBuiltinIconId,
  type BuiltinIconEntry,
} from './builtin-icons';
import { getXmlLocalName } from './ppt-styles';
import { llmApiKey, llmSettings, studioAgentSettings } from './settings';
import {
  inspectUploadedMediaBatch,
  readImageDimensionsFromBuffer,
  sampleImageBufferForVision,
  type InspectUploadedMediaBatchResult,
  type VisionAnalyzerFn,
} from './studio-media-inspect';
import type {
  AssetInlineSvgResult,
  AssetInspectItem,
  AssetInspectParams,
  AssetInspectResult,
  IconColorMode,
  LibraryAssetRecord,
  StudioAgentEngine,
  StudioMediaVisionSummary,
  StudioProject,
  StudioReplaceSlideIconTarget,
} from './types';

export const MAX_INSPECT_LIBRARY_ASSETS = 4;
export const ASSET_URI_RE = /^asset:\/\/(ast_[a-f0-9]{12})(?:[?#].*)?$/i;

const SAFE_MULTIMODAL_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const SVG_DRAWABLE_GEOM_TAGS = new Set([
  'path',
  'circle',
  'rect',
  'line',
  'polygon',
  'polyline',
  'ellipse',
  'text',
  'image',
]);

export function parseAssetUri(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  const match = ASSET_URI_RE.exec(trimmed);
  if (!match) return null;
  const id = match[1].toLowerCase();
  return isSafeAssetId(id) ? id : null;
}

function isAstElement(node: DefaultTreeAdapterTypes.Node): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node;
}

function getAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const target = name.toLowerCase();
  return el.attrs?.find((a) => a.name.toLowerCase() === target)?.value;
}

function setAttr(el: DefaultTreeAdapterTypes.Element, name: string, value: string): void {
  const target = name.toLowerCase();
  const found = el.attrs?.find((a) => a.name.toLowerCase() === target);
  if (found) {
    found.value = value;
  } else {
    el.attrs = [...(el.attrs ?? []), { name, value }];
  }
}

function removeAttr(el: DefaultTreeAdapterTypes.Element, name: string): void {
  const target = name.toLowerCase();
  el.attrs = (el.attrs ?? []).filter((a) => a.name.toLowerCase() !== target);
}

function svgHasDrawableGeometry(el: DefaultTreeAdapterTypes.Element): boolean {
  for (const child of el.childNodes ?? []) {
    if (!isAstElement(child)) continue;
    const local = getXmlLocalName(child.tagName.toLowerCase());
    if (local === 'defs' || local === 'title' || local === 'desc' || local === 'metadata') {
      continue;
    }
    if (SVG_DRAWABLE_GEOM_TAGS.has(local)) return true;
    if (svgHasDrawableGeometry(child)) return true;
  }
  return false;
}

function ensureStyleProperty(styleStr: string, prop: string, value: string): string {
  const clean = styleStr.trim();
  const propRe = new RegExp(`(?:^|;)\\s*${prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`, 'i');
  if (propRe.test(clean)) return clean;
  if (!clean) return `${prop}:${value};`;
  return clean.endsWith(';') ? `${clean}${prop}:${value};` : `${clean};${prop}:${value};`;
}

function normalizeCssLengthAttr(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return `${trimmed}px`;
  if (/^\d+(?:\.\d+)?(?:px|em|rem|%)$/i.test(trimmed)) return trimmed;
  return null;
}

interface PreservedIconAuthorAttrs {
  style: string;
  width?: string;
  height?: string;
  className?: string;
  id?: string;
  dataLabel?: string;
  dataRole?: string;
}

function extractPreservedIconAuthorAttrs(el: DefaultTreeAdapterTypes.Element): PreservedIconAuthorAttrs {
  return {
    style: (getAttr(el, 'style') || '').trim(),
    width: getAttr(el, 'width'),
    height: getAttr(el, 'height'),
    className: getAttr(el, 'class'),
    id: getAttr(el, 'id'),
    dataLabel: getAttr(el, 'data-label'),
    dataRole: getAttr(el, 'data-role'),
  };
}

function buildExpandedInlineSvgNode(
  assetId: string,
  svgResult: AssetInlineSvgResult,
  author: PreservedIconAuthorAttrs,
  fallbackViewBox?: string,
): DefaultTreeAdapterTypes.Element | null {
  const frag = parseFragment(svgResult.svg);
  const svgEl = frag.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element =>
      isAstElement(n) && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
  );
  if (!svgEl) return null;

  const viewBox = getAttr(svgEl, 'viewBox') || svgResult.viewBox || fallbackViewBox || '0 0 24 24';
  setAttr(svgEl, 'viewBox', viewBox);
  setAttr(svgEl, 'data-studio-icon', assetId);
  setAttr(svgEl, 'data-studio-icon-applied', assetId);
  setAttr(svgEl, 'data-asset-id', assetId);
  setAttr(svgEl, 'aria-hidden', 'true');

  if (author.style) {
    setAttr(svgEl, 'style', author.style);
  } else {
    removeAttr(svgEl, 'style');
  }

  // Carry explicit width/height attributes when author didn't already set them inside inline style
  const hasWidthInStyle = /(?:^|;)\s*width\s*:/i.test(author.style);
  const hasHeightInStyle = /(?:^|;)\s*height\s*:/i.test(author.style);
  if (author.width && !hasWidthInStyle) {
    setAttr(svgEl, 'width', author.width);
  } else {
    removeAttr(svgEl, 'width');
  }
  if (author.height && !hasHeightInStyle) {
    setAttr(svgEl, 'height', author.height);
  } else {
    removeAttr(svgEl, 'height');
  }

  if (author.className) setAttr(svgEl, 'class', author.className);
  if (author.id) setAttr(svgEl, 'id', author.id);
  if (author.dataLabel) setAttr(svgEl, 'data-label', author.dataLabel);
  if (author.dataRole) setAttr(svgEl, 'data-role', author.dataRole);

  return svgEl;
}

function buildExpandedBuiltinIconSvgNode(
  entry: BuiltinIconEntry,
  author: PreservedIconAuthorAttrs,
): DefaultTreeAdapterTypes.Element | null {
  const svgHtml = buildBuiltinIconInlineSvg(entry, {
    style: author.style || undefined,
    className: author.className || undefined,
  });
  const frag = parseFragment(svgHtml);
  const svgEl = frag.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element =>
      isAstElement(n) && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
  );
  if (!svgEl) return null;

  // Carry explicit width/height attributes when author didn't already set them inside inline style
  const hasWidthInStyle = /(?:^|;)\s*width\s*:/i.test(author.style);
  const hasHeightInStyle = /(?:^|;)\s*height\s*:/i.test(author.style);
  if (author.width && !hasWidthInStyle) {
    setAttr(svgEl, 'width', author.width);
  }
  if (author.height && !hasHeightInStyle) {
    setAttr(svgEl, 'height', author.height);
  }

  if (author.id) setAttr(svgEl, 'id', author.id);
  if (author.dataLabel) setAttr(svgEl, 'data-label', author.dataLabel);
  if (author.dataRole) setAttr(svgEl, 'data-role', author.dataRole);

  return svgEl;
}

function buildExpandedIconImgNode(
  assetId: string,
  assetRelPath: string,
  author: PreservedIconAuthorAttrs,
): DefaultTreeAdapterTypes.Element {
  const frag = parseFragment('<img>');
  const imgEl = frag.childNodes.find(isAstElement)!;

  let style = author.style;
  const wCss = normalizeCssLengthAttr(author.width);
  const hCss = normalizeCssLengthAttr(author.height);
  if (wCss) style = ensureStyleProperty(style, 'width', wCss);
  if (hCss) style = ensureStyleProperty(style, 'height', hCss);
  style = ensureStyleProperty(style, 'object-fit', 'contain');

  setAttr(imgEl, 'data-studio-icon', assetId);
  setAttr(imgEl, 'data-studio-icon-applied', assetId);
  setAttr(imgEl, 'data-asset-id', assetId);
  setAttr(imgEl, 'src', assetRelPath);
  if (style) setAttr(imgEl, 'style', style);
  setAttr(imgEl, 'alt', '');

  if (author.className) setAttr(imgEl, 'class', author.className);
  if (author.id) setAttr(imgEl, 'id', author.id);
  if (author.dataLabel) setAttr(imgEl, 'data-label', author.dataLabel);
  if (author.dataRole) setAttr(imgEl, 'data-role', author.dataRole);

  return imgEl;
}

function replaceChildNode(
  parent: DefaultTreeAdapterTypes.ParentNode,
  oldNode: DefaultTreeAdapterTypes.Element,
  newNode: DefaultTreeAdapterTypes.Element | null,
): void {
  const idx = parent.childNodes.indexOf(oldNode);
  if (idx < 0) return;
  if (newNode) {
    newNode.parentNode = parent;
    parent.childNodes.splice(idx, 1, newNode);
  } else {
    parent.childNodes.splice(idx, 1);
  }
}

export interface AssetMaterializeCallbacks {
  /** Copy-on-Use materializer callback (e.g. StudioService.materializeLibraryAssetToProject). */
  materializeAsset: (assetId: string) => Promise<{
    assetRelPath: string;
    asset: LibraryAssetRecord;
  } | null>;
  /** Inline SVG loader for tintable monochrome icons (e.g. AssetLibraryService.getInlineSvg). */
  getInlineSvg?: (
    assetId: string,
    opts?: { colorMode?: IconColorMode; stripDimensions?: boolean },
  ) => Promise<AssetInlineSvgResult | null>;
}

export interface AssetMaterializeContext extends AssetMaterializeCallbacks {
  visibleRecords: LibraryAssetRecord[];
  activeWikiId?: string | null;
  mode: 'strict' | 'lenient';
}

export interface InvalidAssetRefInfo {
  assetId: string;
  usage: 'asset-uri' | 'studio-icon';
  reason: 'not-found' | 'out-of-scope' | 'invalid-format' | 'materialize-failed';
  suggestions: string[];
}

export interface ResolveSlideAssetsResult {
  html: string;
  materializedAssetIds: string[];
  inlinedIconIds: string[];
  preservedIconIds: string[];
  invalidAssetIds: InvalidAssetRefInfo[];
  warnings: string[];
  changed: boolean;
}

async function defaultGetInlineSvgFromRecord(
  record: LibraryAssetRecord,
  opts?: { colorMode?: IconColorMode; stripDimensions?: boolean },
): Promise<AssetInlineSvgResult | null> {
  if (record.ext !== 'svg') return null;
  const blobPath = assetBlobAbsPath(record.sha256, 'svg');
  if (!existsSync(blobPath)) return null;
  const rawSvg = await readFile(blobPath, 'utf8');
  const colorMode = opts?.colorMode ?? record.iconColorMode;
  const built = buildNormalizedInlineSvg(rawSvg, {
    colorMode,
    stripDimensions: opts?.stripDimensions,
  });
  return {
    svg: built.svg,
    viewBox: built.viewBox ?? record.svgMeta?.viewBox,
    isMonochrome: built.svgMeta.isMonochrome,
    isSimpleVector: built.svgMeta.isSimpleVector,
    svgTintable: computeSvgTintable({
      ext: 'svg',
      iconColorMode: colorMode,
      svgMeta: built.svgMeta,
    }),
  };
}

async function expandIconReplacementNode(
  targetAsset: LibraryAssetRecord,
  author: PreservedIconAuthorAttrs,
  callbacks: AssetMaterializeCallbacks,
): Promise<{ node: DefaultTreeAdapterTypes.Element; kind: 'inline-svg' | 'img' } | null> {
  if (computeSvgTintable(targetAsset)) {
    const inlineSvg = callbacks.getInlineSvg
      ? await callbacks.getInlineSvg(targetAsset.id, { colorMode: 'monochrome', stripDimensions: true })
      : await defaultGetInlineSvgFromRecord(targetAsset, { colorMode: 'monochrome', stripDimensions: true });
    if (inlineSvg && inlineSvg.svgTintable) {
      const svgNode = buildExpandedInlineSvgNode(
        targetAsset.id,
        inlineSvg,
        author,
        targetAsset.svgMeta?.viewBox,
      );
      if (svgNode) {
        return { node: svgNode, kind: 'inline-svg' };
      }
    }
  }

  const mat = await callbacks.materializeAsset(targetAsset.id);
  if (!mat) return null;
  const imgNode = buildExpandedIconImgNode(targetAsset.id, mat.assetRelPath, author);
  return { node: imgNode, kind: 'img' };
}

interface PendingAssetUriOp {
  kind: 'asset-uri';
  el: DefaultTreeAdapterTypes.Element;
  rawSrc: string;
  parsedId: string | null;
}

interface PendingIconOp {
  kind: 'studio-icon';
  el: DefaultTreeAdapterTypes.Element;
  parent: DefaultTreeAdapterTypes.ParentNode;
  rawIconId: string;
}

/**
 * Deterministic author-time resolver & materializer for `asset://<id>` URIs and `data-studio-icon` nodes.
 *
 * Dual-attribute fingerprint rule for `data-studio-icon`:
 * - `<svg data-studio-icon="X" data-studio-icon-applied="X">` with child drawable geometry ->
 *   100% preserved untouched without consulting the library (guarantees library deletion never breaks slides).
 * - `<img data-studio-icon="X" data-studio-icon-applied="X" src="assets/...">` ->
 *   100% preserved untouched without consulting the library.
 * - `<span data-studio-icon="X">`, empty `<svg data-studio-icon="X">`, or `data-studio-icon !== data-studio-icon-applied` ->
 *   validated & expanded from library (inline tintable `<svg>` or materialized `<img>`) and fingerprinted.
 */
export async function resolveAndMaterializeSlideAssets(
  html: string,
  ctx: AssetMaterializeContext,
): Promise<ResolveSlideAssetsResult> {
  if (!html || (!/asset:\/\//i.test(html) && !/data-studio-icon/i.test(html))) {
    return {
      html,
      materializedAssetIds: [],
      inlinedIconIds: [],
      preservedIconIds: [],
      invalidAssetIds: [],
      warnings: [],
      changed: false,
    };
  }

  const allRecords = ctx.visibleRecords ?? [];
  const allById = new Map<string, LibraryAssetRecord>();
  const visibleById = new Map<string, LibraryAssetRecord>();
  const visibleList: LibraryAssetRecord[] = [];

  for (const rec of allRecords) {
    allById.set(rec.id, rec);
    if (ctx.activeWikiId === undefined || isAssetVisibleForWiki(rec, ctx.activeWikiId)) {
      visibleById.set(rec.id, rec);
      visibleList.push(rec);
    }
  }

  const frag = parseFragment(html);
  const ops: Array<PendingAssetUriOp | PendingIconOp> = [];
  const preservedIconIds: string[] = [];

  const collectOps = (parent: DefaultTreeAdapterTypes.ParentNode): void => {
    for (const child of parent.childNodes ?? []) {
      if (!isAstElement(child)) continue;
      const tag = getXmlLocalName(child.tagName.toLowerCase());

      // Check data-studio-icon first
      const rawIconId = getAttr(child, 'data-studio-icon')?.trim();
      if (rawIconId) {
        const appliedId = getAttr(child, 'data-studio-icon-applied')?.trim();
        const isPreservedSvg =
          tag === 'svg' &&
          appliedId === rawIconId &&
          svgHasDrawableGeometry(child);
        const rawImgSrc = tag === 'img' ? (getAttr(child, 'src') || '').trim() : '';
        const isPreservedImg =
          tag === 'img' &&
          appliedId === rawIconId &&
          Boolean(rawImgSrc) &&
          !/^asset:\/\//i.test(rawImgSrc);

        if (isPreservedSvg || isPreservedImg) {
          preservedIconIds.push(rawIconId);
          // Do not descend into preserved SVG icon geometry
          continue;
        }

        if (tag === 'span' || tag === 'svg' || tag === 'img') {
          ops.push({ kind: 'studio-icon', el: child, parent, rawIconId });
          // Replaced as a whole; no need to descend into its inner placeholder nodes
          continue;
        }
      }

      // Check src="asset://..."
      const rawSrc = getAttr(child, 'src')?.trim();
      if (rawSrc && /^asset:\/\//i.test(rawSrc)) {
        ops.push({
          kind: 'asset-uri',
          el: child,
          rawSrc,
          parsedId: parseAssetUri(rawSrc),
        });
      }

      collectOps(child);
      if ('content' in child && child.content) {
        collectOps(child.content);
      }
    }
  };

  collectOps(frag);

  if (ops.length === 0) {
    return {
      html,
      materializedAssetIds: [],
      inlinedIconIds: [],
      preservedIconIds: [...new Set(preservedIconIds)],
      invalidAssetIds: [],
      warnings: [],
      changed: false,
    };
  }

  const invalidAssetIds: InvalidAssetRefInfo[] = [];
  const invalidSeen = new Set<string>();
  const recordInvalid = (
    assetId: string,
    usage: 'asset-uri' | 'studio-icon',
    reason: InvalidAssetRefInfo['reason'],
  ) => {
    const key = `${usage}:${assetId}:${reason}`;
    if (invalidSeen.has(key)) return;
    invalidSeen.add(key);
    invalidAssetIds.push({
      assetId,
      usage,
      reason,
      suggestions: findClosestAssetIds(assetId, visibleList, 3),
    });
  };

  // Validate all referenced IDs first so strict mode never leaves partial disk side effects
  const validatedOps: Array<{
    op: PendingAssetUriOp | PendingIconOp;
    record: LibraryAssetRecord | null;
    builtin: BuiltinIconEntry | null;
    rawId: string;
  }> = [];

  for (const op of ops) {
    if (op.kind === 'asset-uri') {
      const rawId = op.parsedId ?? op.rawSrc.replace(/^asset:\/\//i, '').split(/[?#]/)[0];
      if (!op.parsedId) {
        recordInvalid(rawId || op.rawSrc, 'asset-uri', 'invalid-format');
        validatedOps.push({ op, record: null, builtin: null, rawId: rawId || op.rawSrc });
        continue;
      }
      const rec = visibleById.get(op.parsedId);
      if (!rec) {
        recordInvalid(op.parsedId, 'asset-uri', allById.has(op.parsedId) ? 'out-of-scope' : 'not-found');
        validatedOps.push({ op, record: null, builtin: null, rawId: op.parsedId });
        continue;
      }
      validatedOps.push({ op, record: rec, builtin: null, rawId: rec.id });
    } else {
      const rawId = op.rawIconId;
      if (isBuiltinIconId(rawId)) {
        const entry = getBuiltinIconById(rawId);
        if (!entry) {
          recordInvalid(rawId, 'studio-icon', 'not-found');
          validatedOps.push({ op, record: null, builtin: null, rawId });
          continue;
        }
        validatedOps.push({ op, record: null, builtin: entry, rawId: entry.id });
        continue;
      }
      if (!isSafeAssetId(rawId)) {
        recordInvalid(rawId, 'studio-icon', 'invalid-format');
        validatedOps.push({ op, record: null, builtin: null, rawId });
        continue;
      }
      const rec = visibleById.get(rawId);
      if (!rec) {
        recordInvalid(rawId, 'studio-icon', allById.has(rawId) ? 'out-of-scope' : 'not-found');
        validatedOps.push({ op, record: null, builtin: null, rawId });
        continue;
      }
      validatedOps.push({ op, record: rec, builtin: null, rawId: rec.id });
    }
  }

  if (ctx.mode === 'strict' && invalidAssetIds.length > 0) {
    return {
      html,
      materializedAssetIds: [],
      inlinedIconIds: [],
      preservedIconIds: [...new Set(preservedIconIds)],
      invalidAssetIds,
      warnings: [],
      changed: false,
    };
  }

  // Deduplicate materialization calls within a single slide pass
  const materializedCache = new Map<
    string,
    Promise<{ assetRelPath: string; asset: LibraryAssetRecord } | null>
  >();
  const cachedMaterialize = (assetId: string) => {
    let p = materializedCache.get(assetId);
    if (!p) {
      p = ctx.materializeAsset(assetId);
      materializedCache.set(assetId, p);
    }
    return p;
  };

  const materializedAssetIds: string[] = [];
  const inlinedIconIds: string[] = [];
  const warnings: string[] = [];
  let changed = false;

  for (const { op, record, builtin, rawId } of validatedOps) {
    if (op.kind === 'asset-uri') {
      if (!record) {
        // Lenient degradation: strip invalid asset:// src so <image-slot> degrades to an empty placeholder
        removeAttr(op.el, 'src');
        if (getAttr(op.el, 'data-asset-id') === rawId) {
          removeAttr(op.el, 'data-asset-id');
        }
        warnings.push(tr('已移除无效或无权访问的资源引用 asset://{0}（已降级为空占位槽）', rawId));
        changed = true;
        continue;
      }

      const mat = await cachedMaterialize(record.id);
      if (!mat) {
        recordInvalid(record.id, 'asset-uri', 'materialize-failed');
        if (ctx.mode === 'lenient') {
          removeAttr(op.el, 'src');
          warnings.push(tr('资源 {0}（{1}）物化失败，已降级为空占位槽', record.id, record.name));
          changed = true;
        }
        continue;
      }

      setAttr(op.el, 'src', mat.assetRelPath);
      setAttr(op.el, 'data-asset-id', record.id);
      setAttr(op.el, 'data-source', 'user');
      if (op.el.tagName.toLowerCase() === 'image-slot' && (mat.asset.hasAlpha || mat.asset.ext === 'svg')) {
        setAttr(op.el, 'transparent', '');
      }
      materializedAssetIds.push(record.id);
      changed = true;
      continue;
    }

    // data-studio-icon expansion (offline built-in RemixIcon OR user custom library asset)
    if (builtin) {
      const author = extractPreservedIconAuthorAttrs(op.el);
      const svgNode = buildExpandedBuiltinIconSvgNode(builtin, author);
      if (!svgNode) {
        recordInvalid(builtin.id, 'studio-icon', 'materialize-failed');
        if (ctx.mode === 'lenient') {
          replaceChildNode(op.parent, op.el, null);
          warnings.push(tr('内置图标 {0}（{1}）展开失败，已移除空占位', builtin.id, builtin.name));
          changed = true;
        }
        continue;
      }
      replaceChildNode(op.parent, op.el, svgNode);
      inlinedIconIds.push(builtin.id);
      changed = true;
      continue;
    }

    if (!record) {
      // Lenient degradation: strip unresolved icon placeholder node
      replaceChildNode(op.parent, op.el, null);
      warnings.push(
        rawId.toLowerCase().startsWith('builtin:')
          ? tr('已移除不存在或无效的内置图标引用 data-studio-icon="{0}"', rawId)
          : tr('已移除无效或无权访问的图标引用 data-studio-icon="{0}"', rawId),
      );
      changed = true;
      continue;
    }

    const author = extractPreservedIconAuthorAttrs(op.el);
    const expanded = await expandIconReplacementNode(record, author, {
      materializeAsset: cachedMaterialize,
      getInlineSvg: ctx.getInlineSvg,
    });
    if (!expanded) {
      recordInvalid(record.id, 'studio-icon', 'materialize-failed');
      if (ctx.mode === 'lenient') {
        replaceChildNode(op.parent, op.el, null);
        warnings.push(tr('图标 {0}（{1}）展开失败，已移除空占位', record.id, record.name));
        changed = true;
      }
      continue;
    }

    replaceChildNode(op.parent, op.el, expanded.node);
    if (expanded.kind === 'inline-svg') {
      inlinedIconIds.push(record.id);
    } else {
      materializedAssetIds.push(record.id);
    }
    changed = true;
  }

  if (ctx.mode === 'strict' && invalidAssetIds.length > 0) {
    return {
      html,
      materializedAssetIds: [],
      inlinedIconIds: [],
      preservedIconIds: [...new Set(preservedIconIds)],
      invalidAssetIds,
      warnings,
      changed: false,
    };
  }

  return {
    html: changed ? serialize(frag) : html,
    materializedAssetIds: [...new Set(materializedAssetIds)],
    inlinedIconIds: [...new Set(inlinedIconIds)],
    preservedIconIds: [...new Set(preservedIconIds)],
    invalidAssetIds,
    warnings,
    changed,
  };
}

// ── Zero-LLM in-place slide icon replacement ──────────────────────────────────

export type ReplaceSlideIconSelector = string | number[] | StudioReplaceSlideIconTarget;

export interface ReplaceSlideIconContext extends AssetMaterializeCallbacks {}

function parseElementPath(raw: number[] | string | undefined): number[] | null {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    if (raw.every((n) => Number.isInteger(n) && n >= 0)) return raw;
    return null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\[/, '').replace(/\]$/, '').trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[\s,/.]+/).filter(Boolean);
  if (parts.length === 0 || !parts.every((p) => /^\d+$/.test(p))) return null;
  return parts.map((p) => Number(p));
}

function locateElementByIndexPath(
  sectionEl: DefaultTreeAdapterTypes.Element,
  pathIndices: number[],
): DefaultTreeAdapterTypes.Element | null {
  let cur: DefaultTreeAdapterTypes.Element | undefined = sectionEl;
  for (const idx of pathIndices) {
    const kids: DefaultTreeAdapterTypes.Element[] = (cur.childNodes ?? []).filter(
      (n): n is DefaultTreeAdapterTypes.Element =>
        isAstElement(n) && !['style', 'script'].includes(n.tagName.toLowerCase()),
    );
    cur = kids[idx];
    if (!cur) return null;
  }
  return cur;
}

function findEnclosingIconElement(
  el: DefaultTreeAdapterTypes.Element,
): DefaultTreeAdapterTypes.Element | null {
  let cur: DefaultTreeAdapterTypes.Node | null = el;
  while (cur && isAstElement(cur)) {
    const tag = getXmlLocalName(cur.tagName.toLowerCase());
    if (tag === 'svg') return cur;
    if ((tag === 'span' || tag === 'img') && (getAttr(cur, 'data-studio-icon') || getAttr(cur, 'data-asset-id'))) {
      return cur;
    }
    cur = cur.parentNode ?? null;
  }
  return null;
}

function findFirstMatchingIconElement(
  container: DefaultTreeAdapterTypes.ParentNode,
  predicate: (el: DefaultTreeAdapterTypes.Element) => boolean,
): DefaultTreeAdapterTypes.Element | null {
  for (const child of container.childNodes ?? []) {
    if (!isAstElement(child)) continue;
    if (predicate(child)) return child;
    const hit = findFirstMatchingIconElement(child, predicate);
    if (hit) return hit;
  }
  return null;
}

export type ReplaceSlideIconTargetAsset = LibraryAssetRecord | BuiltinIconEntry;

function isBuiltinIconEntry(target: unknown): target is BuiltinIconEntry {
  if (!target || typeof target !== 'object') return false;
  const rec = target as Record<string, unknown>;
  return (
    typeof rec.id === 'string' &&
    isBuiltinIconId(rec.id) &&
    typeof rec.d === 'string' &&
    typeof rec.viewBox === 'string'
  );
}

/**
 * Deterministic zero-LLM in-place replacement of a slide icon (`data-studio-icon` or `<svg>` targeted
 * by `elementPath` / `iconId` / `assetId`). Supports both user `LibraryAssetRecord` and offline
 * `BuiltinIconEntry`. Preserves original size & color inline `style` and updates the dual-attribute
 * fingerprint (`data-studio-icon` + `data-studio-icon-applied`, plus `data-asset-id` for library records).
 */
export async function replaceSlideIconInHtml(
  sectionHtml: string,
  elementPathOrIconId: ReplaceSlideIconSelector,
  targetAsset: ReplaceSlideIconTargetAsset,
  ctx?: ReplaceSlideIconContext,
): Promise<string> {
  if (!sectionHtml || !sectionHtml.trim()) {
    throw new Error(tr('页面内容为空，无法替换图标'));
  }
  const isBuiltinTarget = isBuiltinIconEntry(targetAsset);
  if (!isBuiltinTarget && (!targetAsset || !isSafeAssetId(targetAsset.id))) {
    throw new Error(tr('无效的目标资源库图标'));
  }

  let elementPath: number[] | null = null;
  let iconId: string | undefined;
  let assetId: string | undefined;

  if (Array.isArray(elementPathOrIconId)) {
    elementPath = parseElementPath(elementPathOrIconId);
  } else if (typeof elementPathOrIconId === 'string') {
    const parsedPath = parseElementPath(elementPathOrIconId);
    if (parsedPath) {
      elementPath = parsedPath;
    } else {
      iconId = elementPathOrIconId.trim();
    }
  } else if (elementPathOrIconId && typeof elementPathOrIconId === 'object') {
    elementPath = parseElementPath(elementPathOrIconId.elementPath);
    if (typeof elementPathOrIconId.iconId === 'string' && elementPathOrIconId.iconId.trim()) {
      iconId = elementPathOrIconId.iconId.trim();
    }
    if (typeof elementPathOrIconId.assetId === 'string' && elementPathOrIconId.assetId.trim()) {
      assetId = elementPathOrIconId.assetId.trim();
    }
  }

  const frag = parseFragment(sectionHtml);
  const sectionEl =
    frag.childNodes.find(
      (n): n is DefaultTreeAdapterTypes.Element =>
        isAstElement(n) && n.tagName.toLowerCase() === 'section',
    ) ?? null;

  let targetEl: DefaultTreeAdapterTypes.Element | null = null;

  if (elementPath && elementPath.length > 0) {
    if (!sectionEl) {
      throw new Error(tr('页面缺少有效 <section> 根节点，无法按元素路径定位图标'));
    }
    const located = locateElementByIndexPath(sectionEl, elementPath);
    if (!located) {
      throw new Error(tr('选中的图标元素位置已变化，请重新在画布上点选'));
    }
    targetEl = findEnclosingIconElement(located);
    if (!targetEl) {
      throw new Error(tr('选中的元素不是可替换的图标节点'));
    }
    if (iconId) {
      const existingIconId = getAttr(targetEl, 'data-studio-icon')?.trim();
      if (existingIconId && existingIconId !== iconId) {
        throw new Error(tr('选中的图标已发生变化，请重新在画布上点选'));
      }
    }
  } else if (iconId) {
    targetEl = findFirstMatchingIconElement(
      sectionEl ?? frag,
      (el) => getAttr(el, 'data-studio-icon')?.trim() === iconId,
    );
    if (!targetEl) {
      targetEl = findFirstMatchingIconElement(
        sectionEl ?? frag,
        (el) => getAttr(el, 'data-asset-id')?.trim() === iconId,
      );
    }
  } else if (assetId) {
    targetEl = findFirstMatchingIconElement(
      sectionEl ?? frag,
      (el) => {
        const tag = getXmlLocalName(el.tagName.toLowerCase());
        return (
          (tag === 'svg' || tag === 'img' || tag === 'span') &&
          getAttr(el, 'data-asset-id')?.trim() === assetId
        );
      },
    );
  }

  if (!targetEl || !targetEl.parentNode) {
    throw new Error(tr('未在当前页找到可替换的目标图标节点'));
  }

  const author = extractPreservedIconAuthorAttrs(targetEl);
  if (isBuiltinTarget) {
    const svgNode = buildExpandedBuiltinIconSvgNode(targetAsset, author);
    if (!svgNode) {
      throw new Error(tr('无法加载内置图标「{0}」的渲染数据', targetAsset.name));
    }
    replaceChildNode(targetEl.parentNode, targetEl, svgNode);
    return serialize(frag);
  }

  if (!ctx) {
    throw new Error(tr('缺少资源库图标物化上下文'));
  }
  const expanded = await expandIconReplacementNode(targetAsset, author, ctx);
  if (!expanded) {
    throw new Error(tr('无法加载目标图标「{0}」的渲染数据', targetAsset.name));
  }

  replaceChildNode(targetEl.parentNode, targetEl, expanded.node);
  return serialize(frag);
}

// ── On-demand Asset Inspection (single-flight + zero image/svg+xml leakage) ───

interface SingleFlightVisionOutcome {
  visionSummary?: StudioMediaVisionSummary;
  visionUnavailable?: boolean;
  visionUnavailableReason?: string;
}

const inFlightVisionBySha256 = new Map<string, Promise<SingleFlightVisionOutcome>>();

export function clearInspectLibraryInFlightForTests(): void {
  inFlightVisionBySha256.clear();
}

export interface InspectLibraryAssetsContext {
  visibleRecords: LibraryAssetRecord[];
  activeWikiId?: string | null;
  engine?: StudioAgentEngine;
  visionEnabled?: boolean;
  hasBuiltinApiKey?: boolean;
  visionAnalyzer?: VisionAnalyzerFn;
  inspectMediaBatchFn?: typeof inspectUploadedMediaBatch;
  resolveBlobPath?: (record: LibraryAssetRecord) => string | null;
  loadCachedVisionSummary?: (sha256: string) => Promise<StudioMediaVisionSummary | null>;
  cacheVisionSummary?: (sha256: string, summary: StudioMediaVisionSummary) => Promise<unknown>;
  signal?: AbortSignal;
}

function isSafeMultimodalMime(
  mime: string,
): mime is 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' {
  return SAFE_MULTIMODAL_IMAGE_MIMES.has(mime);
}

function sampleRasterForMultimodal(
  buf: Buffer,
  record: LibraryAssetRecord,
): { mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'; data: string } | null {
  if (record.ext === 'svg' || record.mime === 'image/svg+xml') {
    return null;
  }
  const sampled = sampleImageBufferForVision(buf, record.originalFileName || `asset.${record.ext}`);
  if (!sampled.frame) return null;
  if (!isSafeMultimodalMime(sampled.frame.mimeType)) return null;

  // Guard AVIF: if nativeImage wasn't active, sampleImageBufferForVision falls back to raw AVIF bytes
  // with an inferred 'image/jpeg' MIME. Verify actual decoded buffer magic bytes before attaching.
  if (record.ext === 'avif') {
    const outBuf = Buffer.from(sampled.frame.base64, 'base64');
    const dims = readImageDimensionsFromBuffer(outBuf);
    if (!dims || !isSafeMultimodalMime(dims.mimeType)) {
      return null;
    }
    return { mimeType: dims.mimeType, data: sampled.frame.base64 };
  }

  return { mimeType: sampled.frame.mimeType, data: sampled.frame.base64 };
}

function runSingleFlightVision(
  sha256: string,
  task: () => Promise<SingleFlightVisionOutcome>,
): Promise<SingleFlightVisionOutcome> {
  const existing = inFlightVisionBySha256.get(sha256);
  if (existing) return existing;

  const promise = task();
  inFlightVisionBySha256.set(sha256, promise);
  void promise.finally(() => {
    if (inFlightVisionBySha256.get(sha256) === promise) {
      inFlightVisionBySha256.delete(sha256);
    }
  });
  return promise;
}

/**
 * Inspects up to 4 visible Asset Library items on demand:
 * - Single-flight Promise deduplication per `sha256` (`contentHash`) prevents duplicate Vision calls & write races
 * - NEVER emits `image/svg+xml` into `inlineImages` (Claude/OpenAI/Gemini multimodal APIs reject SVG)
 * - When `extractUiRegions: true` on builtin Vision with cache miss, delegates to `inspectUploadedMediaBatch`
 *   in an isolated temp deck dir and persists `visionSummary` back into the global asset cache.
 */
export async function inspectLibraryAssets(
  params: AssetInspectParams,
  ctx: InspectLibraryAssetsContext,
): Promise<AssetInspectResult> {
  const rawIds = Array.isArray(params?.assetIds)
    ? [...new Set(params.assetIds.map((id) => String(id || '').trim()).filter(Boolean))].slice(
        0,
        MAX_INSPECT_LIBRARY_ASSETS,
      )
    : [];

  if (rawIds.length === 0) {
    return {
      ok: false,
      items: [],
      inlineImages: [],
      error: tr('请提供 1～{0} 个有效的资源库 assetId。', MAX_INSPECT_LIBRARY_ASSETS),
    };
  }

  const visibleById = new Map<string, LibraryAssetRecord>();
  for (const rec of ctx.visibleRecords ?? []) {
    if (ctx.activeWikiId === undefined || isAssetVisibleForWiki(rec, ctx.activeWikiId)) {
      visibleById.set(rec.id, rec);
    }
  }

  const matchedRecords: LibraryAssetRecord[] = [];
  const missingIds: string[] = [];
  for (const id of rawIds) {
    const rec = isSafeAssetId(id) ? visibleById.get(id) : undefined;
    if (!rec) {
      missingIds.push(id);
    } else {
      matchedRecords.push(rec);
    }
  }

  if (matchedRecords.length === 0) {
    return {
      ok: false,
      items: [],
      missingIds,
      inlineImages: [],
      error: tr('未找到可访问的资源库素材：{0}。请先调用 search_asset_library 核对可用 assetId。', missingIds.join('、')),
    };
  }

  const engine = ctx.engine ?? studioAgentSettings().engine;
  const isCliEngine = engine !== 'builtin';
  const visionFlag = !isCliEngine && (ctx.visionEnabled ?? Boolean(llmSettings().vision));
  const hasApiKey =
    visionFlag &&
    (ctx.hasBuiltinApiKey ?? (Boolean(ctx.visionAnalyzer) || Boolean(llmApiKey().trim())));
  const canRunBuiltinVision = !isCliEngine && visionFlag && hasApiKey;

  const inspectBatchFn = ctx.inspectMediaBatchFn ?? inspectUploadedMediaBatch;
  const resolveBlob =
    ctx.resolveBlobPath ??
    ((rec: LibraryAssetRecord) => {
      const abs = assetBlobAbsPath(rec.sha256, rec.ext);
      return existsSync(abs) ? abs : null;
    });
  const loadAiCache = ctx.loadCachedVisionSummary ?? readAssetAiCacheVisionSummary;

  const items: AssetInspectItem[] = [];
  const inlineImages: AssetInspectResult['inlineImages'] = [];
  let visionUnavailable = false;
  let visionUnavailableReason = '';

  for (const rec of matchedRecords) {
    ctx.signal?.throwIfAborted();
    const svgTintable = computeSvgTintable(rec);
    const size =
      rec.width && rec.height && rec.width > 0 && rec.height > 0
        ? `${rec.width}x${rec.height}`
        : undefined;
    const ratio =
      rec.aspectRatio ??
      (rec.width && rec.height && rec.height > 0
        ? Number((rec.width / rec.height).toFixed(2))
        : undefined);

    const baseItem = {
      assetId: rec.id,
      name: rec.name,
      kind: rec.kind,
      scope: rec.scope,
      ext: rec.ext,
      mime: rec.mime,
      ...(size ? { size } : {}),
      ...(ratio !== undefined ? { ratio } : {}),
      ...(rec.pixelMeta?.backgroundType ? { bg: rec.pixelMeta.backgroundType } : {}),
      ...(rec.pixelMeta?.recommendedBg ? { recommendedBg: rec.pixelMeta.recommendedBg } : {}),
      svgTintable,
      tags: [...rec.tags],
      description: rec.description || rec.aiDescription || '',
    };

    // 1. SVG branch: NEVER attach image/svg+xml to multimodal inlineImages!
    if (rec.ext === 'svg' || rec.mime === 'image/svg+xml') {
      items.push({
        ...baseItem,
        delivery: 'svg-spec',
        ...(rec.svgMeta
          ? {
              svgSpec: {
                ...(rec.svgMeta.viewBox ? { viewBox: rec.svgMeta.viewBox } : {}),
                isSimpleVector: rec.svgMeta.isSimpleVector,
                isMonochrome: rec.svgMeta.isMonochrome,
                hasComplexFeatures: rec.svgMeta.hasComplexFeatures,
                ...(rec.svgMeta.hasText ? { hasText: true } : {}),
                ...(rec.svgMeta.hasEvenOddMultiPath ? { hasEvenOddMultiPath: true } : {}),
                ...(rec.svgMeta.detectedColors?.length
                  ? { detectedColors: rec.svgMeta.detectedColors.slice(0, 8) }
                  : {}),
              },
            }
          : {}),
        note: svgTintable
          ? '单色简单矢量 SVG：推荐使用 <span data-studio-icon="' +
            rec.id +
            '"> 内联展开，自动跟随 currentColor 并无损导出为 PPTX 原生矢量图形。'
          : '复杂/多色 SVG：请通过 src="asset://' +
            rec.id +
            '" 引用，物化后以高分图片方式渲染，不作为多模态 SVG 图像直传。',
      });
      continue;
    }

    // 2. Raster branch
    const blobPath = resolveBlob(rec);
    if (!blobPath || !existsSync(blobPath)) {
      items.push({
        ...baseItem,
        delivery: 'metadata-only',
        note: tr('资源库原文件不存在或无法读取。'),
      });
      continue;
    }

    const contentHash = rec.sha256.slice(0, 16);
    const existingSummary =
      rec.visionSummary?.contentHash === contentHash
        ? rec.visionSummary
        : await loadAiCache(rec.sha256).catch(() => null);
    const hasFreshSummary = Boolean(existingSummary && existingSummary.contentHash === contentHash);
    const hasUiRegions = Boolean(existingSummary?.candidateRegions && existingSummary.candidateRegions.length > 0);

    // Cache hit when we already have summary (and either don't need fresh UI regions or already have them)
    if (!params.refresh && hasFreshSummary && (!params.extractUiRegions || hasUiRegions)) {
      if (params.includeRawImages && (isCliEngine || visionFlag) && inlineImages.length < MAX_INSPECT_LIBRARY_ASSETS) {
        const buf = await readFile(blobPath);
        const sampled = sampleRasterForMultimodal(buf, rec);
        if (sampled) inlineImages.push(sampled);
      }
      items.push({
        ...baseItem,
        delivery: 'vision-summary',
        cached: true,
        visionSummary: existingSummary!,
      });
      continue;
    }

    // Extract UI regions on builtin Vision with single-flight dedup per sha256
    if (params.extractUiRegions && canRunBuiltinVision && !visionUnavailable) {
      const outcome = await runSingleFlightVision(rec.sha256, async (): Promise<SingleFlightVisionOutcome> => {
        const tmpDir = await mkdtemp(path.join(tmpdir(), 'auro-asset-inspect-'));
        try {
          const assetsSubdir = path.join(tmpDir, 'assets');
          await mkdir(assetsSubdir, { recursive: true });
          const relPath = `assets/inspect-${rec.sha256.slice(0, 12)}.${rec.ext}`;
          await copyFile(blobPath, path.join(tmpDir, relPath));

          const now = new Date().toISOString();
          const synthProject: StudioProject = {
            id: `inspect-${rec.id}`,
            title: rec.name,
            phase: 'intake',
            createdAt: now,
            updatedAt: now,
            deckVersion: 0,
            brief: { background: '', notes: '', files: [] },
            uploadedImages: [
              {
                id: rec.id,
                name: rec.name,
                assetRelPath: relPath,
                isLogo: rec.kind === 'logo',
                sha256: rec.sha256,
                width: rec.width,
                height: rec.height,
                origin: 'library',
                sourceAssetId: rec.id,
                sourceAssetSha256: rec.sha256,
                assetKind: rec.kind,
              },
            ],
            slides: [],
            messages: [],
            revisions: {},
          };

          const batchResult: InspectUploadedMediaBatchResult = await inspectBatchFn({
            project: synthProject,
            assets: [relPath],
            focus: params.focus,
            refresh: true,
            includeRawImages: false,
            deckRootDir: tmpDir,
            engine: 'builtin',
            visionEnabled: true,
            hasBuiltinApiKey: true,
            visionAnalyzer: ctx.visionAnalyzer,
            signal: ctx.signal,
          });

          const first = batchResult.items[0];
          if (first?.visionSummary) {
            const summary: StudioMediaVisionSummary = {
              ...first.visionSummary,
              contentHash,
              width: first.visionSummary.width ?? rec.width,
              height: first.visionSummary.height ?? rec.height,
            };
            if (ctx.cacheVisionSummary) {
              await ctx.cacheVisionSummary(rec.sha256, summary);
            }
            return { visionSummary: summary };
          }
          return {
            visionUnavailable: batchResult.visionUnavailable,
            visionUnavailableReason: batchResult.visionUnavailableReason,
          };
        } finally {
          await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      });

      if (outcome.visionSummary) {
        if (params.includeRawImages && inlineImages.length < MAX_INSPECT_LIBRARY_ASSETS) {
          const buf = await readFile(blobPath);
          const sampled = sampleRasterForMultimodal(buf, rec);
          if (sampled) inlineImages.push(sampled);
        }
        items.push({
          ...baseItem,
          delivery: 'vision-summary',
          cached: false,
          visionSummary: outcome.visionSummary,
        });
        continue;
      }

      if (outcome.visionUnavailable) {
        visionUnavailable = true;
        visionUnavailableReason =
          outcome.visionUnavailableReason || tr('当前配置的模型服务不支持多模态视觉解析');
      }
    }

    // CLI engine or non-region direct image inspection: return safe raster JPEG/PNG/WebP/GIF sample
    const shouldAttachRawImage =
      isCliEngine || (visionFlag && params.includeRawImages !== false && !visionUnavailable);
    if (shouldAttachRawImage && inlineImages.length < MAX_INSPECT_LIBRARY_ASSETS) {
      const buf = await readFile(blobPath);
      const sampled = sampleRasterForMultimodal(buf, rec);
      if (sampled) {
        inlineImages.push(sampled);
        items.push({
          ...baseItem,
          delivery: 'inline-image',
          cached: false,
          ...(hasFreshSummary ? { visionSummary: existingSummary! } : {}),
          note: isCliEngine
            ? '已载入安全位图采样供多模态直接观察；请依据画面真实控件与构图规划页面。'
            : '已载入位图采样供视觉观察。',
        });
        continue;
      }
    }

    // Fallback: metadata-only (e.g., builtin text-only model without vision, or oversized/AVIF without nativeImage)
    if (!isCliEngine && !canRunBuiltinVision && params.extractUiRegions) {
      visionUnavailable = true;
      if (!visionUnavailableReason) {
        visionUnavailableReason = !visionFlag
          ? tr('当前模型在「设置 → 模型服务」中未开启视觉（Vision）支持')
          : tr('当前未配置可用的多模态视觉模型密钥');
      }
    }

    items.push({
      ...baseItem,
      delivery: hasFreshSummary ? 'vision-summary' : 'metadata-only',
      cached: hasFreshSummary,
      ...(hasFreshSummary ? { visionSummary: existingSummary! } : {}),
      note:
        visionUnavailableReason ||
        (rec.ext === 'avif'
          ? tr('当前环境无法将 AVIF 转为 JPEG/PNG 多模态采样，仅返回元数据摘要。')
          : '仅返回资产元数据摘要，严禁凭空编造未见的 UI 按钮名。'),
    });
  }

  // Final hard defense-in-depth invariant: zero image/svg+xml in inlineImages
  const safeInlineImages = inlineImages.filter((img) => isSafeMultimodalMime(img.mimeType));

  const guidance = visionUnavailable
    ? `【视觉不可用防幻觉保护】${visionUnavailableReason}。严禁凭空编造资源库截图中的界面控件名；请依据已有标签/描述或调用 ask_user 向用户确认。`
    : '引用资源库图片请使用 asset://<assetId>；引用单色矢量图标请使用 <span data-studio-icon="<assetId>"></span>。';

  return {
    ok: true,
    items,
    ...(missingIds.length > 0 ? { missingIds } : {}),
    inlineImages: safeInlineImages,
    ...(visionUnavailable ? { visionUnavailable: true, visionUnavailableReason } : {}),
    guidance,
  };
}
