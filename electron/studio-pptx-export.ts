// Zero-dependency high-fidelity editable PPTX writer & alpha-matte engine,
// ported from the verified `solution-ppt` export pipeline (deck_export.js + pptx_writer.mjs + pptx_export.mjs)
// and extended with full OOXML Speaker Notes support for Aside.
//
// Input: a display list per slide in CSS pixels on a 1920×1080 canvas (produced by deck_export.js).
// Output: a .pptx whose objects are native and editable — calibrated text boxes keeping Chrome's exact
// line breaks and baselines, native shapes/gradients/shadows/lines, vector SVG icon groups (<a:custGeom>),
// uncropped original pictures with native <a:srcRect> crop, 2x alpha-matted patches for CSS features
// PowerPoint cannot represent natively, and standard OOXML Speaker Notes.
//
// Scale: 1 CSS px = 6350 EMU (12192000 EMU = 13.333 in / 1920 px) and 1px font = 0.5pt (exact).

import { tr, translateFor } from './i18n';
import { readableEnglishScript } from './pace';
import * as crypto from 'crypto';
import { app, nativeImage } from 'electron';
import * as fs from 'fs';
import { readFile, rename, rm, writeFile } from 'fs/promises';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import * as path from 'path';
import { promisify } from 'util';
import { Worker } from 'worker_threads';
import * as zlib from 'zlib';
import type { PptxWorkerRequest, PptxWorkerResponse } from './pptx-export-worker';
import { deckTextLanguage, getXmlLocalName, MAX_SVG_CONTENT_BYTES, sanitizeSvgContent } from './ppt-styles';
import { getPlaybookNoteTags, resolveEffectivePlaybookProfile } from './studio-playbooks/policies';
import type {
  DeckDeliveryMode,
  DeckPlaybookId,
  SlideCards,
  StudioOutlineSlide,
  StudioSlide,
} from './types';

export const EMU = 6350; // 12192000 EMU (13.333in) / 1920 px
export const PATCH_SCALE = 2; // rasterised pieces are captured at 2x (3840 px across a full slide)

// How PowerPoint (Mac 16) places a line under "exactly" line spacing L, measured by round-tripping
// calibration slides through PowerPoint -> PDF (font size S 24-210px, L/S 0.8-2.2):
//   normal  baseline = 0.75 * L below the top of the line slot, whatever the font and its size
//   tight   for L < 1.24 * S the baseline is at L - descent * S when that is lower than 0.75 * L
//           (descent: Noto Sans SC 0.243, Arial 0.223; PingFang SC never leaves the normal rule)
export const TEXT_MODEL = {
  a: 0.75,
  tight: 1.24,
  biasX: 0.3,
  biasY: 0.9,
  descent: {
    'Noto Sans SC': 0.243,
    Arial: 0.223,
    'PingFang SC': null,
    '*': 0.24,
  } as Record<string, number | null>,
};

export interface WeightFaceSpec {
  typeface: string;
  bold?: boolean;
}

export type WeightFaceMap = Record<string, Record<number, WeightFaceSpec>>;

// CSS font-weight -> the face name PowerPoint lists for that weight.
// PowerPoint has only a "bold" switch, so the other weights of a family are addressed as separate faces.
export const WEIGHT_FACES: WeightFaceMap = {
  'Noto Sans SC': {
    100: { typeface: 'Noto Sans SC Thin' },
    200: { typeface: 'Noto Sans SC ExtraLight' },
    300: { typeface: 'Noto Sans SC Light' },
    400: { typeface: 'Noto Sans SC' },
    500: { typeface: 'Noto Sans SC Medium' },
    600: { typeface: 'Noto Sans SC SemiBold' },
    700: { typeface: 'Noto Sans SC', bold: true },
    800: { typeface: 'Noto Sans SC ExtraBold' },
    900: { typeface: 'Noto Sans SC Black' },
  },
  'Microsoft YaHei': {
    100: { typeface: 'Microsoft YaHei Light' },
    200: { typeface: 'Microsoft YaHei Light' },
    300: { typeface: 'Microsoft YaHei Light' },
    400: { typeface: 'Microsoft YaHei' },
    500: { typeface: 'Microsoft YaHei' },
    600: { typeface: 'Microsoft YaHei', bold: true },
    700: { typeface: 'Microsoft YaHei', bold: true },
    800: { typeface: 'Microsoft YaHei', bold: true },
    900: { typeface: 'Microsoft YaHei', bold: true },
  },
};

export interface PptxColor {
  c: string; // 6-char uppercase hex
  a?: number; // 0..1
}

export interface PptxGradientStop {
  p: number; // 0..1
  c: string;
  a?: number;
}

export interface PptxFill {
  c?: string;
  a?: number;
  grad?: {
    ang: number;
    stops: PptxGradientStop[];
  };
}

export interface PptxStroke {
  w: number;
  c: string;
  a?: number;
  dash?: string;
  dashes?: number[] | null;
  cap?: string;
  join?: string;
  miter?: number;
}

export interface PptxShadow {
  dx: number;
  dy: number;
  blur: number;
  spread?: number;
  c: string;
  a?: number;
}

export interface PptxTextRun {
  br?: boolean;
  like?: PptxTextRun;
  text?: string;
  font?: string;
  weight?: number;
  size?: number;
  italic?: boolean;
  color?: string;
  alpha?: number;
  spacing?: number;
  underline?: boolean;
  strike?: boolean;
}

export interface PptxTextPara {
  L: number;
  before?: number;
  runs: PptxTextRun[];
}

export interface PptxTextItem {
  t: 'text';
  x: number;
  y: number;
  w: number;
  h: number;
  rot?: number;
  align?: 'left' | 'center' | 'right';
  vert?: string;
  paras: PptxTextPara[];
  name?: string;
}

export interface PptxRectItem {
  t: 'rect';
  x: number;
  y: number;
  w: number;
  h: number;
  rot?: number;
  geom?: string;
  adj?: number;
  fill?: PptxFill | null;
  line?: PptxStroke | null;
  shadow?: PptxShadow | null;
  name?: string;
}

export interface PptxLineItem {
  t: 'line';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  w: number;
  c: string;
  a?: number;
  dash?: string;
  dashes?: number[] | null;
  cap?: string;
  join?: string;
  miter?: number;
  name?: string;
}

export type PptxPathCmd =
  | ['M', number, number]
  | ['L', number, number]
  | ['C', number, number, number, number, number, number]
  | ['Z'];

export interface PptxPathItem {
  t: 'path';
  x: number;
  y: number;
  w: number;
  h: number;
  d: PptxPathCmd[];
  fill?: PptxFill | null;
  line?: PptxStroke | null;
  name?: string;
}

export interface PptxGroupItem {
  t: 'group';
  x: number;
  y: number;
  w: number;
  h: number;
  items: PptxDisplayItem[];
  name?: string;
}

export interface PptxPicCrop {
  l?: number;
  t?: number;
  r?: number;
  b?: number;
}

export interface PptxPicItem {
  t: 'pic';
  x: number;
  y: number;
  w: number;
  h: number;
  rot?: number;
  geom?: string;
  adj?: number;
  alpha?: number;
  crop?: PptxPicCrop;
  shadow?: PptxShadow | null;
  name?: string;
  descr?: string;
  // Raw output from deck_export.js uses `url`; resolved build input uses `src` or `data`+`key`+`ext`.
  url?: string;
  src?: string;
  data?: Buffer;
  key?: string;
  ext?: string;
  // Optional sanitized SVG vector payload for OOXML dual-track embedding (`asvg:svgBlip`) alongside the primary raster PNG.
  svgData?: Buffer;
  svgKey?: string;
}

export interface PptxPatchItem {
  t: 'patch';
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  name?: string;
}

export type PptxDisplayItem =
  | PptxTextItem
  | PptxRectItem
  | PptxLineItem
  | PptxPathItem
  | PptxGroupItem
  | PptxPicItem
  | PptxPatchItem;

export function* pptxLeaves(items: PptxDisplayItem[]): Generator<Exclude<PptxDisplayItem, PptxGroupItem>> {
  for (const it of items) {
    if (it.t === 'group') yield* pptxLeaves(it.items);
    else yield it;
  }
}

