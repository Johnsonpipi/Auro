/**
 * Showcase slide routing & structured LLM JSON generation (`window-frame`, `ui-callout`,
 * `step-rail`, `bento-showcase`), binding real uploaded media dimensions and `visionSummary`.
 */

import { tr, translateFor, type UiLocale } from '../i18n';
import { isAssetVisibleForWiki, isSafeAssetId } from '../asset-store';
import { deckTextLanguage, isAutoLayout } from '../ppt-styles';
import { getDeckPlaybook, resolveSlideChromeMode } from '../studio-playbooks';
import type {
  DeckBrief,
  LibraryAssetRecord,
  SlideChromeMode,
  StudioMediaVisionSummary,
  StudioMediaCandidateRegion,
  StudioOutline,
  StudioOutlineSlide,
  StudioProject,
} from '../types';
import { compileShowcasePage } from './compile';
import { materializeShowcaseSpecAssets } from './edit';
import { matchStepMarkers } from './annotations';
import { usableTarget } from './focus';
import { inspectAssetAspectRatio, isValidNormalizedBox } from './geometry';
import {
  SHOWCASE_RENDERER_VERSION,
  ShowcaseError,
  TALL_ASSET_MAX_ASPECT,
  type BentoPreset,
  type CalloutBadgeAnchor,
  type NormalizedBox,
  type ShowcaseBlock,
  type ShowcaseBentoCell,
  type ShowcaseCalloutMarker,
  type ShowcaseSpec,
  type ShowcaseStepItem,
  type StudioShowcaseComposition,
  type WindowChromeKind,
} from './types';

export interface ShowcaseBoundMedia {
  asset: string;
  name: string;
  mediaType: 'image' | 'video';
  assetId?: string;
  poster?: string;
  width?: number;
  height?: number;
  visionSummary?: Pick<StudioMediaVisionSummary, 'screenTitle' | 'visibleControls' | 'suggestedStepHint' | 'candidateRegions'>;
}

export type ShowcaseRoute =
  | {
      kind: 'walkthrough';
      media: ShowcaseBoundMedia;
      chromeMode: SlideChromeMode;
      revision: number;
    }
  | {
      kind: 'hero-window';
      media: ShowcaseBoundMedia;
      chromeMode: SlideChromeMode;
      revision: number;
    }
  | {
      kind: 'bento';
      mediaCandidates: ShowcaseBoundMedia[];
      chromeMode: SlideChromeMode;
      revision: number;
    }
  | {
      kind: 'tall-asset';
      asset: string;
      error: string;
    };

const STRUCTURAL_LAYOUTS = new Set(['cover', 'toc', 'chapter', 'closing']);

