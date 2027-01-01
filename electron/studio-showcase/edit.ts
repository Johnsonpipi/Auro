/**
 * Structured Point-and-Edit (`edit_showcase_block`), shell reflow, and theme migration
 * for Studio Showcase visual primitives.
 */

import { tr } from '../i18n';
import { parseAssetUri } from '../asset-materialize';
import { findClosestAssetIds } from '../asset-search';
import { isAssetVisibleForWiki } from '../asset-store';
import type { LibraryAssetRecord, StudioProject, StudioRefTarget, StudioSlide } from '../types';
import { compileShowcasePage, validateShowcaseSpec } from './compile';
import { controlText, matchStepMarkers } from './annotations';
import { isVideoAsset, usableTarget } from './focus';
import { inspectAssetAspectRatio, isValidNormalizedBox } from './geometry';
import {
  assertShowcaseSubtreeIntact,
  parseShowcaseSection,
  showcaseDigest,
  showcaseEditKey,
  validateShowcaseComposition,
} from './snapshot';
import {
  ShowcaseError,
  type CalloutBadgeAnchor,
  type NormalizedBox,
  type ShowcaseBlock,
  type ShowcaseEditOperation,
  type ShowcasePage,
  type ShowcaseSpec,
  type StudioShowcaseComposition,
  type StudioThemeOverrides,
  type WindowChromeKind,
} from './types';

export interface ShowcaseEditChange {
  spec: ShowcaseSpec;
  title: string;
  conclusion: string;
  shellHtml?: string;
}

export function showcaseStaleError(): ShowcaseError {
  return new ShowcaseError('STALE', tr('页面展示组件已更新或版本过期，请先重新调用 read_slide 获取最新 revision 与 key。'));
}

export function showcaseMutationKey(project: StudioProject, slide: StudioSlide): string {
  const sc = slide.showcase;
  if (!sc) throw showcaseStaleError();
  return showcaseDigest([
    project.outline?.styleId ?? project.templateDraft?.styleId ?? '',
    project.outline?.themeOverrides ?? project.templateDraft?.themeOverrides ?? null,
    slide.id,
    // Shell edits keep the live point-selection key but must invalidate a pending write.
    slide.sectionHtml,
    slide.title,
    slide.conclusion,
    sc.revision,
    sc.specKey,
    sc.bodyKey,
  ]);
}

export function extractShowcaseShellHtml(sectionHtml: string): string {
  const { root } = parseShowcaseSection(sectionHtml);
  if (!root.sourceCodeLocation) {
    throw new ShowcaseError('SHELL', tr('无法定位展示原语根节点源码范围。'));
  }
  return (
    sectionHtml.slice(0, root.sourceCodeLocation.startOffset) +
    '<!-- CONTENT_AREA -->' +
    sectionHtml.slice(root.sourceCodeLocation.endOffset)
  );
}

export function resolveProjectMediaMeta(
  project: StudioProject | undefined,
  assetPath: string,
  libraryRecords?: LibraryAssetRecord[],
): {
  asset: string;
  mediaType: 'image' | 'video';
  assetId?: string;
  poster?: string;
  assetWidth?: number;
  assetHeight?: number;
} {
  const clean = assetPath.trim();
  const uriAssetId = parseAssetUri(clean);
  if (uriAssetId) {
    const materialized = project?.uploadedImages?.find((u) => u.sourceAssetId === uriAssetId);
    if (materialized) {
      return {
        asset: materialized.assetRelPath,
        mediaType: 'image',
        assetId: uriAssetId,
        assetWidth: materialized.width ?? materialized.visionSummary?.width,
        assetHeight: materialized.height ?? materialized.visionSummary?.height,
      };
    }
    const libRec = libraryRecords?.find(
      (r) => r.id === uriAssetId && isAssetVisibleForWiki(r, project?.wikiId),
    );
    if (libRec) {
      return {
        asset: `asset://${libRec.id}`,
        mediaType: 'image',
        assetId: libRec.id,
        assetWidth: libRec.width ?? libRec.visionSummary?.width,
        assetHeight: libRec.height ?? libRec.visionSummary?.height,
      };
    }
    return {
      asset: `asset://${uriAssetId}`,
      mediaType: 'image',
      assetId: uriAssetId,
    };
  }

  const normalizedRel = clean.replace(/^\/+/, '');
  const img = project?.uploadedImages?.find((u) => u.assetRelPath === normalizedRel);
  if (img) {
    return {
      asset: img.assetRelPath,
      mediaType: 'image',
      ...(img.sourceAssetId ? { assetId: img.sourceAssetId } : {}),
      assetWidth: img.width ?? img.visionSummary?.width,
      assetHeight: img.height ?? img.visionSummary?.height,
    };
  }
  const vid = project?.uploadedVideos?.find((v) => v.assetRelPath === normalizedRel);
  if (vid) {
    return {
      asset: vid.assetRelPath,
      mediaType: 'video',
      ...(vid.posterRelPath ? { poster: vid.posterRelPath } : {}),
      ...(vid.width ? { assetWidth: vid.width } : {}),
      ...(vid.height ? { assetHeight: vid.height } : {}),
    };
  }
  const isVideo = /\.(mp4|webm|mov)(\?|$)/i.test(normalizedRel);
  return {
    asset: normalizedRel,
    mediaType: isVideo ? 'video' : 'image',
  };
}

