// The postMessage protocol between StudioPage and the canvas iframe (resources/ppt-studio/runtime/studio-guest.js).
// Guest data is untrusted input: these types say what the guest sends, and the handler still
// checks each field before using it.

import type { CanvasSyncCommand } from '../../../electron/studio-canvas-sync';
import type { StudioPointBoxMetrics, StudioChartRef } from '../../../electron/types';

export interface LiveIssue {
  why: string;
  text: string;
}

export interface CanvasRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PointGeometry {
  anchorId: number;
  clickX: number;
  clickY: number;
  rect: CanvasRect;
}

// A rail edit made inside the canvas, as deck-stage's dc-op describes it.
export interface RailOp {
  op?: string;
  index?: number;
  from?: number;
  to?: number;
}

export type GuestMessage =
  | { type: 'ready'; index: number; total: number }
  | { type: 'slidechange'; index: number; total: number; reason?: string; issues?: LiveIssue[] }
  | {
      type: 'block-selected';
      kind?: 'element' | 'image-slot';
      slideIndex?: number;
      label?: string;
      text?: string;
      slotId?: string;
      tagName?: string;
      domPath?: string;
      inlineStyle?: string;
      outerHtmlSnippet?: string;
      src?: string;
      media?: 'image' | 'video';
      poster?: string;
      autoplay?: boolean;
      loop?: boolean;
      muted?: boolean;
      fit?: 'contain' | 'cover';
      durationSec?: number;
      playing?: boolean;
      userSource?: boolean;
      placeholder?: string;
      canEditText?: boolean;
      canStepGroup?: boolean;
      canDelete?: boolean;
      fontSize?: number;
      hasOverflow?: boolean;
      issues?: LiveIssue[];
      rect?: CanvasRect;
    }
  | { type: 'block-geometry'; rect: CanvasRect }
  | { type: 'selection-cleared' }
  | { type: 'section-edited'; slideIndex: number; sectionHtml: string; reason?: string; issues?: LiveIssue[] }
  | { type: 'section-replaced'; index: number; issues?: LiveIssue[] }
  | { type: 'deck-mutated'; sections: string[]; op?: RailOp; activeIndex?: number }
  | {
      type: 'pick-slot';
      slotId: string;
      media?: 'image' | 'video';
      slideIndex?: number;
      prompt?: string;
      placeholder?: string;
      userSource?: boolean;
    }
  | { type: 'drop-slot-video'; slotId: string; file?: File }
  | { type: 'slot-asset-drop'; slotId: string; assetId: string }
  | { type: 'write-sidecar'; file: string; content: string }
  | { type: 'undo-slide'; slideIndex: number }
  | { type: 'redo-slide'; slideIndex: number }
  | { type: 'present-exit' }
  | { type: 'present-blackout' }
  | ({
      type: 'point-pick';
      slideIndex: number;
      slideId?: string;
      elementPath: number[];
      parentPath?: number[];
      parentRole?: string;
      tagName?: string;
      domPath?: string;
      inlineStyle?: string;
      role: string;
      text: string;
      slotId?: string;
      assetId?: string;
      iconId?: string;
      outerHtmlSnippet?: string;
      boxMetrics?: StudioPointBoxMetrics;
    } & PointGeometry & Partial<StudioChartRef>)
  | { type: 'chart-hint' }
  | ({ type: 'point-geometry' } & PointGeometry)
  | { type: 'point-clear' }
  | { type: 'open-search' }
  | { type: 'point-escape' };

export type CanvasCommand =
  | CanvasSyncCommand
  | { __studioCmd: 'expand-point-target'; anchorId: number }
  | { __studioCmd: 'clear-point-target' }
  | { __studioCmd: 'step'; delta: number }
  | { __studioCmd: 'clear-selection' }
  | { __studioCmd: 'open-local-file'; slotId: string }
  | { __studioCmd: 'enter-reframe'; slotId: string }
  | { __studioCmd: 'toggle-slot-video'; slotId: string }
  | { __studioCmd: 'pause-all-videos'; reset?: boolean }
  | { __studioCmd: 'adjust-font-size'; deltaPx: number }
  | { __studioCmd: 'delete-selected' };