export interface DeckExportPatch {
  generated?: { parts: ('marker' | 'before' | 'after')[]; pad: number; scrollX: number; scrollY: number };
  id: number;
  deep: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DeckExportWarning {
  slide: number;
  label: string;
  why: string;
  text: string;
}

export interface DeckExportSlide {
  slideId?: string;
  label?: string;
  bg?: string | null;
  items: PptxDisplayItem[];
}

export interface PptxChartCheck {
  slide: number;
  blockId: string;
  text: number;
  shape: number;
  path: number;
  pic?: number;
  patch: number;
  reason?: string;
}

export interface DeckExportData {
  chartChecks?: PptxChartCheck[];
  slides: DeckExportSlide[];
  patches: DeckExportPatch[];
  notes: Record<string, number[]>;
  warnings: DeckExportWarning[];
}

export interface PptxBuildSlide {
  slideId?: string;
  bg?: string | null;
  label?: string;
  notes?: string;
  items: PptxDisplayItem[];
}

export interface PptxBuildDeck {
  slides: PptxBuildSlide[];
  title?: string;
  author?: string;
  font?: string;
  weightFaces?: WeightFaceMap;
}

export interface PptxExportCounts {
  text: number;
  rect: number;
  line: number;
  path: number;
  group: number;
  pic: number;
  patch: number;
}

export interface PptxExportResult {
  chartChecks?: PptxChartCheck[];
  slides: number;
  counts: PptxExportCounts;
  notes: Record<string, number[]>;
  warnings: DeckExportWarning[];
  fonts: string[];
  bytes: number;
}

export type PptxSlideMetaInput = Pick<StudioSlide, 'id' | 'skip' | 'cards'> & {
  conclusion?: string;
};

export type PptxOutlineSlideMetaInput = {
  id: string;
  skip?: boolean;
  speakerIntent?: string;
  conclusion?: string;
};

export interface WritePptxOptions {
  title?: string;
  author?: string;
  font?: string;
  playbookId?: DeckPlaybookId;
  deliveryMode?: DeckDeliveryMode;
  slidesMeta?: ReadonlyArray<PptxSlideMetaInput>;
  outlineSlides?: ReadonlyArray<PptxOutlineSlideMetaInput>;
}

export interface SpeakerNotesFormatOptions {
  playbookId?: DeckPlaybookId;
  deliveryMode?: DeckDeliveryMode;
  conclusion?: string;
  speakerIntent?: string;
}

// ---------------------------------------------------------------- speaker notes

function cleanReadableScriptText(rawScript: string): string {
  const trimmed = (rawScript || '').trim();
  if (!trimmed) return '';
  if (!/[\p{Script=Han}。，！？；：]/u.test(trimmed)) return readableEnglishScript(trimmed);
  const URL_OR_PATH_RE =
    /https?:\/\/[^\s，。！？；：、）】》」"'`]+|(?<=^|[\s（([【《「"'])\/[^\s，。！？；：、）】》」"'`]+\/[^\s，。！？；：、）】》」"'`]*/g;
  const saved: string[] = [];
  const masked = trimmed.replace(URL_OR_PATH_RE, (m) => {
    const token = `\uE000${saved.length}\uE001`;
    saved.push(m);
    return token;
  });
  return masked
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    // Replace explicit breath slashes (space-padded " / " between clauses, or CJK-adjacent "/") without touching CI/CD or 7/24.
    .replace(/(?<=[\u4e00-\u9fff，。！？；：、”’）\])])\s*\/\s*(?=[\u4e00-\u9fff“‘（\[(])/g, '，')
    .replace(/[ \t]+\/[ \t]+(?=[\u4e00-\u9fff])/g, '，')
    .replace(/(?<=[\u4e00-\u9fff])[ \t]+\/[ \t]+/g, '，')
    .replace(/([，。！？；：])，/g, '$1')
    .replace(/([.,!?:;])[ \t]+\/[ \t]+(?=[a-z])/gi, '$1 ')
    .replace(/(?<=[a-z])[ \t]+\/[ \t]+(?=[A-Za-z])/g, ', ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\uE000(\d+)\uE001/g, (_m, i) => saved[Number(i)] ?? '')
    .trim();
}

// Strips Aside's inline **stress** and breath / pause markers into clean, readable PowerPoint Speaker Notes
// while preserving URLs, POSIX/Chinese paths, numeric ratios (7/24), and compact technical slashes (CI/CD, TCP/IP).
// Adapts section headers to the active Playbook/deliveryMode, and enriches `handout` / `user-manual` exports
// with outline `speakerIntent` / `conclusion` even before full verbatim scripts are generated.
export function formatCardsAsSpeakerNotes(
  cards?: SlideCards | null,
  opts?: SpeakerNotesFormatOptions,
): string {
  const profile = resolveEffectivePlaybookProfile(opts?.playbookId, opts?.deliveryMode);
  const isHandout = profile.deliveryMode === 'handout';
  const isManual = profile.playbookKey === 'user-manual' || profile.deliveryMode === 'training';

  const readable = cards ? cleanReadableScriptText(cards.verbatim?.script || '') : '';
  const speakerIntent = (opts?.speakerIntent || '').trim();
  const conclusion = (opts?.conclusion || '').trim();
  const notesLang = deckTextLanguage(
    [
      readable,
      cards?.guidance?.headline,
      ...(cards?.guidance?.keyFacts ?? []),
      ...(cards?.guidance?.flow ?? []),
      cards?.guidance?.transition,
      conclusion,
      speakerIntent,
    ]
      .filter(Boolean)
      .join(' '),
  );
  const labels = getPlaybookNoteTags(opts?.playbookId, opts?.deliveryMode, notesLang);

  if (!cards) {
    if (!isHandout && !isManual) return '';
    const fallbackLines: string[] = [];
    if (conclusion) fallbackLines.push(translateFor(notesLang, '【{0}】{1}', labels.headlineNoteTag, conclusion));
    if (speakerIntent) fallbackLines.push(translateFor(notesLang, '【补充说明】{0}', speakerIntent));
    return fallbackLines.join('\n');
  }

  const parts: string[] = [];
  if (isHandout) {
    if (cards.guidance?.headline?.trim()) {
      parts.push(translateFor(notesLang, '【{0}】{1}', labels.headlineNoteTag, cards.guidance.headline.trim()));
    } else if (conclusion) {
      parts.push(translateFor(notesLang, '【{0}】{1}', labels.headlineNoteTag, conclusion));
    }
    if (readable) {
      parts.push(readable);
    }
    const detailLines: string[] = [];
    if (cards.guidance?.flow?.length) {
      detailLines.push(
        `${translateFor(notesLang, '【{0}】', labels.flowNoteTag)}\n${cards.guidance.flow.map((f, idx) => `${idx + 1}. ${f}`).join('\n')}`,
      );
    }
    if (cards.guidance?.keyFacts?.length) {
      detailLines.push(
        `${translateFor(notesLang, '【{0}】', labels.keyFactsNoteTag)}\n${cards.guidance.keyFacts.map((k) => `• ${k}`).join('\n')}`,
      );
    }
    if (!readable && speakerIntent) {
      detailLines.push(translateFor(notesLang, '【补充说明】{0}', speakerIntent));
    }
    if (cards.guidance?.transition?.trim()) {
      detailLines.push(translateFor(notesLang, '【{0}】{1}', labels.transitionNoteTag, cards.guidance.transition.trim()));
    }
    if (detailLines.length > 0) {
      parts.push(detailLines.join('\n\n'));
    }
    return parts.join('\n\n');
  }

  if (readable) parts.push(readable);
  const metaLines: string[] = [];
  if (cards.guidance?.headline?.trim()) {
    metaLines.push(translateFor(notesLang, '【{0}】{1}', labels.headlineNoteTag, cards.guidance.headline.trim()));
  }
  if (cards.guidance?.flow?.length) {
    metaLines.push(translateFor(notesLang, '【{0}】{1}', labels.flowNoteTag, cards.guidance.flow.join(' → ')));
  }
  if (cards.guidance?.keyFacts?.length) {
    metaLines.push(translateFor(notesLang, '【{0}】{1}', labels.keyFactsNoteTag, cards.guidance.keyFacts.join(notesLang === 'en' ? ' · ' : ' ｜ ')));
  }
  if (cards.guidance?.transition?.trim()) {
    metaLines.push(translateFor(notesLang, '【{0}】{1}', labels.transitionNoteTag, cards.guidance.transition.trim()));
  }
  if (!readable && isManual && speakerIntent) {
    metaLines.push(translateFor(notesLang, '【带教备忘】{0}', speakerIntent));
  }
  if (metaLines.length > 0) {
    parts.push(metaLines.join('\n'));
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------- crc32 + zip

const emu = (px: number): number => Math.round(px * EMU);

// Remove unpaired UTF-16 surrogates (illegal XML 1.0 chars that `.slice()` on emoji/CJK Ext-B can produce)
// while preserving all valid surrogate pairs intact.
function stripLoneSurrogates(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Drop lone low surrogate
    } else {
      out += input[i];
    }
  }
  return out;
}

const esc = (s: unknown): string =>
  stripLoneSurrogates(String(s))
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const escXmlText = (s: unknown): string =>
  stripLoneSurrogates(String(s))
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** Clamp OOXML ST_TextSpacingPoint (`a:spcPts val`) to valid schema bounds [0, 158400]. */
const clampSpcPts = (px: number | undefined, fallbackPx = 0): number => {
  const val = typeof px === 'number' && Number.isFinite(px) ? px : fallbackPx;
  return Math.max(0, Math.min(158400, Math.round(val * 50)));
};

const pct = (f: number): number => Math.round(Math.max(0, Math.min(1, f)) * 100000);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  const nativeCrc32 = (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32;
  if (typeof nativeCrc32 === 'function') return nativeCrc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: Buffer;
  store?: boolean;
  /** True only when `data` was newly allocated internally and is not retained by the caller. */
  owned?: boolean;
}

const PPTX_DEFLATE_LEVEL = 6;
const PPTX_TRANSCODE_CONCURRENCY = 5;
const PPTX_MEDIA_READ_CONCURRENCY = 8;
const PPTX_WORKER_IDLE_TTL_MS = 20_000;

const deflateRawAsync = promisify(zlib.deflateRaw);

async function mapPptxConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        if (signal?.aborted) throw new Error(tr('操作已取消'));
        const idx = cursor;
        cursor += 1;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

interface PendingWorkerJob {
  resolve: (buf: Buffer | null) => void;
  reject: (err: Error & { fallbackToMain?: boolean }) => void;
}

let pptxWorker: Worker | null = null;
let pptxWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null;
let pptxWorkerSeq = 0;
let pptxWorkerUnavailable = false;
let pptxWorkerQuitHookRegistered = false;
let pptxWorkerAppQuitting = false;
const pptxWorkerPending = new Map<number, PendingWorkerJob>();

function createPptxAbortError(): Error {
  const err = new Error(tr('操作已取消'));
  err.name = 'AbortError';
  return err;
}

function registerPptxWorkerQuitHook(): void {
  if (pptxWorkerQuitHookRegistered) return;
  pptxWorkerQuitHookRegistered = true;
  if (app && typeof app.once === 'function') {
    const onQuit = () => {
      pptxWorkerAppQuitting = true;
      disposePptxExportWorker();
    };
    app.once('before-quit', onQuit);
    app.once('will-quit', onQuit);
  }
}

function clearPptxWorkerIdleTimer(): void {
  if (pptxWorkerIdleTimer) {
    clearTimeout(pptxWorkerIdleTimer);
    pptxWorkerIdleTimer = null;
  }
}

function schedulePptxWorkerIdleTerminate(): void {
  clearPptxWorkerIdleTimer();
  if (!pptxWorker || pptxWorkerPending.size > 0) return;
  pptxWorker.unref();
  pptxWorkerIdleTimer = setTimeout(() => {
    pptxWorkerIdleTimer = null;
    if (pptxWorker && pptxWorkerPending.size === 0) {
      const w = pptxWorker;
      pptxWorker = null;
      void w.terminate().catch(() => {});
    }
  }, PPTX_WORKER_IDLE_TTL_MS);
  pptxWorkerIdleTimer.unref?.();
}

export function disposePptxExportWorker(): void {
  clearPptxWorkerIdleTimer();
  const w = pptxWorker;
  pptxWorker = null;
  if (w) {
    for (const job of pptxWorkerPending.values()) {
      const err = Object.assign(new Error('PPTX worker disposed'), { fallbackToMain: true });
      job.reject(err);
    }
    pptxWorkerPending.clear();
    void w.terminate().catch(() => {});
  }
}

function getOrCreatePptxWorker(): Worker | null {
  registerPptxWorkerQuitHook();
  if (pptxWorkerUnavailable || pptxWorkerAppQuitting) return null;
  if (pptxWorker) return pptxWorker;
  const workerScriptPath = path.join(__dirname, 'pptx-export-worker.js');
  if (!fs.existsSync(workerScriptPath)) {
    pptxWorkerUnavailable = true;
    return null;
  }
  try {
    const w = new Worker(workerScriptPath);
    w.on('message', (msg: PptxWorkerResponse) => {
      const job = pptxWorkerPending.get(msg.id);
      if (!job) return;
      pptxWorkerPending.delete(msg.id);
      if (pptxWorkerPending.size === 0) schedulePptxWorkerIdleTerminate();
      if (msg.ok) {
        if (!msg.data) {
          job.resolve(null);
        } else {
          job.resolve(Buffer.from(msg.data.buffer, msg.data.byteOffset, msg.data.byteLength));
        }
      } else {
        const err = Object.assign(new Error(msg.error || 'PPTX worker error'), {
          fallbackToMain: Boolean(msg.fallbackToMain),
        });
        job.reject(err);
      }
    });
    const failAll = (reason: string) => {
      if (pptxWorker === w) pptxWorker = null;
      clearPptxWorkerIdleTimer();
      for (const job of pptxWorkerPending.values()) {
        job.reject(Object.assign(new Error(reason), { fallbackToMain: true }));
      }
      pptxWorkerPending.clear();
    };
    w.on('error', (err) => failAll(err instanceof Error ? err.message : String(err)));
    w.on('exit', (code) => {
      if (pptxWorker === w) pptxWorker = null;
      if (pptxWorkerPending.size > 0) {
        failAll(`PPTX worker exited unexpectedly (code ${code})`);
      }
    });
    pptxWorker = w;
    return w;
  } catch {
    pptxWorkerUnavailable = true;
    return null;
  }
}

function isTransferableOwnedBuffer(buf: Buffer): boolean {
  return (
    buf.byteLength > 0 &&
    buf.buffer instanceof ArrayBuffer &&
    buf.byteOffset === 0 &&
    buf.byteLength === buf.buffer.byteLength
  );
}

function runPptxWorkerRequest(
  buildReq: (id: number) => { req: PptxWorkerRequest; transferList?: ArrayBuffer[] },
  signal?: AbortSignal,
): Promise<Buffer | null> | null {
  if (signal?.aborted) {
    disposePptxExportWorker();
    return Promise.reject(createPptxAbortError());
  }
  const w = getOrCreatePptxWorker();
  if (!w) return null;
  clearPptxWorkerIdleTimer();
  w.ref();
  const id = ++pptxWorkerSeq;
  return new Promise<Buffer | null>((resolve, reject) => {
    let settled = false;
    let onAbort: (() => void) | undefined;
    const cleanupSignal = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    if (signal) {
      onAbort = () => {
        if (settled) return;
        settled = true;
        pptxWorkerPending.delete(id);
        cleanupSignal();
        disposePptxExportWorker();
        reject(createPptxAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    pptxWorkerPending.set(id, {
      resolve: (buf) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        resolve(buf);
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        reject(err);
      },
    });
    try {
      const { req, transferList } = buildReq(id);
      if (transferList && transferList.length > 0) {
        w.postMessage(req, transferList);
      } else {
        w.postMessage(req);
      }
    } catch (err) {
      if (settled) return;
      settled = true;
      pptxWorkerPending.delete(id);
      cleanupSignal();
      if (pptxWorkerPending.size === 0) schedulePptxWorkerIdleTerminate();
      reject(
        Object.assign(err instanceof Error ? err : new Error(String(err)), {
          fallbackToMain: true,
        }),
      );
    }
  });
}

function assembleZipFromBodies(entries: readonly ZipEntry[], bodies: readonly Buffer[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const name = Buffer.from(e.name, 'utf8');
    const raw = e.data;
    const body = bodies[i];
    const method = e.store ? 0 : 8;
    const crc = crc32(raw);

    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0x21, 12); // fixed timestamp 1980-01-01: deterministic output
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(name.length, 26);
    head.writeUInt16LE(0, 28);
    chunks.push(head, name, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);

    offset += head.length + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, end]);
}

function zipEntries(entries: ZipEntry[]): Buffer {
  const bodies = entries.map((e) => (e.store ? e.data : zlib.deflateRawSync(e.data, { level: PPTX_DEFLATE_LEVEL })));
  return assembleZipFromBodies(entries, bodies);
}

async function zipEntriesMainThreadAsync(entries: ZipEntry[], signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) throw createPptxAbortError();
  const bodies = await mapPptxConcurrency(
    entries,
    PPTX_MEDIA_READ_CONCURRENCY,
    async (e) => (e.store ? e.data : await deflateRawAsync(e.data, { level: PPTX_DEFLATE_LEVEL })),
    signal,
  );
  return assembleZipFromBodies(entries, bodies);
}

class TransferredZipBuffersDetachedError extends Error {
  constructor() {
    super('PPTX worker crashed after owned zip buffers were transferred');
    this.name = 'TransferredZipBuffersDetachedError';
  }
}

async function zipEntriesAsync(entries: ZipEntry[], signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) throw createPptxAbortError();
  let transferredAny = false;
  const workerPromise = runPptxWorkerRequest((id) => {
    const bufferUseCount = new Map<ArrayBufferLike, number>();
    for (const e of entries) {
      bufferUseCount.set(e.data.buffer, (bufferUseCount.get(e.data.buffer) ?? 0) + 1);
    }
    const transferList: ArrayBuffer[] = [];
    const workerEntries = entries.map((e) => {
      const view = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
      if (e.owned && isTransferableOwnedBuffer(e.data) && bufferUseCount.get(e.data.buffer) === 1) {
        transferList.push(e.data.buffer as ArrayBuffer);
      }
      return {
        name: e.name,
        data: view,
        ...(e.store ? { store: true } : {}),
      };
    });
    transferredAny = transferList.length > 0;
    return {
      req: {
        id,
        op: 'zip',
        entries: workerEntries,
        level: PPTX_DEFLATE_LEVEL,
      },
      transferList,
    };
  }, signal);
  if (workerPromise) {
    try {
      const result = await workerPromise;
      if (result) return result;
    } catch (err) {
      if (signal?.aborted) throw createPptxAbortError();
      if (!(err && typeof err === 'object' && 'fallbackToMain' in err && (err as { fallbackToMain?: boolean }).fallbackToMain)) {
        throw err;
      }
      if (transferredAny) {
        throw new TransferredZipBuffersDetachedError();
      }
    }
  }
  return zipEntriesMainThreadAsync(entries, signal);
}