export function collectProjectMedia(
  project: StudioProject,
  slideSpec?: StudioOutlineSlide,
  libraryRecords?: LibraryAssetRecord[],
): ShowcaseBoundMedia[] {
  const list: ShowcaseBoundMedia[] = [];
  const bySourceAssetId = new Map<string, ShowcaseBoundMedia>();
  const seenAssets = new Set<string>();
  const isUserManual = project.outline?.playbookId === 'user-manual';

  for (const img of project.uploadedImages ?? []) {
    if (img.isLogo && isUserManual) continue;
    const item: ShowcaseBoundMedia = {
      asset: img.assetRelPath,
      name: img.name,
      mediaType: 'image',
      ...(img.sourceAssetId ? { assetId: img.sourceAssetId } : {}),
      width: img.width ?? img.visionSummary?.width,
      height: img.height ?? img.visionSummary?.height,
      visionSummary: img.visionSummary,
    };
    list.push(item);
    seenAssets.add(item.asset);
    if (img.sourceAssetId) {
      bySourceAssetId.set(img.sourceAssetId, item);
    }
  }
  for (const vid of project.uploadedVideos ?? []) {
    const item: ShowcaseBoundMedia = {
      asset: vid.assetRelPath,
      name: vid.name,
      mediaType: 'video',
      poster: vid.posterRelPath,
      width: vid.width,
      height: vid.height,
      visionSummary: vid.visionSummary,
    };
    list.push(item);
    seenAssets.add(item.asset);
  }

  // Merge outline slideSpec.assetRefs (reuse materialized uploadedImages when present; otherwise carry asset://<id>)
  const visibleLibById = new Map<string, LibraryAssetRecord>();
  for (const rec of libraryRecords ?? []) {
    if (isAssetVisibleForWiki(rec, project.wikiId)) {
      visibleLibById.set(rec.id, rec);
    }
  }

  for (const ref of slideSpec?.assetRefs ?? []) {
    if (!ref || !isSafeAssetId(ref.assetId)) continue;
    if (ref.role === 'icon') continue;
    if (ref.role === 'logo' && isUserManual) continue;

    const libRec = visibleLibById.get(ref.assetId);
    const existing = bySourceAssetId.get(ref.assetId);
    if (existing) {
      // Enrich already-materialized uploadedImage with any fresher library dimensions / visionSummary
      if (libRec) {
        if (!existing.width && (libRec.width ?? libRec.visionSummary?.width)) {
          existing.width = libRec.width ?? libRec.visionSummary?.width;
        }
        if (!existing.height && (libRec.height ?? libRec.visionSummary?.height)) {
          existing.height = libRec.height ?? libRec.visionSummary?.height;
        }
        if (!existing.visionSummary && libRec.visionSummary) {
          existing.visionSummary = libRec.visionSummary;
        }
      }
      continue;
    }

    if (libraryRecords && !libRec) {
      // Library catalog was provided and this ref is missing or out-of-scope: skip cleanly
      continue;
    }
    if (libRec && (libRec.kind === 'icon' || (libRec.kind === 'logo' && isUserManual))) {
      continue;
    }

    const logicalUri = `asset://${ref.assetId}`;
    if (seenAssets.has(logicalUri)) continue;
    seenAssets.add(logicalUri);

    const item: ShowcaseBoundMedia = {
      asset: logicalUri,
      assetId: ref.assetId,
      name: libRec?.name || ref.note?.trim() || ref.assetId,
      mediaType: 'image',
      width: libRec?.width ?? libRec?.visionSummary?.width,
      height: libRec?.height ?? libRec?.visionSummary?.height,
      visionSummary: libRec?.visionSummary,
    };
    list.push(item);
    bySourceAssetId.set(ref.assetId, item);
  }

  return list;
}

function extractPointsList(spec: StudioOutlineSlide): string[] {
  return (spec.pointsMarkdown || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean);
}

function matchBestMediaForSlide(
  allMedia: ShowcaseBoundMedia[],
  slideSpec: StudioOutlineSlide,
  outlineSlides: StudioOutlineSlide[],
  slideIndex: number,
): ShowcaseBoundMedia | undefined {
  if (allMedia.length === 0) return undefined;

  // 0. Explicit Stage 1 outline assetRefs take top priority (screenshot/hero > diagram/background, required first)
  if (slideSpec.assetRefs && slideSpec.assetRefs.length > 0) {
    const roleRank = (role: string) =>
      role === 'screenshot' ? 3 : role === 'hero' ? 2 : role === 'diagram' || role === 'background' ? 1 : 0;
    const prioritized = [...slideSpec.assetRefs]
      .filter((r) => roleRank(r.role) > 0)
      .sort((a, b) => {
        const reqDiff = (b.required ? 1 : 0) - (a.required ? 1 : 0);
        if (reqDiff !== 0) return reqDiff;
        return roleRank(b.role) - roleRank(a.role);
      });
    for (const ref of prioritized) {
      const hit = allMedia.find(
        (m) => m.assetId === ref.assetId || m.asset === `asset://${ref.assetId}`,
      );
      if (hit) return hit;
    }
  }

  const corpus = [
    slideSpec.title,
    slideSpec.conclusion,
    slideSpec.visualBrief,
    slideSpec.pointsMarkdown,
  ]
    .join(' ')
    .toLowerCase();

  // A fully qualified reference must win over a shorter filename prefix.
  const named = allMedia.find(m => corpus.includes(m.asset.toLowerCase()));
  if (named) return named;
  for (const m of allMedia) {
    const baseName = m.name.toLowerCase();
    const stem = baseName.replace(/\.[a-z0-9]+$/i, '');
    if (
      (baseName.length >= 3 && corpus.includes(baseName)) ||
      (stem.length >= 3 && corpus.includes(stem))
    ) {
      return m;
    }
  }

  // 2. Semantic overlap with visionSummary.screenTitle or visibleControls
  let bestScore = 0;
  let bestHit: ShowcaseBoundMedia | undefined;
  for (const m of allMedia) {
    const vs = m.visionSummary;
    if (!vs) continue;
    let score = 0;
    const st = (vs.screenTitle || '').trim().toLowerCase();
    if (st && st.length >= 2 && corpus.includes(st)) score += 6;
    for (const ctrl of vs.visibleControls ?? []) {
      const c = ctrl.trim().toLowerCase();
      if (c.length >= 2 && corpus.includes(c)) score += 2;
    }
    for (const region of vs.candidateRegions ?? []) {
      const label = region.label.trim().toLowerCase();
      if (label.length >= 2 && corpus.includes(label)) score += 3;
    }
    if (score > bestScore) {
      bestScore = score;
      bestHit = m;
    }
  }
  if (bestHit && bestScore >= 2) return bestHit;

  // 3. Deterministic ordinal assignment across showcase/walkthrough slides
  const mediaSlideIndices = outlineSlides
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) =>
      s.archetype === 'ui-walkthrough' ||
      s.archetype === 'hero-feature' ||
      /截图|界面|窗口|实机|录屏|演示|步骤/.test(`${s.visualBrief} ${s.title}`),
    )
    .map(({ idx }) => idx);
  const rank = mediaSlideIndices.indexOf(slideIndex);
  if (rank >= 0) {
    return allMedia[Math.min(rank, allMedia.length - 1)];
  }
  return allMedia[slideIndex % allMedia.length];
}

