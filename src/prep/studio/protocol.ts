// The postMessage protocol between StudioPage and the canvas iframe (resources/ppt-studio/runtime/studio-guest.js).
// Guest data is untrusted input: these types say what the guest sends, and the handler still
// checks each field before using it.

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
  | { type: 'write-sidecar'; file: string; content: string }
  | { type: 'undo-slide'; slideIndex: number }
  | { type: 'redo-slide'; slideIndex: number }
  | { type: 'present-exit' }
  | { type: 'present-blackout' };

export type CanvasCommand =
  | { __studioCmd: 'set-mode'; mode: 'edit' | 'preview' | 'present' }
  | { __studioCmd: 'goto'; index: number }
  | { __studioCmd: 'step'; delta: number }
  | { __studioCmd: 'clear-selection' }
  | { __studioCmd: 'open-local-file'; slotId: string }
  | { __studioCmd: 'enter-reframe'; slotId: string }
  | { __studioCmd: 'toggle-slot-video'; slotId: string }
  | { __studioCmd: 'pause-all-videos'; reset?: boolean }
  | { __studioCmd: 'replace-section'; index: number; sectionHtml: string }
  | { __studioCmd: 'sync-sections'; sections: string[] }
  | { __studioCmd: 'adjust-font-size'; deltaPx: number }
  | { __studioCmd: 'delete-selected' };

const GUEST_TYPES = new Set<GuestMessage['type']>([
  'ready',
  'slidechange',
  'block-selected',
  'selection-cleared',
  'section-edited',
  'section-replaced',
  'deck-mutated',
  'pick-slot',
  'drop-slot-video',
  'write-sidecar',
  'undo-slide',
  'redo-slide',
  'present-exit',
  'present-blackout',
]);

function isFiniteInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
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