// ---------------------------------------------------------------- png alpha matte

export interface DecodedPng {
  w: number;
  h: number;
  bpp: number;
  px: Buffer;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function decodePngViaElectronNativeImage(buf: Buffer): DecodedPng | null {
  try {
    const electronMod = require('electron') as {
      nativeImage?: {
        createFromBuffer?: (b: Buffer) => {
          isEmpty: () => boolean;
          getSize: () => { width: number; height: number };
          toBitmap: () => Buffer;
        };
      };
    };
    const nativeImage = electronMod?.nativeImage;
    if (!nativeImage?.createFromBuffer) return null;
    const img = nativeImage.createFromBuffer(buf);
    if (!img || img.isEmpty()) return null;
    const { width: w, height: h } = img.getSize();
    if (!(w > 0 && h > 0)) return null;
    const bgra = img.toBitmap();
    const expectedLen = w * h * 4;
    if (bgra.length < expectedLen) return null;
    const rgba = Buffer.alloc(expectedLen);
    for (let i = 0; i < expectedLen; i += 4) {
      rgba[i] = bgra[i + 2];
      rgba[i + 1] = bgra[i + 1];
      rgba[i + 2] = bgra[i];
      rgba[i + 3] = bgra[i + 3];
    }
    return { w, h, bpp: 4, px: rgba };
  } catch {
    return null;
  }
}

export function decodePng(
  buf: Buffer,
  fallbackDecoder: (b: Buffer) => DecodedPng | null = decodePngViaElectronNativeImage,
): DecodedPng {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('invalid PNG signature');
  }
  let pos = 8;
  let w = 0;
  let h = 0;
  let type = 0;
  let seenIhdr = false;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    if (pos + 12 > buf.length) {
      throw new Error('truncated PNG chunk header');
    }
    const len = buf.readUInt32BE(pos);
    if (len > buf.length - pos - 12) {
      throw new Error('truncated PNG chunk body');
    }
    const tag = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (tag === 'IHDR') {
      if (body.length < 13) {
        throw new Error('invalid PNG IHDR chunk');
      }
      seenIhdr = true;
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      if (!(w > 0 && h > 0) || w > 32768 || h > 32768) {
        throw new Error('invalid PNG dimensions');
      }
      type = body[9];
      if (body[8] !== 8 || (type !== 2 && type !== 6) || body[12] !== 0) {
        const fb = fallbackDecoder(buf);
        if (fb) return fb;
        throw new Error('unexpected screenshot PNG format');
      }
    } else if (tag === 'IDAT') {
      idat.push(body);
    } else if (tag === 'IEND') {
      break;
    }
  }
  if (!seenIhdr || !(w > 0 && h > 0) || idat.length === 0) {
    const fb = fallbackDecoder(buf);
    if (fb) return fb;
    throw new Error('incomplete PNG data');
  }
  const bpp = type === 6 ? 4 : 3;
  const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * h) {
    throw new Error('truncated PNG scanline data');
  }
  const px = Buffer.alloc(w * h * bpp);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    if (f > 4) {
      throw new Error(`invalid PNG filter type: ${f}`);
    }
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0;
      const b = y ? px[dst + x - stride] : 0;
      const c = x >= bpp && y ? px[dst + x - stride - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[dst + x] = v & 255;
    }
  }
  return { w, h, bpp, px };
}

export function encodePng(w: number, h: number, rgba: Buffer): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const chunk = (tag: string, body: Buffer): Buffer => {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length, 0);
    b.write(tag, 4, 'latin1');
    body.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + body.length)), 8 + body.length);
    return b;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// The same element photographed on black and on white recovers its exact colour and transparency:
// white = a*c + (1-a)*255, black = a*c  =>  a = 1 - (white - black)/255, c = black / a.
export function matte(onBlack: Buffer, onWhite: Buffer, requireClearEdges = false): Buffer | null {
  const B = decodePng(onBlack);
  const W = decodePng(onWhite);
  if (B.w !== W.w || B.h !== W.h || B.w <= 0 || B.h <= 0) return null;
  const n = B.w * B.h;
  const out = Buffer.alloc(n * 4);
  let any = false;
  for (let i = 0; i < n; i++) {
    const b = i * B.bpp;
    const w = i * W.bpp;
    const a =
      255 -
      Math.max(
        W.px[w] - B.px[b],
        W.px[w + 1] - B.px[b + 1],
        W.px[w + 2] - B.px[b + 2],
        0,
      );
    if (a <= 0) continue;
    // Text can overflow its CSS box. Reject a tight capture if it cuts through ink.
    if (requireClearEdges && (i < B.w || i >= n - B.w || i % B.w === 0 || i % B.w === B.w - 1)) return null;
    any = true;
    out[i * 4] = Math.min(255, Math.round((B.px[b] * 255) / a));
    out[i * 4 + 1] = Math.min(255, Math.round((B.px[b + 1] * 255) / a));
    out[i * 4 + 2] = Math.min(255, Math.round((B.px[b + 2] * 255) / a));
    out[i * 4 + 3] = a;
  }
  return any ? encodePng(B.w, B.h, out) : null;
}

/**
 * Offloads dual-background PNG alpha matting to the PPTX export worker thread so the main
 * event loop stays responsive during patch capture; falls back to in-process `matte()` when
 * the worker is unavailable or an exotic PNG color type requires Electron `nativeImage`.
 */
export async function matteAsync(
  onBlack: Buffer,
  onWhite: Buffer,
  requireClearEdges = false,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (signal?.aborted) throw createPptxAbortError();
  const workerPromise = runPptxWorkerRequest(
    (id) => ({
      req: {
        id,
        op: 'matte',
        onBlack: new Uint8Array(onBlack.buffer, onBlack.byteOffset, onBlack.byteLength),
        onWhite: new Uint8Array(onWhite.buffer, onWhite.byteOffset, onWhite.byteLength),
        requireClearEdges,
      },
    }),
    signal,
  );
  if (workerPromise) {
    try {
      return await workerPromise;
    } catch (err) {
      if (signal?.aborted) throw createPptxAbortError();
      if (!(err && typeof err === 'object' && 'fallbackToMain' in err && (err as { fallbackToMain?: boolean }).fallbackToMain)) {
        throw err;
      }
    }
  }
  if (signal?.aborted) throw createPptxAbortError();
  return matte(onBlack, onWhite, requireClearEdges);
}

// ---------------------------------------------------------------- xml pieces

const colorXml = (c: string, a?: number): string =>
  `<a:srgbClr val="${c}">${a != null && a < 0.999 ? `<a:alpha val="${pct(a)}"/>` : ''}</a:srgbClr>`;

const fillXml = (f?: PptxFill | null): string => {
  if (!f) return '<a:noFill/>';
  if (f.grad) {
    const stops = f.grad.stops
      .map((s) => `<a:gs pos="${pct(s.p)}">${colorXml(s.c, s.a)}</a:gs>`)
      .join('');
    const ang = Math.round(((((f.grad.ang - 90) % 360) + 360) % 360) * 60000);
    return `<a:gradFill rotWithShape="1"><a:gsLst>${stops}</a:gsLst><a:lin ang="${ang}" scaled="0"/></a:gradFill>`;
  }
  return `<a:solidFill>${colorXml(f.c || '000000', f.a)}</a:solidFill>`;
};

const DASH: Record<string, string> = { dashed: 'dash', dotted: 'sysDot' };
const CAP: Record<string, string> = { round: 'rnd', square: 'sq' };

const dashXml = (l: PptxStroke): string =>
  l.dashes
    ? `<a:custDash>${l.dashes.reduce(
        (x, v, i, a) =>
          i % 2
            ? x
            : `${x}<a:ds d="${Math.round(v * 100000)}" sp="${Math.round((a[i + 1] || 0) * 100000)}"/>`,
        '',
      )}</a:custDash>`
    : l.dash && DASH[l.dash]
      ? `<a:prstDash val="${DASH[l.dash]}"/>`
      : '';

const joinXml = (l: PptxStroke): string =>
  l.join === 'round'
    ? '<a:round/>'
    : l.join === 'bevel'
      ? '<a:bevel/>'
      : `<a:miter lim="${Math.round((l.miter || 8) * 100000)}"/>`;

const lineXml = (l?: PptxStroke | null): string =>
  l && l.w > 0
    ? `<a:ln w="${emu(l.w)}" cap="${(l.cap && CAP[l.cap]) || 'flat'}"><a:solidFill>${colorXml(l.c, l.a)}</a:solidFill>${dashXml(l)}${joinXml(l)}</a:ln>`
    : '<a:ln><a:noFill/></a:ln>';

const shadowXml = (s?: PptxShadow | null): string => {
  if (!s) return '';
  const dist = Math.hypot(s.dx, s.dy);
  const dir = (((Math.atan2(s.dy, s.dx) * 180) / Math.PI) + 360) % 360;
  return `<a:effectLst><a:outerShdw blurRad="${emu(s.blur)}" dist="${emu(dist)}" dir="${Math.round(dir * 60000)}" algn="ctr" rotWithShape="0">${colorXml(s.c, s.a)}</a:outerShdw></a:effectLst>`;
};

const geomXml = (geom = 'rect', adj?: number): string =>
  `<a:prstGeom prst="${geom}"><a:avLst>${adj != null ? `<a:gd name="adj" fmla="val ${Math.round(adj)}"/>` : ''}</a:avLst></a:prstGeom>`;

const xfrmXml = (x: number, y: number, w: number, h: number, rot?: number): string =>
  `<a:xfrm${rot ? ` rot="${Math.round(rot * 60000)}"` : ''}><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${Math.max(0, emu(w))}" cy="${Math.max(0, emu(h))}"/></a:xfrm>`;

function shapeXml(it: PptxRectItem, id: number): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(it.name || `Shape ${id}`)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr>${xfrmXml(it.x, it.y, it.w, it.h, it.rot)}${geomXml(it.geom, it.adj)}${fillXml(it.fill)}${lineXml(it.line)}${shadowXml(it.shadow)}</p:spPr></p:sp>`
  );
}

function lineShapeXml(it: PptxLineItem, id: number): string {
  const x = Math.min(it.x1, it.x2);
  const y = Math.min(it.y1, it.y2);
  const w = Math.abs(it.x2 - it.x1);
  const h = Math.abs(it.y2 - it.y1);
  const flipH = it.x2 < it.x1 ? ' flipH="1"' : '';
  const flipV = it.y2 < it.y1 ? ' flipV="1"' : '';
  const xfrm = `<a:xfrm${flipH}${flipV}><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${Math.max(0, emu(w))}" cy="${Math.max(0, emu(h))}"/></a:xfrm>`;
  return (
    `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="${esc(it.name || `Line ${id}`)}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>` +
    `<p:spPr>${xfrm}${geomXml('line')}${lineXml(it)}</p:spPr></p:cxnSp>`
  );
}

// Freeform: it.d is a list of ['M'|'L', x, y], ['C', x1, y1, x2, y2, x, y] and ['Z'], in px from the shape's own corner
function pathShapeXml(it: PptxPathItem, id: number): string {
  const W = Math.max(1, emu(it.w));
  const H = Math.max(1, emu(it.h));
  const pt = (x: number, y: number) => `<a:pt x="${emu(x)}" y="${emu(y)}"/>`;
  const body = it.d
    .map((k) =>
      k[0] === 'M'
        ? `<a:moveTo>${pt(k[1], k[2])}</a:moveTo>`
        : k[0] === 'L'
          ? `<a:lnTo>${pt(k[1], k[2])}</a:lnTo>`
          : k[0] === 'C'
            ? `<a:cubicBezTo>${pt(k[1], k[2])}${pt(k[3], k[4])}${pt(k[5], k[6])}</a:cubicBezTo>`
            : '<a:close/>',
    )
    .join('');
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(it.name || `Freeform ${id}`)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${emu(it.x)}" y="${emu(it.y)}"/><a:ext cx="${W}" cy="${H}"/></a:xfrm>` +
    `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="${W}" h="${H}"${it.fill ? '' : ' fill="none"'}>${body}</a:path></a:pathLst></a:custGeom>` +
    `${fillXml(it.fill)}${lineXml(it.line)}</p:spPr></p:sp>`
  );
}

function groupXml(it: PptxGroupItem, id: number, inner: string): string {
  const box = `<a:off x="${emu(it.x)}" y="${emu(it.y)}"/><a:ext cx="${Math.max(1, emu(it.w))}" cy="${Math.max(1, emu(it.h))}"/>`;
  return (
    `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${id}" name="${esc(it.name || `Group ${id}`)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm>${box}${box.replace('a:off', 'a:chOff').replace('a:ext', 'a:chExt')}</a:xfrm></p:grpSpPr>${inner}</p:grpSp>`
  );
}

export const SVG_BLIP_EXT_URI = '{96DAC541-7B7A-43D3-8B79-37D633B846F1}';
export const SVG_BLIP_NS = 'http://schemas.microsoft.com/office/drawing/2016/SVG/main';

const SVG_GRAPHICS_ELEMENTS = new Set([
  'path',
  'circle',
  'rect',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'image',
]);

const SVG_NON_RENDERED_CONTAINERS = new Set([
  'defs',
  'clippath',
  'mask',
  'pattern',
  'symbol',
  'marker',
  'filter',
  'metadata',
]);

const SVG_PAINT_URL_ATTRS = new Set([
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
]);

const XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9._:-]*$/;
const SVG_URL_FUNC_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi;

function isSvgExt(ext?: string): boolean {
  const norm = (ext || '').trim().toLowerCase();
  return norm === 'svg' || norm === 'svg+xml';
}

function hasExternalUrlFunc(value: string): boolean {
  if (!/url\s*\(/i.test(value)) return false;
  SVG_URL_FUNC_RE.lastIndex = 0;
  let sawAny = false;
  let match: RegExpExecArray | null;
  while ((match = SVG_URL_FUNC_RE.exec(value)) !== null) {
    sawAny = true;
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!target.startsWith('#')) return true;
  }
  return !sawAny;
}