/**
 * Materializes any `asset://<assetId>` logical URIs inside a `ShowcaseSpec` into project-local
 * `assets/lib-...` relative paths before `compileShowcasePage()` runs `sanitizeSectionHtml()`.
 */
export async function materializeShowcaseSpecAssets(
  spec: ShowcaseSpec,
  ctx: {
    project?: StudioProject;
    visibleRecords?: LibraryAssetRecord[];
    materializeAsset: (assetId: string) => Promise<{
      assetRelPath: string;
      asset: LibraryAssetRecord;
    } | null>;
  },
): Promise<{ spec: ShowcaseSpec; materializedAssetIds: string[] }> {
  const cloned = structuredClone(spec);
  const visibleRecords = ctx.visibleRecords
    ? ctx.visibleRecords.filter((r) =>
        ctx.project ? isAssetVisibleForWiki(r, ctx.project.wikiId) : true,
      )
    : undefined;
  const visibleById = visibleRecords
    ? new Map(visibleRecords.map((r) => [r.id, r] as const))
    : undefined;

  const cache = new Map<
    string,
    Promise<{ assetRelPath: string; asset: LibraryAssetRecord } | null>
  >();
  const materializedAssetIds: string[] = [];

  const resolveUri = async (rawAsset: string) => {
    if (!/^asset:\/\//i.test(rawAsset.trim())) return null;
    const assetId = parseAssetUri(rawAsset);
    if (!assetId) {
      throw new ShowcaseError('SPEC', tr('无效的资源库引用格式 "{0}"（期望 asset://ast_...）。', rawAsset));
    }
    if (visibleById && !visibleById.has(assetId)) {
      const suggestions = visibleRecords ? findClosestAssetIds(assetId, visibleRecords, 3) : [];
      const hint = suggestions.length > 0 ? tr('相近可用资产：{0}', suggestions.join('、')) : tr('请先调用 search_asset_library 核对可用 assetId');
      throw new ShowcaseError('SPEC', tr('资源库素材 "{0}" 不存在或超出当前项目可见范围（{1}）。', assetId, hint));
    }
    let pending = cache.get(assetId);
    if (!pending) {
      pending = ctx.materializeAsset(assetId);
      cache.set(assetId, pending);
    }
    const mat = await pending;
    if (!mat) {
      throw new ShowcaseError('SPEC', tr('资源库素材 "{0}" 物化失败或原文件缺失。', assetId));
    }
    materializedAssetIds.push(assetId);
    return mat;
  };

  for (const block of cloned.blocks) {
    if (block.kind === 'window-frame' || block.kind === 'ui-callout') {
      const mat = await resolveUri(block.asset);
      if (mat) {
        block.asset = mat.assetRelPath;
        block.mediaType = 'image';
        block.assetWidth = mat.asset.width ?? mat.asset.visionSummary?.width ?? block.assetWidth;
        block.assetHeight = mat.asset.height ?? mat.asset.visionSummary?.height ?? block.assetHeight;
      }
    } else if (block.kind === 'bento-showcase') {
      for (const cell of block.cells) {
        if (!cell.asset) continue;
        const mat = await resolveUri(cell.asset);
        if (mat) {
          cell.asset = mat.assetRelPath;
          cell.mediaType = 'image';
          cell.assetWidth = mat.asset.width ?? mat.asset.visionSummary?.width ?? cell.assetWidth;
          cell.assetHeight = mat.asset.height ?? mat.asset.visionSummary?.height ?? cell.assetHeight;
        }
      }
    }
  }

  validateShowcaseSpec(cloned);
  return {
    spec: cloned,
    materializedAssetIds: [...new Set(materializedAssetIds)],
  };
}

function parseNormalizedBoxInput(raw: unknown): NormalizedBox | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (!isValidNormalizedBox(raw)) {
    throw new ShowcaseError(
      'SPEC',
      tr('box 须为归一化坐标 [nx, ny, nw, nh]（每个分量位于 0..1 且宽高大于 0），或传 null 退化为无框模式。'),
    );
  }
  const nx = Number(Math.max(0, Math.min(0.99, raw[0])).toFixed(4));
  const ny = Number(Math.max(0, Math.min(0.99, raw[1])).toFixed(4));
  const nw = Number(Math.max(0.0021, Math.min(1 - nx, raw[2])).toFixed(4));
  const nh = Number(Math.max(0.0021, Math.min(1 - ny, raw[3])).toFixed(4));
  const safeW = nx + nw > 1 ? Number((1 - nx).toFixed(4)) : nw;
  const safeH = ny + nh > 1 ? Number((1 - ny).toFixed(4)) : nh;
  if (safeW <= 0.002 || safeH <= 0.002) {
    throw new ShowcaseError(
      'SPEC',
      tr('box 须为归一化坐标 [nx, ny, nw, nh]（每个分量位于 0..1 且宽高大于 0），或传 null 退化为无框模式。'),
    );
  }
  return [nx, ny, safeW, safeH];
}