const GUEST_TYPES = new Set<GuestMessage['type']>([
  'ready',
  'slidechange',
  'block-selected',
  'block-geometry',
  'selection-cleared',
  'section-edited',
  'section-replaced',
  'deck-mutated',
  'pick-slot',
  'drop-slot-video',
  'slot-asset-drop',
  'write-sidecar',
  'undo-slide',
  'redo-slide',
  'present-exit',
  'present-blackout',
  'point-pick',
  'chart-hint',
  'point-geometry',
  'point-clear',
  'point-escape',
  'open-search',
]);

function isFiniteInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

const SAFE_GUEST_ASSET_ID_RE = /^ast_[a-zA-Z0-9_-]{1,60}$/;
const SAFE_GUEST_ICON_ID_RE = /^(?:ast_[a-zA-Z0-9_-]{1,60}|builtin:[a-z0-9][a-z0-9_-]{0,63})$/;

function readSafeGuestAssetId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_GUEST_ASSET_ID_RE.test(trimmed) ? trimmed : undefined;
}

function readSafeGuestIconId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_GUEST_ICON_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function readGuestMessage(data: unknown): GuestMessage | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (d.__studio !== true || typeof d.type !== 'string') return null;
  if (!GUEST_TYPES.has(d.type as GuestMessage['type'])) return null;

  switch (d.type) {
    case 'ready':
      if (!isFiniteInt(d.index) || !isFiniteInt(d.total) || d.index < 0 || d.total < 0) return null;
      return { type: 'ready', index: d.index, total: d.total };
    case 'slidechange':
      if (!isFiniteInt(d.index) || !isFiniteInt(d.total) || d.index < 0 || d.total < 0) return null;
      if (d.reason !== undefined && typeof d.reason !== 'string') return null;
      return {
        type: 'slidechange',
        index: d.index,
        total: d.total,
        ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
        ...(d.issues !== undefined ? { issues: issuesOf(d.issues) } : {}),
      };
    case 'block-selected': {
      if (d.kind !== undefined && d.kind !== 'element' && d.kind !== 'image-slot') return null;
      if (d.slideIndex !== undefined && !isFiniteInt(d.slideIndex)) return null;
      if (d.media !== undefined && d.media !== 'image' && d.media !== 'video') return null;
      if (d.fit !== undefined && d.fit !== 'contain' && d.fit !== 'cover') return null;
      return data as GuestMessage;
    }
    case 'block-geometry': {
      const rect = d.rect as Partial<CanvasRect> | undefined;
      if (!rect || ![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite)) return null;
      return { type: 'block-geometry', rect: sanitizeRect(rect) };
    }
    case 'selection-cleared':
      return { type: 'selection-cleared' };
    case 'section-edited':
      if (!isFiniteInt(d.slideIndex) || d.slideIndex < 0 || typeof d.sectionHtml !== 'string') return null;
      if (d.reason !== undefined && typeof d.reason !== 'string') return null;
      return {
        type: 'section-edited',
        slideIndex: d.slideIndex,
        sectionHtml: d.sectionHtml,
        ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
        ...(d.issues !== undefined ? { issues: issuesOf(d.issues) } : {}),
      };
    case 'section-replaced':
      if (!isFiniteInt(d.index) || d.index < 0) return null;
      return {
        type: 'section-replaced',
        index: d.index,
        ...(d.issues !== undefined ? { issues: issuesOf(d.issues) } : {}),
      };
    case 'deck-mutated':
      if (!Array.isArray(d.sections) || !d.sections.every((s) => typeof s === 'string')) return null;
      if (d.activeIndex !== undefined && !isFiniteInt(d.activeIndex)) return null;
      if (d.op !== undefined && (!d.op || typeof d.op !== 'object' || Array.isArray(d.op))) return null;
      return {
        type: 'deck-mutated',
        sections: d.sections as string[],
        ...(d.op ? { op: d.op as RailOp } : {}),
        ...(typeof d.activeIndex === 'number' ? { activeIndex: d.activeIndex } : {}),
      };
    case 'pick-slot':
      if (typeof d.slotId !== 'string' || !d.slotId.trim()) return null;
      if (d.media !== undefined && d.media !== 'image' && d.media !== 'video') return null;
      if (d.slideIndex !== undefined && !isFiniteInt(d.slideIndex)) return null;
      return {
        type: 'pick-slot',
        slotId: d.slotId,
        ...(d.media ? { media: d.media } : {}),
        ...(typeof d.slideIndex === 'number' ? { slideIndex: d.slideIndex } : {}),
        ...(typeof d.prompt === 'string' ? { prompt: d.prompt } : {}),
        ...(typeof d.placeholder === 'string' ? { placeholder: d.placeholder } : {}),
        ...(typeof d.userSource === 'boolean' ? { userSource: d.userSource } : {}),
      };
    case 'drop-slot-video':
      if (typeof d.slotId !== 'string' || !d.slotId.trim()) return null;
      return {
        type: 'drop-slot-video',
        slotId: d.slotId,
        ...(typeof File !== 'undefined' && d.file instanceof File ? { file: d.file } : {}),
      };
    case 'slot-asset-drop': {
      const slotId = typeof d.slotId === 'string' ? d.slotId.trim() : '';
      const assetId = readSafeGuestAssetId(d.assetId);
      if (!slotId || slotId.length > 120 || /[\s\u0000-\u001f\u007f]/.test(slotId) || !assetId) {
        return null;
      }
      return { type: 'slot-asset-drop', slotId, assetId };
    }
    case 'write-sidecar':
      if (typeof d.file !== 'string' || !d.file.trim() || typeof d.content !== 'string') return null;
      return { type: 'write-sidecar', file: d.file, content: d.content };
    case 'undo-slide':
      if (!isFiniteInt(d.slideIndex) || d.slideIndex < 0) return null;
      return { type: 'undo-slide', slideIndex: d.slideIndex };
    case 'redo-slide':
      if (!isFiniteInt(d.slideIndex) || d.slideIndex < 0) return null;
      return { type: 'redo-slide', slideIndex: d.slideIndex };
    case 'present-exit':
      return { type: 'present-exit' };
    case 'present-blackout':
      return { type: 'present-blackout' };
    case 'chart-hint':
      return { type: 'chart-hint' };
    case 'point-geometry':
    case 'point-pick': {
      if (!isFiniteInt(d.anchorId) || d.anchorId < 1 || !Number.isFinite(d.clickX) || !Number.isFinite(d.clickY)) {
        return null;
      }
      const geometry: PointGeometry = {
        anchorId: d.anchorId,
        clickX: Math.round(Number(d.clickX)),
        clickY: Math.round(Number(d.clickY)),
        rect: sanitizeRect(d.rect),
      };
      if (d.type === 'point-geometry') return { type: 'point-geometry', ...geometry };
      if (
        !isFiniteInt(d.slideIndex) ||
        d.slideIndex < 0 ||
        (d.slideId !== undefined && (typeof d.slideId !== 'string' || !d.slideId.trim())) ||
        !Array.isArray(d.elementPath) ||
        d.elementPath.length === 0 ||
        !d.elementPath.every((n) => isFiniteInt(n) && n >= 0)
      ) {
        return null;
      }
      const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z][\w-]{0,47}$/.test(id);
      let chart: StudioChartRef | undefined;
      if ([d.blockId, d.partId, d.compositionRevision, d.compositionKey].some(v => v !== undefined)) {
        if (!validId(d.blockId) || (d.partId !== undefined && !validId(d.partId)) ||
            !isFiniteInt(d.compositionRevision) || d.compositionRevision < 1 ||
            typeof d.compositionKey !== 'string' || !/^[a-f0-9]{24}$/.test(d.compositionKey)) return null;
        chart = { blockId: d.blockId, partId: d.partId, compositionRevision: d.compositionRevision, compositionKey: d.compositionKey };
      }
      const parentPath =
        Array.isArray(d.parentPath) && d.parentPath.every((n) => isFiniteInt(n) && n >= 0) && d.parentPath.length > 0
          ? (d.parentPath as number[])
          : undefined;
      const assetId = readSafeGuestAssetId(d.assetId);
      const iconId = readSafeGuestIconId(d.iconId);
      return {
        type: 'point-pick',
        ...geometry,
        ...chart,
        slideIndex: d.slideIndex,
        slideId: d.slideId,
        elementPath: d.elementPath as number[],
        ...(parentPath ? { parentPath } : {}),
        ...(typeof d.parentRole === 'string' && d.parentRole.trim() ? { parentRole: d.parentRole } : {}),
        ...(typeof d.tagName === 'string' ? { tagName: d.tagName } : {}),
        ...(typeof d.domPath === 'string' && d.domPath.trim() ? { domPath: d.domPath } : {}),
        ...(typeof d.inlineStyle === 'string' && d.inlineStyle.trim() ? { inlineStyle: d.inlineStyle } : {}),
        role: typeof d.role === 'string' && d.role.trim() ? d.role : '页面元素',
        text: typeof d.text === 'string' ? d.text : '',
        ...(typeof d.slotId === 'string' && d.slotId.trim() ? { slotId: d.slotId } : {}),
        ...(assetId ? { assetId } : {}),
        ...(iconId ? { iconId } : {}),
        ...(typeof d.outerHtmlSnippet === 'string' ? { outerHtmlSnippet: d.outerHtmlSnippet } : {}),
        ...(d.boxMetrics && typeof d.boxMetrics === 'object' ? { boxMetrics: d.boxMetrics as StudioPointBoxMetrics } : {}),
      };
    }
    case 'point-clear':
      return { type: 'point-clear' };
    case 'open-search':
      return { type: 'open-search' };
    case 'point-escape':
      return { type: 'point-escape' };
    default:
      return null;
  }
}