function decodeSvgDataUrl(url: string): string | null {
  const m = /^data:image\/svg\+xml([^,]*),(.*)$/is.exec(url);
  if (!m) return null;
  const params = m[1] || '';
  const payload = m[2] || '';
  if (!payload) return null;
  const isBase64 = /(?:^|;)\s*base64\s*(?:;|$)/i.test(params);
  try {
    if (isBase64) {
      const normalized = /%[0-9a-f]{2}/i.test(payload) ? decodeURIComponent(payload) : payload;
      const compact = normalized.replace(/\s+/g, '');
      if (compact.length > Math.ceil((MAX_SVG_CONTENT_BYTES * 4) / 3) + 16) return null;
      return Buffer.from(compact, 'base64').toString('utf8');
    }
    if (Buffer.byteLength(payload, 'utf8') > MAX_SVG_CONTENT_BYTES * 3) return null;
    try {
      return decodeURIComponent(payload);
    } catch {
      // Unencoded `data:image/svg+xml;utf8,<svg ...>` payloads frequently contain literal `%` (e.g. offset="100%").
      return payload.includes('<') ? payload : null;
    }
  } catch {
    return null;
  }
}

// Sanitizes a raw SVG string or Buffer via `sanitizeSvgContent` and serializes it to strict XML 1.0
// suitable for OOXML `ppt/media/imageN.svg` embedding. Returns `null` if invalid, unsafe, or empty
// (so callers gracefully fall back to the 3x raster PNG without interrupting PPTX export).
export function prepareSafeSvgBlipBuffer(rawSvg: string | Buffer): Buffer | null {
  try {
    if (Buffer.isBuffer(rawSvg)) {
      if (rawSvg.length === 0 || rawSvg.length > MAX_SVG_CONTENT_BYTES) return null;
    }
    const rawStr = Buffer.isBuffer(rawSvg) ? rawSvg.toString('utf8') : String(rawSvg ?? '');
    if (!rawStr.trim() || Buffer.byteLength(rawStr, 'utf8') > MAX_SVG_CONTENT_BYTES) return null;

    const sanitized = sanitizeSvgContent(rawStr, { rejectEntity: true });
    const frag = parseFragment(sanitized);
    const svgEl = frag.childNodes.find(
      (n): n is DefaultTreeAdapterTypes.Element =>
        'tagName' in n && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
    );
    if (!svgEl) return null;

    let usesXlink = false;
    const inspectXlink = (el: DefaultTreeAdapterTypes.Element): void => {
      for (const attr of el.attrs || []) {
        if (attr.prefix === 'xlink' || attr.name.toLowerCase().startsWith('xlink:')) {
          usesXlink = true;
          return;
        }
      }
      for (const child of el.childNodes || []) {
        if ('tagName' in child) {
          inspectXlink(child);
          if (usesXlink) return;
        }
      }
    };
    inspectXlink(svgEl);

    let emittedDrawable = false;
    const serializeXmlNode = (
      el: DefaultTreeAdapterTypes.Element,
      inheritedPrefixes: ReadonlySet<string>,
      isRoot: boolean,
      inNonRenderedContainer: boolean,
    ): string => {
      const tagName = isRoot ? 'svg' : el.tagName;
      if (!XML_NAME_RE.test(tagName)) return '';

      const prefixes = new Set(inheritedPrefixes);
      const rawAttrs = el.attrs || [];
      for (const attr of rawAttrs) {
        const fullName = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
        if (fullName.startsWith('xmlns:') && fullName.length > 6) {
          prefixes.add(fullName.slice(6));
        }
      }

      const tagColonIdx = tagName.indexOf(':');
      if (tagColonIdx > 0) {
        const tagPrefix = tagName.slice(0, tagColonIdx);
        if (!prefixes.has(tagPrefix)) return '';
      }

      const localTag = getXmlLocalName(tagName);
      const nextNonRendered = inNonRenderedContainer || SVG_NON_RENDERED_CONTAINERS.has(localTag);
      if (!nextNonRendered && SVG_GRAPHICS_ELEMENTS.has(localTag)) {
        emittedDrawable = true;
      }

      const attrsOut: string[] = [];
      const seenAttrs = new Set<string>();
      const pushAttr = (name: string, value: string) => {
        if (seenAttrs.has(name)) return;
        seenAttrs.add(name);
        attrsOut.push(`${name}="${esc(value)}"`);
      };

      if (isRoot) {
        pushAttr('xmlns', 'http://www.w3.org/2000/svg');
        if (usesXlink && !prefixes.has('xlink')) {
          prefixes.add('xlink');
          pushAttr('xmlns:xlink', 'http://www.w3.org/1999/xlink');
        }
      }

      for (const attr of rawAttrs) {
        const fullName = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
        if (!XML_NAME_RE.test(fullName)) continue;
        if (isRoot && fullName === 'xmlns') continue;
        const colonIdx = fullName.indexOf(':');
        if (colonIdx > 0) {
          const attrPrefix = fullName.slice(0, colonIdx);
          if (!prefixes.has(attrPrefix)) continue;
        }
        const localAttr = getXmlLocalName(fullName);
        if (SVG_PAINT_URL_ATTRS.has(localAttr) && hasExternalUrlFunc(attr.value)) {
          continue;
        }
        pushAttr(fullName, attr.value);
      }

      const attrStr = attrsOut.length ? ` ${attrsOut.join(' ')}` : '';
      let childrenXml = '';
      for (const child of el.childNodes || []) {
        if ('tagName' in child) {
          childrenXml += serializeXmlNode(child, prefixes, false, nextNonRendered);
        } else if (child.nodeName === '#text' && 'value' in child && typeof child.value === 'string') {
          childrenXml += escXmlText(child.value);
        }
      }
      return childrenXml ? `<${tagName}${attrStr}>${childrenXml}</${tagName}>` : `<${tagName}${attrStr}/>`;
    };

    const xml = serializeXmlNode(svgEl, new Set(['xml', 'xmlns']), true, false);
    if (!emittedDrawable || !xml || !xml.startsWith('<svg')) return null;
    const outBuf = Buffer.from(xml, 'utf8');
    if (outBuf.length === 0 || outBuf.length > MAX_SVG_CONTENT_BYTES) return null;
    return outBuf;
  } catch {
    return null;
  }
}

function readSafeSvgFromFile(filePath: string): Buffer | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_SVG_CONTENT_BYTES) return null;
    const raw = fs.readFileSync(filePath);
    return prepareSafeSvgBlipBuffer(raw);
  } catch {
    return null;
  }
}

function picXml(it: PptxPicItem, id: number, rid: string, svgRid?: string): string {
  const c = it.crop || {};
  const src =
    c.l || c.t || c.r || c.b
      ? `<a:srcRect l="${pct(c.l || 0)}" t="${pct(c.t || 0)}" r="${pct(c.r || 0)}" b="${pct(c.b || 0)}"/>`
      : '';
  const alpha = it.alpha != null && it.alpha < 0.999 ? `<a:alphaModFix amt="${pct(it.alpha)}"/>` : '';
  // Per ECMA-376 CT_Blip, `<a:extLst>` MUST appear after all blip effect children (e.g. `<a:alphaModFix>`).
  const svgExt = svgRid
    ? `<a:extLst><a:ext uri="${SVG_BLIP_EXT_URI}"><asvg:svgBlip xmlns:asvg="${SVG_BLIP_NS}" r:embed="${svgRid}"/></a:ext></a:extLst>`
    : '';
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${esc(it.name || `Picture ${id}`)}"${it.descr ? ` descr="${esc(it.descr)}"` : ''}/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${rid}">${alpha}${svgExt}</a:blip>${src}<a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr>${xfrmXml(it.x, it.y, it.w, it.h, it.rot)}${geomXml(it.geom, it.adj)}${shadowXml(it.shadow)}</p:spPr></p:pic>`
  );
}

// CSS weight -> PowerPoint face. PowerPoint only has a bold switch, the other weights are separate face names.
export function faceFor(
  family: string | undefined,
  weight: number | undefined,
  weightFaces?: WeightFaceMap,
): { typeface: string; bold: boolean } {
  const fam = family || 'Arial';
  const w = Number(weight) || 400;
  const map = (weightFaces && weightFaces[fam]) || null;
  if (map) {
    const key = Object.keys(map)
      .map(Number)
      .sort((a, b) => Math.abs(a - w) - Math.abs(b - w))[0];
    const f = map[key];
    return { typeface: f.typeface, bold: !!f.bold };
  }
  return { typeface: fam, bold: w >= 600 };
}

function runPropsXml(r: PptxTextRun, tag: string, weightFaces?: WeightFaceMap): string {
  const face = faceFor(r.font, r.weight, weightFaces);
  const attrs = [
    `lang="${/[\u3400-\u9FFF]/.test(r.text || '') ? 'zh-CN' : 'en-US'}"`,
    `sz="${Math.max(100, Math.round((r.size || 16) * 50))}"`,
    `b="${face.bold ? 1 : 0}"`,
    `i="${r.italic ? 1 : 0}"`,
  ];
  if (r.underline) attrs.push('u="sng"');
  if (r.strike) attrs.push('strike="sngStrike"');
  if (r.spacing) attrs.push(`spc="${Math.round(r.spacing * 50)}"`);
  attrs.push('dirty="0"');
  const tf = esc(face.typeface);
  return `<a:${tag} ${attrs.join(' ')}><a:solidFill>${colorXml(r.color || '000000', r.alpha)}</a:solidFill><a:latin typeface="${tf}"/><a:ea typeface="${tf}"/><a:cs typeface="${tf}"/></a:${tag}>`;
}

function textXml(it: PptxTextItem, id: number, weightFaces?: WeightFaceMap): string {
  const algn = ({ left: 'l', center: 'ctr', right: 'r' } as const)[it.align || 'left'] || 'l';
  const paras = it.paras
    .map((p) => {
      const last =
        p.runs.filter((r) => !r.br).slice(-1)[0] ||
        ({ font: 'Arial', size: 16, color: '000000' } as PptxTextRun);
      const body = p.runs
        .map((r) =>
          r.br
            ? `<a:br>${runPropsXml(r.like || last, 'rPr', weightFaces)}</a:br>`
            : `<a:r>${runPropsXml(r, 'rPr', weightFaces)}<a:t>${esc(r.text || '')}</a:t></a:r>`,
        )
        .join('');
      const spc = `<a:lnSpc><a:spcPts val="${clampSpcPts(p.L, 0)}"/></a:lnSpc><a:spcBef><a:spcPts val="${clampSpcPts(p.before, 0)}"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft>`;
      return `<a:p><a:pPr marL="0" indent="0" algn="${algn}" fontAlgn="base" latinLnBrk="0" eaLnBrk="0" hangingPunct="0">${spc}<a:buNone/></a:pPr>${body}${runPropsXml(last, 'endParaRPr', weightFaces)}</a:p>`;
    })
    .join('');
  const body = `<a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"${it.vert ? ` vert="${it.vert}"` : ''}><a:noAutofit/></a:bodyPr><a:lstStyle/>`;
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(it.name || `Text ${id}`)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr>${xfrmXml(it.x, it.y, it.w, it.h, it.rot)}${geomXml('rect')}<a:noFill/></p:spPr><p:txBody>${body}${paras}</p:txBody></p:sp>`
  );
}

// ---------------------------------------------------------------- package

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

interface RelItem {
  id: string;
  type: string;
  target: string;
}

const relsXml = (list: RelItem[]): string =>
  `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list
    .map((r) => `<Relationship Id="${r.id}" Type="${REL}/${r.type}" Target="${esc(r.target)}"/>`)
    .join('')}</Relationships>`;

const EMPTY_TREE =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

const themeXml = (font: string): string =>
  `${XML}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Deck"><a:themeElements>` +
  '<a:clrScheme name="Deck"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>' +
  '<a:accent1><a:srgbClr val="1A56C2"/></a:accent1><a:accent2><a:srgbClr val="D2232A"/></a:accent2><a:accent3><a:srgbClr val="1C3766"/></a:accent3><a:accent4><a:srgbClr val="BF3327"/></a:accent4><a:accent5><a:srgbClr val="6B7280"/></a:accent5><a:accent6><a:srgbClr val="9CA3AF"/></a:accent6>' +
  '<a:hlink><a:srgbClr val="1A56C2"/></a:hlink><a:folHlink><a:srgbClr val="6B7280"/></a:folHlink></a:clrScheme>' +
  `<a:fontScheme name="Deck"><a:majorFont><a:latin typeface="${esc(font)}"/><a:ea typeface="${esc(font)}"/><a:cs typeface="${esc(font)}"/></a:majorFont><a:minorFont><a:latin typeface="${esc(font)}"/><a:ea typeface="${esc(font)}"/><a:cs typeface="${esc(font)}"/></a:minorFont></a:fontScheme>` +
  '<a:fmtScheme name="Deck"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
  '<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
  '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
  '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
  '</a:themeElements></a:theme>';