function normalizeAnchor(raw: unknown): CalloutBadgeAnchor | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === 'top-left' || raw === 'top-right' || raw === 'bottom-left' || raw === 'bottom-right') {
    return raw;
  }
  throw new ShowcaseError('SPEC', tr('无效的角标方位 "{0}"（可选：top-left / top-right / bottom-left / bottom-right）。', String(raw)));
}

function normalizeChrome(raw: unknown): WindowChromeKind {
  if (raw === 'macos' || raw === 'windows' || raw === 'browser' || raw === 'clean') return raw;
  throw new ShowcaseError('SPEC', tr('无效的窗口外壳类型 "{0}"（可选：macos / windows / browser / clean）。', String(raw)));
}

/**
 * Validate `edit_showcase_block` arguments against the current slide snapshot & optional Point-and-Edit `refTarget`,
 * apply operations to a cloned `ShowcaseSpec`, and validate the resulting spec.
 */
export function planShowcaseEdit(
  slide: StudioSlide,
  args: Record<string, unknown>,
  project?: StudioProject,
  ref?: StudioRefTarget,
  opts?: { libraryRecords?: LibraryAssetRecord[] },
): ShowcaseEditChange {
  const sc = slide.showcase;
  if (!sc) throw showcaseStaleError();
  const status = validateShowcaseComposition(slide, project);
  if (status?.status !== 'ready') throw showcaseStaleError();

  const expectedKey = showcaseEditKey(sc.revision, sc.specKey, sc.themeKey);
  if (
    args.slideId !== slide.id ||
    Number(args.revision) !== sc.revision ||
    args.key !== expectedKey ||
    (ref?.blockId && ref.blockId !== args.blockId)
  ) {
    throw showcaseStaleError();
  }

  if (
    ref?.compositionRevision !== undefined &&
    (ref.compositionRevision !== sc.revision || (ref.compositionKey && ref.compositionKey !== expectedKey))
  ) {
    throw showcaseStaleError();
  }

  const spec = structuredClone(sc.spec);
  const block = spec.blocks.find((b) => b.id === args.blockId);
  const rawOps = args.operations;
  if (!block || !Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > 16) {
    throw new ShowcaseError('SPEC', tr('请指定有效的 blockId 与至少 1 项操作（单次最多 16 项）。'));
  }

  // Enforce Point-and-Edit part confinement when user clicked a specific sub-part (e.g. marker-2, step-2, cell-1)
  const scopedPart = ref?.partId?.trim();

  for (const rawOp of rawOps) {
    if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
      throw new ShowcaseError('SPEC', tr('无效的 operations 条目。'));
    }
    const opObj = rawOp as Record<string, unknown>;
    const op = String(opObj.op || '');

    if (op === 'setChrome') {
      if (block.kind !== 'window-frame' && block.kind !== 'ui-callout') {
        throw new ShowcaseError('SPEC', tr('setChrome 仅适用于 window-frame 或 ui-callout 组件（当前为 {0}）。', block.kind));
      }
      if (scopedPart && scopedPart !== 'window-chrome') {
        throw new ShowcaseError('SCOPE', tr('当前点选的是 {0}，不可跨子项修改窗口外壳。', scopedPart));
      }
      block.chrome = normalizeChrome(opObj.chrome);
      if (typeof opObj.windowTitle === 'string') block.windowTitle = opObj.windowTitle.trim() || undefined;
      if (typeof opObj.urlText === 'string') block.urlText = opObj.urlText.trim() || undefined;
      if (typeof opObj.shadow === 'boolean') block.shadow = opObj.shadow;
      if (typeof opObj.caption === 'string') block.caption = opObj.caption.trim() || undefined;
      continue;
    }

    if (op === 'setAsset') {
      if (block.kind !== 'window-frame' && block.kind !== 'ui-callout') {
        throw new ShowcaseError('SPEC', tr('setAsset 仅适用于 window-frame 或 ui-callout 组件。'));
      }
      const nextAsset = String(opObj.asset || '').trim();
      if (!nextAsset) throw new ShowcaseError('SPEC', tr('setAsset 需要非空 asset 路径。'));
      const resolved = resolveProjectMediaMeta(project, nextAsset, opts?.libraryRecords);
      if (resolved.asset !== block.asset && (project?.outline?.playbookId === 'user-manual' ||
          (block.kind === 'ui-callout' && block.autoFocus))) {
        // Never transfer coordinates between two different screenshots.
        const uploadedMatch = project?.uploadedImages?.find(
          (i) => !i.isLogo && (i.assetRelPath === resolved.asset || (resolved.assetId && i.sourceAssetId === resolved.assetId)),
        );
        const libMatch = resolved.assetId
          ? opts?.libraryRecords?.find(
              (r) => r.id === resolved.assetId && isAssetVisibleForWiki(r, project?.wikiId),
            )
          : undefined;
        const regions =
          uploadedMatch?.visionSummary?.candidateRegions ??
          libMatch?.visionSummary?.candidateRegions ??
          [];
        const rail = spec.blocks.find(b => b.kind === 'step-rail');
        const markers = matchStepMarkers(rail?.steps ?? [], regions);
        if (block.kind === 'ui-callout' || markers.length) {
          Object.assign(block, { kind: 'ui-callout', markers, autoFocus: resolved.mediaType === 'image' });
        }
      }
      block.asset = resolved.asset;
      block.mediaType = resolved.mediaType;
      block.poster = resolved.poster;
      block.assetWidth = resolved.assetWidth;
      block.assetHeight = resolved.assetHeight;
      if (typeof opObj.allowTallAsset === 'boolean') block.allowTallAsset = opObj.allowTallAsset;
      if (typeof opObj.caption === 'string') block.caption = opObj.caption.trim() || undefined;
      continue;
    }

    if (op === 'upsertMarker' || op === 'moveMarker' || op === 'removeMarker') {
      if (block.kind === 'window-frame' && (op === 'upsertMarker' || op === 'moveMarker')) {
        // Seamlessly upgrade a plain window-frame to ui-callout when adding markers!
        const upgraded: ShowcaseBlock = {
          ...block,
          kind: 'ui-callout',
          markers: [],
        };
        if (project?.outline?.playbookId === 'user-manual' && !isVideoAsset(block.asset, block.mediaType)) {
          upgraded.autoFocus = true;
        }
        Object.assign(block, upgraded);
      }
      if (block.kind !== 'ui-callout') {
        throw new ShowcaseError('SPEC', tr('{0} 仅适用于 ui-callout 或 window-frame 组件。', op));
      }
      const num = Number(opObj.num);
      if (!Number.isInteger(num) || num < 1 || num > 12) {
        throw new ShowcaseError('SPEC', tr('marker 序号 num 须为 1..12 的正整数。'));
      }
      if (scopedPart && scopedPart.startsWith('marker-') && scopedPart !== `marker-${num}`) {
        throw new ShowcaseError('SCOPE', tr('当前点选的是 {0}，仅允许修改或移除序号 #{1}。', scopedPart, scopedPart.slice(7)));
      }
      const existingIdx = block.markers.findIndex((m) => m.num === num);

      if (op === 'removeMarker') {
        if (existingIdx < 0) {
          throw new ShowcaseError('SPEC', tr('未找到序号标注 #{0}。', num));
        }
        block.markers.splice(existingIdx, 1);
        continue;
      }

      if (op === 'moveMarker') {
        if (existingIdx < 0) {
          throw new ShowcaseError('SPEC', tr('未找到序号标注 #{0}，如需新增请使用 upsertMarker。', num));
        }
        const target = block.markers[existingIdx];
        if ('box' in opObj) {
          target.box = opObj.box === null ? undefined : parseNormalizedBoxInput(opObj.box);
        }
        const nextAnchor = normalizeAnchor(opObj.anchor);
        if (nextAnchor) target.anchor = nextAnchor;
        if (typeof opObj.label === 'string' && opObj.label.trim()) {
          target.label = opObj.label.trim();
        }
        continue;
      }

      // upsertMarker
      const label = String(opObj.label || (existingIdx >= 0 ? block.markers[existingIdx].label : '')).trim();
      if (!label) throw new ShowcaseError('SPEC', tr('upsertMarker #{0} 需要提供非空 label。', num));
      const box =
        'box' in opObj
          ? opObj.box === null
            ? undefined
            : parseNormalizedBoxInput(opObj.box)
          : existingIdx >= 0
            ? block.markers[existingIdx].box
            : undefined;
      const anchor =
        normalizeAnchor(opObj.anchor) ??
        (existingIdx >= 0 ? block.markers[existingIdx].anchor : 'top-left');

      const nextMarker = {
        num,
        label,
        ...(box ? { box } : {}),
        ...(anchor ? { anchor } : {}),
      };
      if (existingIdx >= 0) {
        block.markers[existingIdx] = nextMarker;
      } else {
        block.markers.push(nextMarker);
        block.markers.sort((a, b) => a.num - b.num);
      }
      continue;
    }

    if (op === 'upsertStep' || op === 'removeStep') {
      if (block.kind !== 'step-rail') {
        throw new ShowcaseError('SPEC', tr('{0} 仅适用于 step-rail 组件。', op));
      }
      const num = Number(opObj.num);
      if (!Number.isInteger(num) || num < 1 || num > 12) {
        throw new ShowcaseError('SPEC', tr('步骤编号 num 须为 1..12 的正整数。'));
      }
      if (scopedPart && scopedPart.startsWith('step-') && scopedPart !== `step-${num}`) {
        throw new ShowcaseError('SCOPE', tr('当前点选的是 {0}，仅允许修改步骤 {1}。', scopedPart, scopedPart.slice(5)));
      }
      const existingIdx = block.steps.findIndex((s) => s.num === num);

      if (op === 'removeStep') {
        if (existingIdx < 0) throw new ShowcaseError('SPEC', tr('未找到步骤 {0}。', num));
        if (block.steps.length <= 1) throw new ShowcaseError('SPEC', tr('step-rail 至少需保留 1 条步骤。'));
        block.steps.splice(existingIdx, 1);
        for (const other of spec.blocks) {
          if (other.kind === 'ui-callout' && other.autoFocus) {
            other.markers = other.markers.filter(marker => marker.num !== num);
          }
        }
        continue;
      }

      const prev = existingIdx >= 0 ? block.steps[existingIdx] : undefined;
      const action = String(opObj.action ?? prev?.action ?? '').trim();
      if (!action) throw new ShowcaseError('SPEC', tr('步骤 {0} 需要非空 action 描述。', num));
      const menuPath = Array.isArray(opObj.menuPath)
        ? opObj.menuPath.map((x) => String(x || '').trim()).filter(Boolean)
        : prev?.menuPath;
      const keys = Array.isArray(opObj.keys)
        ? opObj.keys.map((x) => String(x || '').trim()).filter(Boolean)
        : prev?.keys;
      const expected =
        typeof opObj.expected === 'string'
          ? opObj.expected.trim() || undefined
          : prev?.expected;

      const nextStep = {
        num,
        action,
        ...(menuPath && menuPath.length > 0 ? { menuPath } : {}),
        ...(keys && keys.length > 0 ? { keys } : {}),
        ...(expected ? { expected } : {}),
      };
      if (action !== prev?.action || Array.isArray(opObj.menuPath)) {
        const binding = project?.outline?.slides.find(s => s.id === slide.id)?.screenshot;
        for (const other of spec.blocks) {
          if (other.kind !== 'ui-callout' || !other.autoFocus) continue;
          const regions = binding?.asset === other.asset ? binding.regions :
            project?.uploadedImages?.find(i => !i.isLogo && i.assetRelPath === other.asset)?.visionSummary?.candidateRegions;
          const previous = other.markers.find(m => m.num === num);
          const pool = [...(regions ?? [])];
          if (previous?.box && !pool.some(r => controlText(r.label) === controlText(previous.label))) {
            pool.push({ label: previous.label, box: previous.box });
          }
          const [match] = matchStepMarkers([nextStep], pool);
          const prevStillMatches = Boolean(
            previous?.box && matchStepMarkers([nextStep], [{ label: previous.label, box: previous.box }]).length > 0,
          );
          if (previous && match && controlText(match.label) === controlText(previous.label)) {
            continue; // Preserve manual position and label corrections for the same target.
          }
          if (previous && !match && prevStillMatches) {
            continue; // Preserve manual marker when it still matches nextStep and no other control won.
          }
          other.markers = other.markers.filter(m => m.num !== num);
          if (match && !other.markers.some(m => m.box?.join(',') === match.box?.join(','))) {
            other.markers.push(match);
            other.markers.sort((a, b) => a.num - b.num);
          }
        }
      }
      if (existingIdx >= 0) {
        block.steps[existingIdx] = nextStep;
      } else {
        block.steps.push(nextStep);
        block.steps.sort((a, b) => a.num - b.num);
      }
      continue;
    }

    if (op === 'setNotice') {
      if (block.kind !== 'step-rail') {
        throw new ShowcaseError('SPEC', tr('setNotice 仅适用于 step-rail 组件。'));
      }
      if (scopedPart && scopedPart !== 'notice') {
        throw new ShowcaseError('SCOPE', tr('当前点选的是 {0}，不可修改底部提示条。', scopedPart));
      }
      const text = typeof opObj.text === 'string' ? opObj.text.trim() : '';
      if (opObj.tone === null || !text) {
        delete block.notice;
      } else {
        const tone = opObj.tone === 'warn' ? 'warn' : 'tip';
        block.notice = { tone, text };
      }
      continue;
    }

    if (op === 'updateCell') {
      if (block.kind !== 'bento-showcase') {
        throw new ShowcaseError('SPEC', tr('updateCell 仅适用于 bento-showcase 组件。'));
      }
      const cellIndex = Number(opObj.cellIndex);
      if (!Number.isInteger(cellIndex) || cellIndex < 1 || cellIndex > block.cells.length) {
        throw new ShowcaseError('SPEC', tr('cellIndex 须在 1..{0} 之间。', block.cells.length));
      }
      if (scopedPart && scopedPart.startsWith('cell-') && scopedPart !== `cell-${cellIndex}`) {
        throw new ShowcaseError('SCOPE', tr('当前点选的是 {0}，仅允许修改第 {1} 格。', scopedPart, scopedPart.slice(5)));
      }
      const cell = block.cells[cellIndex - 1];
      if (typeof opObj.title === 'string' && opObj.title.trim()) cell.title = opObj.title.trim();
      if (typeof opObj.metric === 'string') cell.metric = opObj.metric.trim() || undefined;
      if (typeof opObj.tag === 'string') cell.tag = opObj.tag.trim() || undefined;
      if (typeof opObj.caption === 'string') cell.caption = opObj.caption.trim();
      if (typeof opObj.chrome === 'string' && opObj.chrome.trim()) {
        cell.chrome = normalizeChrome(opObj.chrome);
      }
      if (typeof opObj.windowTitle === 'string') {
        cell.windowTitle = opObj.windowTitle.trim() || undefined;
      }
      if (typeof opObj.asset === 'string') {
        const trimmed = opObj.asset.trim();
        if (!trimmed) {
          delete cell.asset;
          delete cell.mediaType;
          delete cell.poster;
          delete cell.assetWidth;
          delete cell.assetHeight;
        } else {
          const resolved = resolveProjectMediaMeta(project, trimmed, opts?.libraryRecords);
          cell.asset = resolved.asset;
          cell.mediaType = resolved.mediaType;
          cell.poster = resolved.poster;
          cell.assetWidth = resolved.assetWidth;
          cell.assetHeight = resolved.assetHeight;
        }
      }
      continue;
    }

    throw new ShowcaseError('SPEC', tr('未知的展示原语编辑操作 "{0}"。', op));
  }

  for (const b of spec.blocks) {
    if (b.kind !== 'ui-callout' || !b.autoFocus || b.allowTallAsset || isVideoAsset(b.asset, b.mediaType)) continue;
    if (!inspectAssetAspectRatio(b.assetWidth, b.assetHeight).isTall) continue;
    const prevBlock = sc.spec.blocks.find((pb) => pb.id === b.id);
    if (
      prevBlock?.kind === 'ui-callout' &&
      prevBlock.asset === b.asset &&
      prevBlock.markers.some((m) => usableTarget(m.box)) &&
      !b.markers.some((m) => usableTarget(m.box))
    ) {
      const msg =
        b.id === block.id
          ? tr('超长纵向截图组件 {0} 至少需要保留 1 个有效标注框以自动裁切局部视口；如需移除全部标注，请更换局部截图或通过 setAsset 开启 allowTallAsset。', b.id)
          : tr('本次步骤修改会导致联动超长截图组件 {0} 缺少有效标注框以定位局部裁切视口；请先为剩余步骤保留标注框、更换局部截图，或在 {1} 上通过 setAsset 开启 allowTallAsset。', b.id, b.id);
      throw new ShowcaseError('SPEC', msg);
    }
  }

  validateShowcaseSpec(spec);

  const nextTitle =
    typeof args.title === 'string' && args.title.trim() ? args.title.trim() : slide.title;
  const nextConclusion =
    typeof args.conclusion === 'string' ? args.conclusion.trim() : slide.conclusion;
  const titleOrConclusionChanged =
    nextTitle !== slide.title || nextConclusion !== slide.conclusion;

  return {
    spec,
    title: nextTitle,
    conclusion: nextConclusion,
    shellHtml: titleOrConclusionChanged ? undefined : extractShowcaseShellHtml(slide.sectionHtml),
  };
}