export function issuesOf(value: unknown): LiveIssue[] {
  if (!Array.isArray(value)) return [];
  const out: LiveIssue[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { why?: unknown; text?: unknown };
    if (typeof rec.why !== 'string' || !rec.why.trim()) continue;
    out.push({
      why: rec.why,
      text: typeof rec.text === 'string' ? rec.text : '',
    });
  }
  return out;
}

export function sanitizeRect(
  value: unknown,
  fallback: CanvasRect = { left: 120, top: 80, width: 200, height: 40 },
): CanvasRect {
  if (!value || typeof value !== 'object') return fallback;
  const r = value as Partial<Record<keyof CanvasRect, unknown>>;
  const num = (v: unknown, def: number) => (typeof v === 'number' && Number.isFinite(v) ? v : def);
  return {
    left: num(r.left, fallback.left),
    top: num(r.top, fallback.top),
    width: Math.max(0, num(r.width, fallback.width)),
    height: Math.max(0, num(r.height, fallback.height)),
  };
}

export interface SelectedCanvasBlock {
  kind: 'element' | 'image-slot';
  slideIndex: number;
  label: string;
  text: string;
  slotId?: string;
  tagName?: string;
  domPath?: string;
  inlineStyle?: string;
  outerHtmlSnippet?: string;
  src?: string;
  media?: 'image' | 'video';
  poster?: string;
  autoplay?: boolean;
  loop?: boolean;
  muted?: boolean;
  fit?: 'contain' | 'cover';
  durationSec?: number;
  playing?: boolean;
  userSource?: boolean;
  placeholder?: string;
  canEditText?: boolean;
  canStepGroup?: boolean;
  canDelete?: boolean;
  fontSize?: number;
  hasOverflow?: boolean;
  issues?: LiveIssue[];
  rect: CanvasRect;
}