function notesMasterXml(): string {
  return (
    `${XML}<p:notesMaster ${NS}><p:cSld>` +
    '<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>' +
    `<p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>` +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:notesStyle><a:lvl1pPr><a:defRPr sz="1200"/></a:lvl1pPr></p:notesStyle></p:notesMaster>'
  );
}

function notesSlideXml(notesText: string): string {
  const lines = notesText.replace(/\r\n/g, '\n').split('\n');
  const paras = lines
    .map((line) => {
      const lang = /[\u3400-\u9FFF]/.test(line) ? 'zh-CN' : 'en-US';
      return `<a:p><a:r><a:rPr lang="${lang}" sz="1200"/><a:t>${esc(line)}</a:t></a:r></a:p>`;
    })
    .join('');
  return (
    `${XML}<p:notes ${NS}><p:cSld><p:spTree>${EMPTY_TREE}` +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="685800" y="4343400"/><a:ext cx="5486400" cy="4114800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp>` +
    '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>'
  );
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
};

const CONTENT_TYPE_MIME: Record<string, string> = {
  ...MIME,
  svg: 'image/svg+xml',
};

function tryTranscodeToPngSync(input: { filePath?: string; dataUrl?: string }): Buffer | null {
  try {
    if (input.filePath && typeof nativeImage?.createFromPath === 'function') {
      const img = nativeImage.createFromPath(input.filePath);
      if (!img.isEmpty()) {
        const png = img.toPNG();
        if (png.length > 0) return png;
      }
    }
    if (input.dataUrl && typeof nativeImage?.createFromDataURL === 'function') {
      const img = nativeImage.createFromDataURL(input.dataUrl);
      if (!img.isEmpty()) {
        const png = img.toPNG();
        if (png.length > 0) return png;
      }
    }
  } catch {}
  return null;
}