/**
 * Deterministic zero-LLM fast path for common single-intent canvas Point-and-Edit commands
 * (e.g. clicking the window header and saying "换成浏览器外壳", or clicking marker-2 and saying "删掉这个标框").
 * Returns `undefined` when semantic reasoning / vision lookup is needed so the Agent handles it.
 */
export function pointShowcaseEditArgs(
  slide: StudioSlide,
  ref: StudioRefTarget,
  rawPrompt: string,
  project?: StudioProject,
): {
  slideNumber: number;
  slideId: string;
  blockId: string;
  revision: number;
  key: string;
  operations: ShowcaseEditOperation[];
} | undefined {
  const sc = slide.showcase;
  if (!sc || !ref.blockId) return undefined;
  const check = validateShowcaseComposition(slide, project);
  if (check?.status !== 'ready') return undefined;

  const block = sc.spec.blocks.find((b) => b.id === ref.blockId);
  if (!block) return undefined;

  const text = rawPrompt.trim();
  if (!text || text.length > 80) return undefined;
  const key = showcaseEditKey(sc.revision, sc.specKey, sc.themeKey);
  const base = {
    slideNumber: ref.slideIndex + 1,
    slideId: slide.id,
    blockId: block.id,
    revision: sc.revision,
    key,
  };

  // 0. Direct zero-LLM asset:// replacement on window-frame / ui-callout or bento cell
  const assetSwapMatch = text.match(
    /^(?:请|帮我)?(?:把(?:这(?:张|幅|个)?(?:图|截图|图片|画面|素材)?|这里|此图))?\s*(?:换成|改成|替换为|切换为|使用|用)?\s*(asset:\/\/ast_[a-f0-9]{12})(?:\s*(?:这张?图|素材))?[吧。！!]?$/i,
  );
  if (assetSwapMatch) {
    const assetUri = `asset://${assetSwapMatch[1].slice(8).toLowerCase()}`;
    if (
      (block.kind === 'window-frame' || block.kind === 'ui-callout') &&
      (!ref.partId || ref.partId === 'window-chrome' || ref.partId === 'media')
    ) {
      return { ...base, operations: [{ op: 'setAsset', asset: assetUri }] };
    }
    if (block.kind === 'bento-showcase') {
      const cellMatch = ref.partId?.match(/^cell-(\d+)$/);
      const cellIndex = cellMatch ? Number(cellMatch[1]) : 1;
      if (cellIndex >= 1 && cellIndex <= block.cells.length) {
        return { ...base, operations: [{ op: 'updateCell', cellIndex, asset: assetUri }] };
      }
    }
  }

  // 1. Delete clicked callout marker (`marker-2` + "删掉这个标框 / 把这个红框删掉 / 删除此标注")
  const markerNoun = '(?:这个|该|此)?(?:红?框|高?亮框|标注|序号|锚点|标框)?';
  const deleteVerb = '(?:删掉|删除|去掉|移除)';
  const deleteMarkerRe = new RegExp(
    `^(?:请|帮我)?(?:把\\s*${markerNoun}\\s*${deleteVerb}|${deleteVerb}\\s*${markerNoun})[吧。！!]?$`,
    'i',
  );
  if (
    block.kind === 'ui-callout' &&
    ref.partId &&
    /^marker-(\d+)$/.test(ref.partId) &&
    (deleteMarkerRe.test(text) || /^(?:please )?(?:delete|remove) (?:this |the )?(?:marker|callout|annotation)[.!]?$/i.test(text))
  ) {
    const num = Number(ref.partId.slice(7));
    if (block.markers.some((m) => m.num === num)) {
      return { ...base, operations: [{ op: 'removeMarker', num }] };
    }
  }

  // 2. Switch window chrome (`window-chrome` or whole window block + "换成浏览器外壳 / 改成 macOS 窗口 / 去掉窗口顶栏")
  if (
    (block.kind === 'window-frame' || block.kind === 'ui-callout') &&
    (!ref.partId || ref.partId === 'window-chrome')
  ) {
    let targetChrome: WindowChromeKind | undefined;
    if (/^(?:请|帮我)?(?:换成|改成|切换为|用)\s*(?:浏览器|网页|browser)\s*(?:外壳|窗口|顶栏|边框|样式)?[吧。！!]?$/i.test(text)) {
      targetChrome = 'browser';
    } else if (/^(?:请|帮我)?(?:换成|改成|切换为|用)\s*(?:mac(?:os)?|苹果)\s*(?:外壳|窗口|顶栏|边框|样式)?[吧。！!]?$/i.test(text)) {
      targetChrome = 'macos';
    } else if (/^(?:请|帮我)?(?:换成|改成|切换为|用)\s*(?:win(?:dows)?)\s*(?:外壳|窗口|顶栏|边框|样式)?[吧。！!]?$/i.test(text)) {
      targetChrome = 'windows';
    } else if (/^(?:请|帮我)?(?:去掉|隐藏|取消|移除)\s*(?:窗口)?(?:外壳|顶栏|标题栏)|^(?:换成|改成)(?:纯净|无顶栏|clean)(?:窗口|外壳|模式)?[吧。！!]?$/i.test(text)) {
      targetChrome = 'clean';
    }
    const frame = text.match(/^(?:please )?(?:use|switch to|change to) (?:a |the )?(browser|macos|windows|clean) (?:frame|window|style)[.!]?$/i);
    if (frame) targetChrome = frame[1].toLowerCase() as WindowChromeKind;
    if (/^(?:please )?(?:hide|remove) (?:the )?(?:title bar|window frame)[.!]?$/i.test(text)) targetChrome = 'clean';
    if (targetChrome) {
      return { ...base, operations: [{ op: 'setChrome', chrome: targetChrome }] };
    }
  }

  return undefined;
}