/**
 * Determine whether an outline slide should be compiled through `studio-showcase` deterministic primitives.
 * Returns `undefined` when the slide should stay on standard chart or freeform HTML generation.
 */
export function planShowcaseRoute(
  project: StudioProject,
  slideIndex: number,
  slideSpec?: StudioOutlineSlide,
  opts?: { libraryRecords?: LibraryAssetRecord[] },
): ShowcaseRoute | undefined {
  const outline = project.outline;
  const spec = slideSpec ?? outline?.slides[slideIndex];
  if (!outline || !spec || project.kind === 'template') return undefined;

  const layout = (spec.layoutId || '').trim();
  if (STRUCTURAL_LAYOUTS.has(layout) || (!isAutoLayout(layout) && layout !== '')) {
    return undefined;
  }

  const existing = project.slides.find((s) => s.id === spec.id);
  const revision = (existing?.showcase?.revision ?? 0) + 1;
  const playbook = getDeckPlaybook(outline.playbookId);
  const chromeMode = resolveSlideChromeMode(spec, playbook);
  const manual = playbook.id === 'user-manual';
  const allMedia = collectProjectMedia(project, spec, opts?.libraryRecords);
  const intentCorpus = `${spec.title}\n${spec.visualBrief}\n${spec.pointsMarkdown}`;

  // 1. UI Walkthrough (`ui-walkthrough` + uploaded screenshot/video)
  const wantsWalkthrough =
    spec.archetype === 'ui-walkthrough' ||
    (playbook.id === 'user-manual' &&
      allMedia.length > 0 &&
      (spec.screenshot || /步骤|操作|点击|配置|界面|截图|标注|按键|快捷键/.test(intentCorpus)) &&
      spec.archetype !== 'prereq-checklist' &&
      spec.archetype !== 'troubleshoot-faq' &&
      spec.archetype !== 'comparison');

  if (wantsWalkthrough && allMedia.length > 0) {
    const binding = manual ? spec.screenshot : undefined;
    const boundMedia = binding
      ? allMedia.find(m => m.mediaType === 'image' && m.asset === binding.asset)
      : undefined;
    const matched = boundMedia ?? matchBestMediaForSlide(allMedia, spec, outline.slides, slideIndex);
    if (matched) {
      if (binding && boundMedia) {
        matched.visionSummary = {
          screenTitle: matched.visionSummary?.screenTitle ?? '',
          visibleControls: binding.regions.map(r => r.label), suggestedStepHint: matched.visionSummary?.suggestedStepHint ?? '',
          candidateRegions: binding.regions,
        };
      }
      const aspect = inspectAssetAspectRatio(matched.width, matched.height);
      const canFocus = manual && matched.mediaType === 'image' &&
        matched.visionSummary?.candidateRegions?.some(r => usableTarget(r.box));
      if (aspect.isTall && aspect.ratio !== null && !canFocus) {
        return {
          kind: 'tall-asset',
          asset: matched.asset,
          error: tr('P{0} 绑定的截图（{1}，{2}×{3}，高宽比 {4} > {5}）为超长纵向滚动图。为避免缩成不可读细条，请先调用 patch_outline 将本页按上下功能区域拆分为 2～3 页，或改用局部截图。', String(slideIndex + 1).padStart(2, '0'), matched.asset, matched.width, matched.height, aspect.ratio, TALL_ASSET_MAX_ASPECT),
        };
      }
      return {
        kind: 'walkthrough',
        media: matched,
        chromeMode,
        revision,
      };
    }
  }

  // 2. Bento Feature Grid (`bento-grid`)
  const wantsBento =
    spec.archetype === 'bento-grid' ||
    (playbook.id === 'product-showcase' && /\bbento\b|便当盒|特性拼图|多特性矩阵/i.test(intentCorpus));
  if (wantsBento) {
    const usableMedia = allMedia.filter((m) => !inspectAssetAspectRatio(m.width, m.height).isTall);
    return {
      kind: 'bento',
      mediaCandidates: usableMedia,
      chromeMode,
      revision,
    };
  }

  // 3. Hero Feature Window (`hero-feature` with uploaded screenshot/video)
  const wantsHeroWindow =
    spec.archetype === 'hero-feature' &&
    allMedia.length > 0 &&
    (playbook.id === 'product-showcase' ||
      playbook.id === 'business-plan' ||
      (playbook.id === 'tech-review' && /控制台|监控面板|火焰图|看板|终端|dashboard/i.test(intentCorpus)) ||
      /窗口|截图|界面|实机|录屏|演示|window/i.test(intentCorpus));
  if (wantsHeroWindow) {
    const matched = matchBestMediaForSlide(allMedia, spec, outline.slides, slideIndex);
    if (matched) {
      const aspect = inspectAssetAspectRatio(matched.width, matched.height);
      if (aspect.isTall && aspect.ratio !== null) {
        return {
          kind: 'tall-asset',
          asset: matched.asset,
          error: tr('P{0} 绑定的展示截图（{1}，{2}×{3}，高宽比 {4} > {5}）为超长滚动截图，请拆页展示或更换横向界面截图。', String(slideIndex + 1).padStart(2, '0'), matched.asset, matched.width, matched.height, aspect.ratio, TALL_ASSET_MAX_ASPECT),
        };
      }
      return {
        kind: 'hero-window',
        media: matched,
        chromeMode,
        revision,
      };
    }
  }

  return undefined;
}