function buildPptxZipEntries(deck: PptxBuildDeck, preloadedFiles?: Map<string, Buffer>): ZipEntry[] {
  const font = deck.font || 'Noto Sans SC';
  const weightFaces = deck.weightFaces ?? WEIGHT_FACES;
  const files: ZipEntry[] = [];
  const add = (name: string, data: string | Buffer, store = false, owned?: boolean) =>
    files.push({
      name,
      data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'),
      store,
      owned: owned ?? !Buffer.isBuffer(data),
    });

  let nextMediaIndex = 0;
  const media = new Map<string, { name: string; ext: string }>();
  const svgMedia = new Map<string, { name: string; ext: 'svg' }>();
  const svgSanitizeCache = new Map<string, Buffer | null>();

  const mediaFor = (it: PptxPicItem) => {
    let ownedData = !it.data;
    let data =
      it.data ||
      (it.src ? (preloadedFiles?.get(it.src) ?? fs.readFileSync(it.src)) : Buffer.alloc(0));
    const key =
      it.src ||
      it.key ||
      `inline-${crypto.createHash('sha1').update(data).digest('hex')}`;
    if (media.has(key)) return media.get(key)!;
    const rawExt = (it.ext || path.extname(it.src || '').slice(1) || 'png').toLowerCase();
    let normExt = rawExt === 'jpeg' ? 'jpg' : rawExt;
    if (!MIME[normExt]) {
      const transcoded = it.src ? tryTranscodeToPngSync({ filePath: it.src }) : null;
      if (transcoded) {
        data = transcoded;
        ownedData = true;
        normExt = 'png';
      } else {
        throw new Error(`Unsupported PPTX image extension "${normExt}" without PNG transcode`);
      }
    }
    const m = { name: `image${++nextMediaIndex}.${normExt}`, ext: normExt };
    media.set(key, m);
    add(`ppt/media/${m.name}`, data, true, ownedData);
    return m;
  };

  const svgMediaFor = (rawSvg: Buffer): { name: string; ext: 'svg' } | null => {
    const rawHash = crypto.createHash('sha256').update(rawSvg).digest('hex');
    let safeSvg: Buffer | null;
    if (svgSanitizeCache.has(rawHash)) {
      safeSvg = svgSanitizeCache.get(rawHash) ?? null;
    } else {
      safeSvg = prepareSafeSvgBlipBuffer(rawSvg);
      svgSanitizeCache.set(rawHash, safeSvg);
    }
    if (!safeSvg) return null;
    const contentHash = crypto.createHash('sha256').update(safeSvg).digest('hex');
    const existing = svgMedia.get(contentHash);
    if (existing) return existing;
    const m: { name: string; ext: 'svg' } = { name: `image${++nextMediaIndex}.svg`, ext: 'svg' };
    svgMedia.set(contentHash, m);
    add(`ppt/media/${m.name}`, safeSvg, false, true);
    return m;
  };

  const notesSlideNumbers: number[] = [];

  deck.slides.forEach((s, si) => {
    const n = si + 1;
    let id = 1;
    const relList: RelItem[] = [
      { id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' },
    ];
    const ridOf = new Map<string, string>();
    const ensureImageRid = (mediaName: string): string => {
      const existing = ridOf.get(mediaName);
      if (existing) return existing;
      const rid = `rId${relList.length + 1}`;
      ridOf.set(mediaName, rid);
      relList.push({ id: rid, type: 'image', target: `../media/${mediaName}` });
      return rid;
    };
    const one = (it: PptxDisplayItem): string => {
      const my = ++id;
      if (it.t === 'group') return groupXml(it, my, it.items.map(one).join(''));
      if (it.t === 'path') return pathShapeXml(it, my);
      if (it.t === 'rect') return shapeXml(it, my);
      if (it.t === 'line') return lineShapeXml(it, my);
      if (it.t === 'text') return textXml(it, my, weightFaces);
      if (it.t === 'pic') {
        const m = mediaFor(it);
        const pngRid = ensureImageRid(m.name);
        let svgRid: string | undefined;
        let rawSvgCandidate: Buffer | null = it.svgData ?? null;
        if (!rawSvgCandidate && it.src && isSvgExt(it.ext || path.extname(it.src).slice(1))) {
          const preloaded = preloadedFiles?.get(it.src);
          rawSvgCandidate = preloaded ? prepareSafeSvgBlipBuffer(preloaded) : readSafeSvgFromFile(it.src);
        }
        if (rawSvgCandidate) {
          const sm = svgMediaFor(rawSvgCandidate);
          if (sm) {
            svgRid = ensureImageRid(sm.name);
          }
        }
        return picXml(it, my, pngRid, svgRid);
      }
      return '';
    };
    const shapes = s.items.map(one).join('');
    const bg = s.bg
      ? `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${s.bg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
      : '';

    const notesText = s.notes?.trim();
    if (notesText) {
      notesSlideNumbers.push(n);
      const notesRid = `rId${relList.length + 1}`;
      relList.push({ id: notesRid, type: 'notesSlide', target: `../notesSlides/notesSlide${n}.xml` });
      add(`ppt/notesSlides/notesSlide${n}.xml`, notesSlideXml(notesText));
      add(
        `ppt/notesSlides/_rels/notesSlide${n}.xml.rels`,
        relsXml([
          { id: 'rId1', type: 'notesMaster', target: '../notesMasters/notesMaster1.xml' },
          { id: 'rId2', type: 'slide', target: `../slides/slide${n}.xml` },
        ]),
      );
    }

    add(
      `ppt/slides/slide${n}.xml`,
      `${XML}<p:sld ${NS}><p:cSld${s.label ? ` name="${esc(s.label)}"` : ''}>${bg}<p:spTree>${EMPTY_TREE}${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
    );
    add(`ppt/slides/_rels/slide${n}.xml.rels`, relsXml(relList));
  });

  const count = deck.slides.length;
  const hasNotes = notesSlideNumbers.length > 0;

  add('ppt/theme/theme1.xml', themeXml(font));
  add(
    'ppt/slideMasters/slideMaster1.xml',
    `${XML}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>` +
      '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
      '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>',
  );
  add(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    relsXml([
      { id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' },
      { id: 'rId2', type: 'theme', target: '../theme/theme1.xml' },
    ]),
  );
  add(
    'ppt/slideLayouts/slideLayout1.xml',
    `${XML}<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
  );
  add(
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    relsXml([{ id: 'rId1', type: 'slideMaster', target: '../slideMasters/slideMaster1.xml' }]),
  );

  if (hasNotes) {
    add('ppt/theme/theme2.xml', themeXml(font));
    add('ppt/notesMasters/notesMaster1.xml', notesMasterXml());
    add(
      'ppt/notesMasters/_rels/notesMaster1.xml.rels',
      relsXml([{ id: 'rId1', type: 'theme', target: '../theme/theme2.xml' }]),
    );
  }

  const presRels: RelItem[] = [
    { id: 'rId1', type: 'slideMaster', target: 'slideMasters/slideMaster1.xml' },
    ...deck.slides.map((_, i) => ({
      id: `rId${i + 2}`,
      type: 'slide',
      target: `slides/slide${i + 1}.xml`,
    })),
    { id: `rId${count + 2}`, type: 'theme', target: 'theme/theme1.xml' },
  ];
  const notesMasterRid = `rId${count + 3}`;
  if (hasNotes) {
    presRels.push({
      id: notesMasterRid,
      type: 'notesMaster',
      target: 'notesMasters/notesMaster1.xml',
    });
  }

  // Strict ECMA-376 CT_Presentation element order:
  // sldMasterIdLst -> notesMasterIdLst -> sldIdLst -> sldSz -> notesSz
  add(
    'ppt/presentation.xml',
    `${XML}<p:presentation ${NS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      (hasNotes ? `<p:notesMasterIdLst><p:notesMasterId r:id="${notesMasterRid}"/></p:notesMasterIdLst>` : '') +
      `<p:sldIdLst>${deck.slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst>` +
      '<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>',
  );
  add('ppt/_rels/presentation.xml.rels', relsXml(presRels));

  add(
    'docProps/core.xml',
    `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(deck.title || '')}</dc:title><dc:creator>${esc(deck.author || tr('Auro PPT 创作坊'))}</dc:creator></cp:coreProperties>`,
  );
  add(
    'docProps/app.xml',
    `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Auro PPT Studio</Application><Slides>${count}</Slides></Properties>`,
  );
  add(
    '_rels/.rels',
    `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/>` +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      `<Relationship Id="rId3" Type="${REL}/extended-properties" Target="docProps/app.xml"/></Relationships>`,
  );

  const exts = new Set([...media.values()].map((m) => m.name.split('.').pop() || 'png'));
  if (svgMedia.size > 0) exts.add('svg');
  add(
    '[Content_Types].xml',
    `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
      [...exts]
        .map((e) => `<Default Extension="${e}" ContentType="${CONTENT_TYPE_MIME[e] || 'application/octet-stream'}"/>`)
        .join('') +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
      '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
      (hasNotes
        ? '<Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
          '<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>'
        : '') +
      deck.slides
        .map(
          (_, i) =>
            `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
        )
        .join('') +
      notesSlideNumbers
        .map(
          (n) =>
            `<Override PartName="/ppt/notesSlides/notesSlide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
        )
        .join('') +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>',
  );

  // [Content_Types].xml first, as Office writes it
  files.unshift(files.pop()!);
  return files;
}

export function buildPptxBuffer(deck: PptxBuildDeck): Buffer {
  return zipEntries(buildPptxZipEntries(deck));
}

export async function buildPptxBufferAsync(deck: PptxBuildDeck, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) throw createPptxAbortError();
  const filePaths = new Set<string>();
  const collectSrcs = (items: PptxDisplayItem[]) => {
    for (const it of items) {
      if (it.t === 'group') {
        collectSrcs(it.items);
      } else if (it.t === 'pic' && it.src && (!it.data || isSvgExt(it.ext || path.extname(it.src).slice(1)))) {
        filePaths.add(it.src);
      }
    }
  };
  for (const s of deck.slides) collectSrcs(s.items);

  const preloadFiles = async (): Promise<Map<string, Buffer>> => {
    const preloadedFiles = new Map<string, Buffer>();
    if (filePaths.size > 0) {
      await mapPptxConcurrency(
        [...filePaths],
        PPTX_MEDIA_READ_CONCURRENCY,
        async (fp) => {
          preloadedFiles.set(fp, await readFile(fp));
        },
        signal,
      );
    }
    return preloadedFiles;
  };

  const preloadedFiles = await preloadFiles();
  if (signal?.aborted) throw createPptxAbortError();
  const files = buildPptxZipEntries(deck, preloadedFiles);
  try {
    return await zipEntriesAsync(files, signal);
  } catch (err) {
    if (err instanceof TransferredZipBuffersDetachedError) {
      if (signal?.aborted) throw createPptxAbortError();
      const freshPreloaded = await preloadFiles();
      if (signal?.aborted) throw createPptxAbortError();
      const freshFiles = buildPptxZipEntries(deck, freshPreloaded);
      return zipEntriesMainThreadAsync(freshFiles, signal);
    }
    throw err;
  }
}

// ---------------------------------------------------------------- deck assembly

export interface PatchShot {
  data: Buffer;
  key: string;
}

export interface AssembleDeckOptions extends WritePptxOptions {
  resolveUrlToFile?: (url: string) => string | null;
  transcodeImageToPng?: (input: {
    filePath?: string;
    dataUrl?: string;
    ext: string;
    widthPx?: number;
    heightPx?: number;
  }) => Buffer | null;
  transcodeImageToPngAsync?: (input: {
    url: string;
    filePath?: string;
    ext: string;
    widthPx?: number;
    heightPx?: number;
  }) => Promise<Buffer | null>;
  signal?: AbortSignal;
}

export function assembleDeckForPptx(
  data: DeckExportData,
  shots: Map<number, PatchShot>,
  opts: AssembleDeckOptions = {},
): { deck: PptxBuildDeck; counts: PptxExportCounts; fonts: string[]; warnings: DeckExportWarning[] } {
  const counts: PptxExportCounts = { text: 0, rect: 0, line: 0, path: 0, group: 0, pic: 0, patch: 0 };
  const fonts = new Set<string>();
  const warnings: DeckExportWarning[] = [...(data.warnings || [])];

  const metaById = new Map<string, PptxSlideMetaInput>();
  const visibleMeta: PptxSlideMetaInput[] = [];
  for (const m of opts.slidesMeta ?? []) {
    if (m.id) metaById.set(m.id, m);
    if (!m.skip) visibleMeta.push(m);
  }
  const outlineById = new Map<string, PptxOutlineSlideMetaInput>();
  const visibleOutline: PptxOutlineSlideMetaInput[] = [];
  for (const o of opts.outlineSlides ?? []) {
    if (o.id) outlineById.set(o.id, o);
    if (!o.skip) visibleOutline.push(o);
  }
  const hasPlaybookNotesOpts = Boolean(opts.playbookId || opts.deliveryMode || opts.outlineSlides?.length);
  const svgFileCache = new Map<string, Buffer | null>();
  const svgDataUrlCache = new Map<string, Buffer | null>();
  const getSafeSvgFromFileCached = (filePath: string): Buffer | null => {
    if (svgFileCache.has(filePath)) return svgFileCache.get(filePath) ?? null;
    const safe = readSafeSvgFromFile(filePath);
    svgFileCache.set(filePath, safe);
    return safe;
  };
  const getSafeSvgFromDataUrlCached = (dataUrl: string): Buffer | null => {
    if (svgDataUrlCache.has(dataUrl)) return svgDataUrlCache.get(dataUrl) ?? null;
    const decoded = decodeSvgDataUrl(dataUrl);
    const safe = decoded ? prepareSafeSvgBlipBuffer(decoded) : null;
    svgDataUrlCache.set(dataUrl, safe);
    return safe;
  };
  const svgFieldsFor = (svgBuf: Buffer | null): { svgData?: Buffer; svgKey?: string } =>
    svgBuf
      ? { svgData: svgBuf, svgKey: `svg-${crypto.createHash('sha256').update(svgBuf).digest('hex')}` }
      : { svgData: undefined, svgKey: undefined };

  const slides: PptxBuildSlide[] = (data.slides || []).map((s, si) => {
    const meta = (s.slideId && metaById.get(s.slideId)) || visibleMeta[si];
    const outlineSpec =
      (s.slideId && outlineById.get(s.slideId)) ||
      (meta?.id && outlineById.get(meta.id)) ||
      visibleOutline[si];
    const notes = hasPlaybookNotesOpts
      ? formatCardsAsSpeakerNotes(meta?.cards, {
          playbookId: opts.playbookId,
          deliveryMode: opts.deliveryMode,
          conclusion: meta?.conclusion || outlineSpec?.conclusion,
          speakerIntent: outlineSpec?.speakerIntent,
        })
      : formatCardsAsSpeakerNotes(meta?.cards);

    // Geometry-only groups used to be opaque. Composed blocks can also contain text and media.
    function append(it: PptxDisplayItem, items: PptxDisplayItem[]): void {
      if (it.t === 'group') {
        const children: PptxDisplayItem[] = [];
        for (const child of it.items) append(child, children);
        if (children.length) {
          counts.group += 1;
          items.push({ ...it, items: children });
        }
        return;
      }
      if (it.t === 'text') {
        for (const p of it.paras || []) {
          for (const r of p.runs || []) {
            if (!r.br) fonts.add(faceFor(r.font, r.weight, WEIGHT_FACES).typeface);
          }
        }
        counts.text += 1;
        items.push(it);
        return;
      }
      if (it.t === 'patch') {
        const shot = shots.get(it.id);
        if (!shot) {
          warnings.push({ slide: si + 1, label: s.label || '', why: tr('局部图像未能导出'), text: it.name || '' });
          return;
        }
        counts.patch += 1;
        items.push({
          t: 'pic',
          x: it.x,
          y: it.y,
          w: it.w,
          h: it.h,
          name: it.name,
          data: shot.data,
          key: shot.key,
          ext: 'png',
        });
        return;
      }
      if (it.t === 'pic') {
        counts.pic += 1;
        if (it.data || it.src) {
          const inlineExt = (it.ext || path.extname(it.src || '').slice(1) || 'png').toLowerCase();
          const normInline = inlineExt === 'jpeg' ? 'jpg' : inlineExt === 'svg+xml' ? 'svg' : inlineExt;
          if (!MIME[normInline]) {
            const transcoded =
              opts.transcodeImageToPng?.({ filePath: it.src, ext: normInline, widthPx: it.w, heightPx: it.h }) ??
              (it.src ? tryTranscodeToPngSync({ filePath: it.src }) : null);
            if (transcoded) {
              let safeSvg: Buffer | null = null;
              if (normInline === 'svg') {
                if (it.svgData) {
                  safeSvg = prepareSafeSvgBlipBuffer(it.svgData);
                } else if (it.src) {
                  safeSvg = getSafeSvgFromFileCached(it.src);
                } else if (it.data) {
                  safeSvg = prepareSafeSvgBlipBuffer(it.data);
                }
              }
              items.push({
                ...it,
                src: undefined,
                data: transcoded,
                key: `transcoded-${crypto.createHash('sha1').update(transcoded).digest('hex')}`,
                ext: 'png',
                ...svgFieldsFor(safeSvg),
              });
            } else {
              warnings.push({
                slide: si + 1,
                label: s.label || '',
                why: `unsupported image format (.${normInline}) could not be transcoded to PNG — left out of the pptx`,
                text: (it.src || it.name || '').slice(0, 80),
              });
            }
            return;
          }
          if (it.svgData) {
            const safeSvg = prepareSafeSvgBlipBuffer(it.svgData);
            items.push({ ...it, ...svgFieldsFor(safeSvg) });
            return;
          }
          items.push(it);
          return;
        }
        const url = it.url || '';
        const { url: _ignored, ...rest } = it;
        const m = /^data:image\/(png|jpeg|jpg|gif);base64,(.*)$/is.exec(url);
        if (m) {
          const buf = Buffer.from(m[2], 'base64');
          items.push({
            ...rest,
            data: buf,
            key: `data-${crypto.createHash('sha1').update(buf).digest('hex')}`,
            ext: m[1].toLowerCase(),
          });
          return;
        }
        const otherDataMatch = /^data:image\/([a-z0-9.+-]+)[;,]/i.exec(url);
        if (otherDataMatch) {
          const dataExt = otherDataMatch[1].toLowerCase();
          const transcoded =
            opts.transcodeImageToPng?.({ dataUrl: url, ext: dataExt, widthPx: it.w, heightPx: it.h }) ??
            tryTranscodeToPngSync({ dataUrl: url });
          if (transcoded) {
            const safeSvg = isSvgExt(dataExt) ? getSafeSvgFromDataUrlCached(url) : null;
            items.push({
              ...rest,
              data: transcoded,
              key: `transcoded-${crypto.createHash('sha1').update(transcoded).digest('hex')}`,
              ext: 'png',
              ...svgFieldsFor(safeSvg),
            });
          } else {
            warnings.push({
              slide: si + 1,
              label: s.label || '',
              why: `unsupported data:image/${dataExt} could not be transcoded to PNG — left out of the pptx`,
              text: url.slice(0, 80),
            });
          }
          return;
        }
        let file: string | null = null;
        if (opts.resolveUrlToFile) {
          file = opts.resolveUrlToFile(url);
        }
        let isReadableFile = false;
        if (file) {
          try {
            isReadableFile = fs.statSync(file).isFile();
          } catch {
            isReadableFile = false;
          }
        }
        if (!file || !isReadableFile) {
          warnings.push({
            slide: si + 1,
            label: s.label || '',
            why: 'image file could not be read — left out of the pptx',
            text: url.slice(0, 80),
          });
          return;
        }
        const fileExt = path.extname(file).slice(1).toLowerCase();
        const normFileExt = fileExt === 'jpeg' ? 'jpg' : fileExt === 'svg+xml' ? 'svg' : fileExt;
        if (!MIME[normFileExt]) {
          const transcoded =
            opts.transcodeImageToPng?.({ filePath: file, ext: normFileExt, widthPx: it.w, heightPx: it.h }) ??
            tryTranscodeToPngSync({ filePath: file });
          if (transcoded) {
            const safeSvg = isSvgExt(normFileExt) ? getSafeSvgFromFileCached(file) : null;
            items.push({
              ...rest,
              data: transcoded,
              key: `transcoded-${crypto.createHash('sha1').update(transcoded).digest('hex')}`,
              ext: 'png',
              ...svgFieldsFor(safeSvg),
            });
          } else {
            warnings.push({
              slide: si + 1,
              label: s.label || '',
              why: `unsupported image format (.${normFileExt || 'unknown'}) could not be transcoded to PNG — left out of the pptx`,
              text: url.slice(0, 80),
            });
          }
          return;
        }
        items.push({ ...rest, src: file });
        return;
      }
      if (it.t === 'rect') counts.rect += 1;
      else if (it.t === 'line') counts.line += 1;
      else if (it.t === 'path') counts.path += 1;
      items.push(it);
    }

    const items: PptxDisplayItem[] = [];
    for (const it of s.items || []) append(it, items);
    return {
      slideId: s.slideId,
      bg: s.bg,
      label: s.label,
      notes: notes || undefined,
      items,
    };
  });

  return {
    deck: {
      slides,
      title: opts.title || tr('Auro 演示文稿'),
      author: opts.author || tr('Auro PPT 创作坊'),
      font: opts.font || 'Noto Sans SC',
      weightFaces: WEIGHT_FACES,
    },
    counts,
    fonts: [...fonts].sort(),
    warnings,
  };
}

export interface PptxTranscodeTarget {
  key: string;
  url: string;
  filePath?: string;
  ext: string;
  widthPx: number;
  heightPx: number;
}

export function collectMaxTranscodeTargets(
  data: DeckExportData,
  resolveUrlToFile?: (url: string) => string | null,
): PptxTranscodeTarget[] {
  const targets = new Map<string, PptxTranscodeTarget>();
  const record = (
    key: string,
    url: string,
    ext: string,
    w: number,
    h: number,
    filePath?: string,
  ) => {
    const safeW = Number.isFinite(w) && w > 0 ? w : 0;
    const safeH = Number.isFinite(h) && h > 0 ? h : 0;
    const prev = targets.get(key);
    if (prev) {
      prev.widthPx = Math.max(prev.widthPx, safeW);
      prev.heightPx = Math.max(prev.heightPx, safeH);
      if (url && (!prev.url || prev.url === prev.filePath)) prev.url = url;
      if (!prev.ext && ext) prev.ext = ext;
    } else {
      targets.set(key, {
        key,
        url: url || filePath || '',
        ...(filePath ? { filePath } : {}),
        ext,
        widthPx: safeW,
        heightPx: safeH,
      });
    }
  };

  for (const slide of data.slides || []) {
    for (const it of pptxLeaves(slide.items || [])) {
      if (it.t !== 'pic' || it.data) continue;
      const url = it.url || '';
      if (/^data:image\/(png|jpeg|jpg|gif);base64,/i.test(url)) continue;
      const otherDataMatch = /^data:image\/([a-z0-9.+-]+)[;,]/i.exec(url);
      if (otherDataMatch) {
        const rawExt = otherDataMatch[1].toLowerCase();
        const dataExt = rawExt === 'svg+xml' ? 'svg' : rawExt;
        record(url, url, dataExt, it.w, it.h);
        continue;
      }
      const resolvedFile = it.src || (resolveUrlToFile ? resolveUrlToFile(url) : null);
      if (!resolvedFile) continue;
      const fileExt = (it.ext || path.extname(resolvedFile).slice(1)).toLowerCase();
      const normExt = fileExt === 'jpeg' ? 'jpg' : fileExt === 'svg+xml' ? 'svg' : fileExt;
      if (!MIME[normExt]) {
        record(resolvedFile, url, normExt, it.w, it.h, resolvedFile);
      }
    }
  }
  return [...targets.values()];
}

export async function writeDeckPptxFile(
  data: DeckExportData,
  shots: Map<number, PatchShot>,
  outPptxPath: string,
  opts: AssembleDeckOptions = {},
): Promise<PptxExportResult> {
  if (opts.signal?.aborted) throw new Error(tr('操作已取消'));

  // If an async transcoder is provided (e.g. Chromium canvas inside exportStudioDeckPptx),
  // pre-scan the whole deck for the maximum rendered box of each non-native image (by resolvedFile / URL)
  // and transcode once at that peak size so reused SVGs/assets stay crisp everywhere while deduplicating PPTX media.
  let effectiveOpts = opts;
  if (opts.transcodeImageToPngAsync) {
    const cache = new Map<string, Buffer | null>();
    const targets = collectMaxTranscodeTargets(data, opts.resolveUrlToFile);
    const transcodeFn = opts.transcodeImageToPngAsync;
    await mapPptxConcurrency(
      targets,
      PPTX_TRANSCODE_CONCURRENCY,
      async (target) => {
        const png = await transcodeFn({
          url: target.url,
          ...(target.filePath ? { filePath: target.filePath } : {}),
          ext: target.ext,
          widthPx: target.widthPx,
          heightPx: target.heightPx,
        });
        cache.set(target.key, png);
      },
      opts.signal,
    );
    effectiveOpts = {
      ...opts,
      transcodeImageToPng: (req) => {
        if (req.dataUrl && cache.has(req.dataUrl)) return cache.get(req.dataUrl) ?? null;
        if (req.filePath && cache.has(req.filePath)) return cache.get(req.filePath) ?? null;
        return opts.transcodeImageToPng?.(req) ?? null;
      },
    };
  }

  if (opts.signal?.aborted) throw new Error(tr('操作已取消'));
  const assembled = assembleDeckForPptx(data, shots, effectiveOpts);
  if (opts.signal?.aborted) throw new Error(tr('操作已取消'));
  const buf = await buildPptxBufferAsync(assembled.deck, opts.signal);
  if (opts.signal?.aborted) throw new Error(tr('操作已取消'));

  // Stage beside the target for atomic replacement without lengthening its basename.
  const tmp = path.join(path.dirname(outPptxPath), `.auro-${crypto.randomBytes(8).toString('hex')}.tmp`);
  let written = false;
  try {
    await writeFile(tmp, buf, { flag: 'wx' });
    written = true;
    if (opts.signal?.aborted) throw new Error(tr('操作已取消'));
    await rename(tmp, outPptxPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (written || code !== 'EEXIST') await rm(tmp, { force: true }).catch(() => {});
    if (code === 'ENAMETOOLONG') {
      throw new Error(tr('PPTX 保存路径过长，请缩短文件名或选择上一级文件夹'), { cause: err });
    }
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
      throw new Error(tr('无法保存 PPTX，请关闭正在使用该文件的程序，或另存到有写入权限的文件夹'), { cause: err });
    }
    throw err;
  }
  return {
    slides: assembled.deck.slides.length,
    ...(data.chartChecks && { chartChecks: data.chartChecks }),
    counts: assembled.counts,
    notes: data.notes || {},
    warnings: assembled.warnings,
    fonts: assembled.fonts,
    bytes: buf.length,
  };
}