export function buildShowcasePageForSlide(
  project: StudioProject,
  slide: StudioSlide,
  slideIndex: number,
  change?: ShowcaseEditChange,
  overrides?: {
    styleId?: string;
    themeOverrides?: StudioThemeOverrides;
    shellHtml?: string | null;
  },
): ShowcasePage {
  const sc = slide.showcase;
  if (!sc) throw showcaseStaleError();
  const styleId = overrides?.styleId ?? project.outline?.styleId ?? project.templateDraft?.styleId ?? 'cobalt-white';
  const themeOverrides =
    overrides && 'themeOverrides' in overrides
      ? overrides.themeOverrides
      : project.outline?.themeOverrides ?? project.templateDraft?.themeOverrides;
  const outlineSpec = project.outline?.slides.find((s) => s.id === slide.id);
  const preserveShell =
    overrides?.shellHtml === null
      ? undefined
      : overrides?.shellHtml ?? change?.shellHtml;

  return {
    styleId,
    themeOverrides,
    projectName: project.outline?.projectName ?? project.templateDraft?.name ?? project.title,
    brandName: project.outline?.brandName ?? '品牌名称',
    slideIndex,
    totalSlides: project.slides.length,
    slideId: slide.id,
    chapter: slide.chapter,
    title: change?.title ?? slide.title,
    conclusion: change?.conclusion ?? slide.conclusion,
    chromeMode: outlineSpec?.chromeMode,
    ...(preserveShell ? { shellHtml: preserveShell } : {}),
    revision: sc.revision + 1,
    spec: change?.spec ?? sc.spec,
  };
}