const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });

const WALKTHROUGH_LLM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['chrome', 'windowTitle', 'markers', 'steps'],
  properties: {
    chrome: { type: 'string', enum: ['macos', 'windows', 'browser', 'clean'] },
    windowTitle: str('窗口标题或浏览器页面名（简短真实）'),
    urlText: str('仅 browser 模式填写简短地址栏文本，其余传空字符串'),
    markers: {
      type: 'array',
      description: '截图序号打点（1..5 项，与 steps 编号对应；仅在有明确 regionIdx 时填 regionIdx，不确定传 -1 自动无框降级）',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['num', 'label', 'regionIdx', 'anchor'],
        properties: {
          num: int('1-based 序号（1..5）'),
          label: str('真实控件/按钮名（严禁编造视觉摘要之外的按钮）'),
          regionIdx: int('对应候选区域 candidateRegions 的 0-based 下标；无把握或无候选框必须填 -1'),
          anchor: { type: 'string', enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right'] },
        },
      },
    },
    steps: {
      type: 'array',
      description: '右侧步骤卡片（1..5 步，动词祈使句，引用真实控件名用【】）',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['num', 'action', 'menuPath', 'keys', 'expected'],
        properties: {
          num: int('1-based 步骤编号'),
          action: str('单步具体操作指令（≤34 字）'),
          menuPath: { type: 'array', items: str('菜单层级节点，无则传空数组') },
          keys: { type: 'array', items: str('快捷键单个按键名如 Cmd / Shift / K，无则传空数组') },
          expected: str('完成本步后的界面反馈（≤26 字，无则传空字符串）'),
        },
      },
    },
    noticeTone: { type: 'string', enum: ['none', 'tip', 'warn'] },
    noticeText: str('可选防坑警告或前置提示（≤42 字，noticeTone=none 时传空字符串）'),
  },
};

const HERO_WINDOW_LLM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['layout', 'chrome', 'windowTitle', 'urlText', 'caption', 'highlights'],
  properties: {
    layout: { type: 'string', enum: ['full', 'split-8-4'] },
    chrome: { type: 'string', enum: ['macos', 'windows', 'browser', 'clean'] },
    windowTitle: str('窗口标题（≤24 字）'),
    urlText: str('browser 模式地址栏，其余传空字符串'),
    caption: str('窗口底部一句话真实画面注脚（≤28 字，可空）'),
    highlights: {
      type: 'array',
      description: '当 layout=split-8-4 时右侧最多 3 条极简亮点要点；layout=full 时传空数组',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['num', 'action', 'expected'],
        properties: {
          num: int('1..3'),
          action: str('精炼价值短句（≤18 字）'),
          expected: str('一句实机体验或量化支撑（≤28 字）'),
        },
      },
    },
  },
};

const BENTO_LLM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['preset', 'cells'],
  properties: {
    preset: { type: 'string', enum: ['hero-left-3', 'top-2-bottom-3', 'mosaic-4'] },
    cells: {
      type: 'array',
      description: '4 或 5 个 Bento 特性单元格（首格为主视觉核心特性，可绑定 mediaIdx）',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'metric', 'tag', 'caption', 'mediaIdx', 'chrome', 'windowTitle'],
        properties: {
          title: str('特性短标题（≤12 字）'),
          metric: str('可选核心指标如 < 50ms / 99.9%，无则传空字符串'),
          tag: str('可选短标签（≤6 字），无则传空字符串'),
          caption: str('精炼白话价值说明（≤32 字）'),
          mediaIdx: int('绑定候选截图/视频的 0-based 下标（仅首格或最多 1 格绑定真实截图，不绑定传 -1）'),
          chrome: { type: 'string', enum: ['macos', 'windows', 'browser', 'clean'] },
          windowTitle: str('绑定截图时的简短窗口名，未绑定传空字符串'),
        },
      },
    },
  },
};

export const SHOWCASE_SYSTEM_PROMPT =
  '你是产品展示与操作手册结构化视觉规格生成器。严格依据输入的大纲要点、参考资料与真实截图视觉摘要填写 JSON，严禁编造截图上不存在的按钮名、菜单项或虚假数字。禁止使用 AI 翻案腔与空洞口号。';

function formatMediaVisionForShowcasePrompt(media: ShowcaseBoundMedia): string {
  const lines = [
    `绑定媒体：${media.asset}（${media.mediaType}${media.width && media.height ? `，${media.width}×${media.height}` : ''}，原文件名 ${media.name}）`,
  ];
  const vs = media.visionSummary;
  if (!vs) {
    lines.push('视觉摘要：无可用视觉坐标（所有 marker 的 regionIdx 必须填 -1，仅依靠右侧清晰方位描述引导）。');
    return lines.join('\n');
  }
  if (vs.screenTitle) lines.push(`识别界面名：${vs.screenTitle}`);
  if (vs.visibleControls?.length) {
    lines.push(`真实可见控件名（引用按钮/页签必须与此一致）：${vs.visibleControls.join('、')}`);
  }
  if (vs.suggestedStepHint) lines.push(`界面状态提示：${vs.suggestedStepHint}`);
  if (vs.candidateRegions?.length) {
    lines.push(
      '候选交互区域 candidateRegions（0-based 下标 -> 标签 与 归一化 box）：\n' +
        vs.candidateRegions
          .map((r, i) => `  [${i}] ${r.label} -> [${r.box.join(', ')}]`)
          .join('\n'),
    );
  } else {
    lines.push('候选交互区域：空（所有 marker 的 regionIdx 必须填 -1）。');
  }
  return lines.join('\n');
}

function referencedMarkers(
  stepCount: number,
  regions: StudioMediaCandidateRegion[],
  rawMarkers: Record<string, unknown>[],
  locale: UiLocale,
): ShowcaseCalloutMarker[] {
  const usedNums = new Set<number>();
  const markers: ShowcaseCalloutMarker[] = [];
  for (const m of rawMarkers.slice(0, stepCount)) {
    const num = Number(m.num);
    if (!Number.isInteger(num) || num < 1 || num > stepCount || usedNums.has(num)) continue;
    usedNums.add(num);
    const rIdx = Number(m.regionIdx);
    const cand = Number.isInteger(rIdx) && rIdx >= 0 && rIdx < regions.length ? regions[rIdx] : undefined;
    const box: NormalizedBox | undefined =
      cand && isValidNormalizedBox(cand.box) ? cand.box : undefined;
    const label = String(m.label || cand?.label || translateFor(locale, '步骤 {0}', num)).trim();
    const anchor: CalloutBadgeAnchor =
      m.anchor === 'top-right' || m.anchor === 'bottom-left' || m.anchor === 'bottom-right'
        ? m.anchor
        : 'top-left';
    if (box) {
      markers.push({ num, label, box, anchor });
    }
  }
  return markers;
}