/**
 * Re-validate and re-snapshot showcase slides when outer shell text (`header` / `footer`) is edited
 * via `edit_slide` or `shortenOverflow`. Rejects any mutation inside `[data-primitive-root="showcase"]`.
 */
export function reflowShowcaseEdits(
  project: StudioProject,
  edits: { idx: number; nextHtml: string }[],
): Map<number, { sectionHtml: string; showcase: StudioShowcaseComposition }> {
  const results = new Map<number, { sectionHtml: string; showcase: StudioShowcaseComposition }>();
  for (const { idx, nextHtml } of edits) {
    const slide = project.slides[idx];
    if (!slide?.showcase) continue;
    assertShowcaseSubtreeIntact(slide.sectionHtml, nextHtml);
    const shellHtml = extractShowcaseShellHtml(nextHtml);
    const page = buildShowcasePageForSlide(project, slide, idx, undefined, { shellHtml });
    results.set(idx, compileShowcasePage(page));
  }
  return results;
}

/**
 * Deterministically re-compile showcase slides under updated theme tokens or a new template styleId!
 */
export function rethemeShowcaseSlides(
  project: StudioProject,
  indices: number[],
  opts?: {
    nextStyleId?: string;
    nextThemeOverrides?: StudioThemeOverrides;
    rebuildShell?: boolean;
  },
): Map<number, { sectionHtml: string; showcase: StudioShowcaseComposition }> {
  const results = new Map<number, { sectionHtml: string; showcase: StudioShowcaseComposition }>();
  for (const idx of indices) {
    const slide = project.slides[idx];
    if (!slide?.showcase) continue;
    const shellHtml = opts?.rebuildShell ? null : extractShowcaseShellHtml(slide.sectionHtml);
    const page = buildShowcasePageForSlide(project, slide, idx, undefined, {
      ...(opts?.nextStyleId ? { styleId: opts.nextStyleId } : {}),
      ...(opts && 'nextThemeOverrides' in opts ? { themeOverrides: opts.nextThemeOverrides } : {}),
      shellHtml,
    });
    results.set(idx, compileShowcasePage(page));
  }
  return results;
}