export async function generateShowcaseSlideFromRoute(params: {
  route: Exclude<ShowcaseRoute, { kind: 'tall-asset' }>;
  outline: StudioOutline;
  slideIndex: number;
  slideSpec: StudioOutlineSlide;
  brief: DeckBrief;
  extraInstruction?: string;
  wikiStanceBlock?: string;
  project?: StudioProject;
  visibleRecords?: LibraryAssetRecord[];
  materializeAsset?: (assetId: string) => Promise<{
    assetRelPath: string;
    asset: LibraryAssetRecord;
  } | null>;
  askJson: (
    staticPrefix: string,
    dynamicSuffix: string,
    schema: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
}): Promise<{ sectionHtml: string; showcase: StudioShowcaseComposition }> {
  const { route, outline, slideIndex, slideSpec, brief } = params;
  const locale = deckTextLanguage([slideSpec.title, slideSpec.pointsMarkdown, slideSpec.conclusion, outline.projectName].filter(Boolean).join(' '));
  const specPoints = extractPointsList(slideSpec);
  const briefExcerpt = [brief.background, brief.notes, ...brief.files.map((f) => f.text.slice(0, 1800))]
    .filter(Boolean)
    .join('\n')
    .slice(0, 4500);

  let spec: ShowcaseSpec;

  if (route.kind === 'walkthrough') {
    const regions = route.media.visionSummary?.candidateRegions ?? [];
    const manualImage = outline.playbookId === 'user-manual' && route.media.mediaType === 'image';
    const raw = await params.askJson(
      `操作手册步骤与界面标注规格（showcase.v1 · split-7-5）。左侧应用窗口截图，右侧编号操作步骤轨、菜单面包屑与实体快捷键。`,
      [
        `项目：${outline.projectName}｜第 ${slideIndex + 1}/${outline.slides.length} 页`,
        `标题：${slideSpec.title}`,
        `要点：${slideSpec.pointsMarkdown}`,
        `视觉意图：${slideSpec.visualBrief}`,
        formatMediaVisionForShowcasePrompt(route.media),
        ...(manualImage ? ['按真实操作顺序编排。动作中用【控件原文】指明目标，marker.num 对应步骤号，regionIdx 对应原图区域。系统自动裁切截图、放大小控件并标注，勿把坐标、放大倍数或排版指令写入步骤。'] : []),
        ...(briefExcerpt ? [`参考资料节选：\n${briefExcerpt}`] : []),
        ...(params.wikiStanceBlock ? [params.wikiStanceBlock] : []),
        ...(params.extraInstruction ? [`附加要求：${params.extraInstruction}`] : []),
      ].join('\n\n'),
      WALKTHROUGH_LLM_SCHEMA,
    );

    const rawSteps = Array.isArray(raw.steps) ? (raw.steps as Record<string, unknown>[]) : [];
    const steps: ShowcaseStepItem[] = rawSteps
      .slice(0, 5)
      .map((s, idx) => {
        const num = idx + 1;
        const action = String(s.action || specPoints[idx] || translateFor(locale, '执行步骤 {0}', num)).trim();
        const menuPath = Array.isArray(s.menuPath)
          ? s.menuPath.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4)
          : [];
        const keys = Array.isArray(s.keys)
          ? s.keys.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4)
          : [];
        const expected = String(s.expected || '').trim();
        return {
          num,
          action,
          ...(menuPath.length > 0 ? { menuPath } : {}),
          ...(keys.length > 0 ? { keys } : {}),
          ...(expected ? { expected } : {}),
        };
      });
    if (steps.length === 0) {
      const fallback = specPoints.length ? specPoints.slice(0, manualImage ? 5 : 1) : [slideSpec.title];
      fallback.forEach((action, i) => steps.push({ num: i + 1, action }));
    }

    const rawMarkers = Array.isArray(raw.markers) ? (raw.markers as Record<string, unknown>[]) : [];
    const markers = manualImage
      ? matchStepMarkers(steps, regions, rawMarkers)
      : referencedMarkers(steps.length, regions, rawMarkers, locale);
    if (manualImage && markers.length === 0 && inspectAssetAspectRatio(route.media.width, route.media.height).isTall) {
      throw new ShowcaseError(
        'TALL_ASSET',
        tr('P{0} 的超长纵向截图（{1}）未能将步骤与已识别控件匹配，无法自动确定局部裁切区域；请在步骤中用【控件原文】准确引用可见控件，或调用 patch_outline 拆页/改用局部截图。', String(slideIndex + 1).padStart(2, '0'), route.media.asset),
      );
    }

    const chrome: WindowChromeKind =
      raw.chrome === 'windows' || raw.chrome === 'browser' || raw.chrome === 'clean'
        ? raw.chrome
        : 'macos';
    const windowTitle = String(raw.windowTitle || route.media.visionSummary?.screenTitle || '').trim();
    const urlText = String(raw.urlText || '').trim();

    const mediaBlock = {
      id: 'b1', asset: route.media.asset, mediaType: route.media.mediaType, chrome,
      ...(route.media.poster ? { poster: route.media.poster } : {}),
      ...(route.media.width ? { assetWidth: route.media.width } : {}),
      ...(route.media.height ? { assetHeight: route.media.height } : {}),
      ...(windowTitle ? { windowTitle } : {}),
      ...(urlText ? { urlText } : {}),
    };
    const leftBlock: ShowcaseBlock = markers.length
      ? { ...mediaBlock, kind: 'ui-callout', markers, ...(manualImage ? { autoFocus: true } : {}) }
      : { ...mediaBlock, kind: 'window-frame' };

    const noticeTone = raw.noticeTone === 'warn' ? 'warn' : raw.noticeTone === 'tip' ? 'tip' : null;
    const noticeText = String(raw.noticeText || '').trim();

    spec = {
      version: SHOWCASE_RENDERER_VERSION,
      layout: 'split-7-5',
      blocks: [
        leftBlock,
        {
          id: 'b2',
          kind: 'step-rail',
          steps,
          ...(noticeTone && noticeText ? { notice: { tone: noticeTone, text: noticeText } } : {}),
        },
      ],
    };
  } else if (route.kind === 'hero-window') {
    const raw = await params.askJson(
      `产品介绍大视觉窗口特写规格（showcase.v1 · hero-feature）。保持高留白克制，严禁堆砌长句。`,
      [
        `项目：${outline.projectName}｜第 ${slideIndex + 1}/${outline.slides.length} 页`,
        `标题：${slideSpec.title}`,
        `要点：${slideSpec.pointsMarkdown}`,
        `视觉意图：${slideSpec.visualBrief}`,
        formatMediaVisionForShowcasePrompt(route.media),
        ...(briefExcerpt ? [`参考资料节选：\n${briefExcerpt}`] : []),
        ...(params.extraInstruction ? [`附加要求：${params.extraInstruction}`] : []),
      ].join('\n\n'),
      HERO_WINDOW_LLM_SCHEMA,
    );

    const chrome: WindowChromeKind =
      raw.chrome === 'windows' || raw.chrome === 'browser' || raw.chrome === 'clean'
        ? raw.chrome
        : 'macos';
    const windowTitle = String(raw.windowTitle || route.media.visionSummary?.screenTitle || outline.brandName).trim();
    const urlText = String(raw.urlText || '').trim();
    const caption = String(raw.caption || '').trim();
    const rawHighlights = Array.isArray(raw.highlights)
      ? (raw.highlights as Record<string, unknown>[]).slice(0, 3)
      : [];
    const wantSplit = raw.layout === 'split-8-4' && rawHighlights.length > 0;

    const winBlock: ShowcaseBlock = {
      id: 'b1',
      kind: 'window-frame',
      asset: route.media.asset,
      mediaType: route.media.mediaType,
      ...(route.media.poster ? { poster: route.media.poster } : {}),
      ...(route.media.width ? { assetWidth: route.media.width } : {}),
      ...(route.media.height ? { assetHeight: route.media.height } : {}),
      chrome,
      ...(windowTitle ? { windowTitle } : {}),
      ...(urlText ? { urlText } : {}),
      ...(caption ? { caption } : {}),
    };

    spec = wantSplit
      ? {
          version: SHOWCASE_RENDERER_VERSION,
          layout: 'split-8-4',
          blocks: [
            winBlock,
            {
              id: 'b2',
              kind: 'step-rail',
              steps: rawHighlights.map((h, i) => ({
                num: i + 1,
                action: String(h.action || specPoints[i] || translateFor(locale, '亮点 {0}', i + 1)).trim(),
                ...(String(h.expected || '').trim() ? { expected: String(h.expected).trim() } : {}),
              })),
            },
          ],
        }
      : {
          version: SHOWCASE_RENDERER_VERSION,
          layout: 'full',
          blocks: [winBlock],
        };
  } else {
    // Bento showcase
    const mediaListText =
      route.mediaCandidates.length > 0
        ? '可绑定真实媒体列表（mediaIdx 0-based）：\n' +
          route.mediaCandidates
            .map(
              (m, i) =>
                `  [${i}] ${m.asset}（${m.mediaType}${m.visionSummary?.screenTitle ? ` · ${m.visionSummary.screenTitle}` : ''}）`,
            )
            .join('\n')
        : '无上传截图（所有单元格 mediaIdx 均填 -1）。';

    const raw = await params.askJson(
      `产品介绍 12 列 Bento 特性拼图规格（showcase.v1 · bento-showcase）。每个单元格聚焦单一硬核指标或特性亮点。`,
      [
        `项目：${outline.projectName}｜第 ${slideIndex + 1}/${outline.slides.length} 页`,
        `标题：${slideSpec.title}`,
        `要点：${slideSpec.pointsMarkdown}`,
        `视觉意图：${slideSpec.visualBrief}`,
        mediaListText,
        ...(briefExcerpt ? [`参考资料节选：\n${briefExcerpt}`] : []),
        ...(params.extraInstruction ? [`附加要求：${params.extraInstruction}`] : []),
      ].join('\n\n'),
      BENTO_LLM_SCHEMA,
    );

    const preset: BentoPreset =
      raw.preset === 'top-2-bottom-3' || raw.preset === 'mosaic-4'
        ? raw.preset
        : 'hero-left-3';
    const rawCells = Array.isArray(raw.cells) ? (raw.cells as Record<string, unknown>[]) : [];
    const targetMax = preset === 'top-2-bottom-3' ? 5 : 4;
    const cells: ShowcaseBentoCell[] = rawCells.slice(0, targetMax).map((c, idx) => {
      const mIdx = Number(c.mediaIdx);
      const bound =
        idx === 0 && Number.isInteger(mIdx) && mIdx >= 0 && mIdx < route.mediaCandidates.length
          ? route.mediaCandidates[mIdx]
          : undefined;
      const chrome: WindowChromeKind =
        c.chrome === 'windows' || c.chrome === 'browser' || c.chrome === 'clean'
          ? c.chrome
          : 'macos';
      return {
        title: String(c.title || specPoints[idx] || translateFor(locale, '特性 {0}', idx + 1)).trim(),
        ...(String(c.metric || '').trim() ? { metric: String(c.metric).trim() } : {}),
        ...(String(c.tag || '').trim() ? { tag: String(c.tag).trim() } : {}),
        caption: String(c.caption || '').trim(),
        ...(bound
          ? {
              asset: bound.asset,
              mediaType: bound.mediaType,
              ...(bound.poster ? { poster: bound.poster } : {}),
              ...(bound.width ? { assetWidth: bound.width } : {}),
              ...(bound.height ? { assetHeight: bound.height } : {}),
              chrome,
              ...(String(c.windowTitle || bound.visionSummary?.screenTitle || '').trim()
                ? { windowTitle: String(c.windowTitle || bound.visionSummary?.screenTitle || '').trim() }
                : {}),
            }
          : {}),
      };
    });

    while (cells.length < 2) {
      cells.push({
        title: specPoints[cells.length] || translateFor(locale, '核心能力 {0}', cells.length + 1),
        caption: slideSpec.conclusion || slideSpec.visualBrief,
      });
    }

    spec = {
      version: SHOWCASE_RENDERER_VERSION,
      layout: 'full',
      blocks: [
        {
          id: 'b1',
          kind: 'bento-showcase',
          preset: cells.length >= 5 ? 'top-2-bottom-3' : preset === 'top-2-bottom-3' ? 'mosaic-4' : preset,
          cells,
        },
      ],
    };
  }

  if (params.materializeAsset) {
    const resolved = await materializeShowcaseSpecAssets(spec, {
      project: params.project,
      visibleRecords: params.visibleRecords,
      materializeAsset: params.materializeAsset,
    });
    spec = resolved.spec;
  }

  if (locale === 'en') spec.locale = locale;
  return compileShowcasePage({
    styleId: outline.styleId,
    themeOverrides: outline.themeOverrides,
    projectName: outline.projectName,
    brandName: outline.brandName,
    slideIndex,
    totalSlides: outline.slides.length,
    slideId: slideSpec.id,
    chapter: slideSpec.chapter,
    title: slideSpec.title,
    conclusion: slideSpec.conclusion,
    chromeMode: route.chromeMode,
    revision: route.revision,
    spec,
  });
}
