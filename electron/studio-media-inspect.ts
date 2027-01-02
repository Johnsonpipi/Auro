import { tr } from './i18n';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { nativeImage } from 'electron';
import type { AgentTokenUsage } from './llm-agent';
import { generateJson, LlmError, type Part } from './llm';
import { activeCardModel, llmApiKey, llmSettings, studioAgentSettings } from './settings';
import { studioDeckDir } from './studio-store';
import type {
  StudioAgentEngine,
  StudioMediaCandidateRegion,
  StudioMediaVisionSummary,
  StudioProject,
  StudioUploadedImage,
  StudioUploadedVideo,
} from './types';

export const MAX_INSPECT_MEDIA_BATCH = 6;
const MAX_VISION_IMAGE_EDGE_PX = 1600;
const MAX_INLINE_IMAGE_BYTES = 6 * 1024 * 1024;
const SAFE_DECK_ASSET_REL_RE = /^assets\/[A-Za-z0-9._-]+$/;

export interface SampledVisionFrame {
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  base64: string;
  width?: number;
  height?: number;
  timestampSec?: number;
  label?: string;
}

export interface VisionAnalyzerInput {
  assetRelPath: string;
  name: string;
  kind: 'image' | 'video';
  frames: SampledVisionFrame[];
  focus?: string;
  signal?: AbortSignal;
}

export interface VisionAnalyzerOutput {
  screenTitle: string;
  visibleControls: string[];
  suggestedStepHint: string;
  candidateRegions?: StudioMediaCandidateRegion[];
  usage?: AgentTokenUsage;
}

export type VisionAnalyzerFn = (input: VisionAnalyzerInput) => Promise<VisionAnalyzerOutput>;

export type VideoKeyframeExtractorFn = (input: {
  videoPath: string;
  timestampsSec: number[];
  maxWidthPx: number;
  signal?: AbortSignal;
}) => Promise<SampledVisionFrame[]>;

export interface InspectUploadedMediaOptions {
  project: StudioProject;
  assets: string[];
  focus?: string;
  /** Force re-running vision extraction even if `visionSummary` is already cached for the same contentHash. */
  refresh?: boolean;
  /** Attach sampled base64 frames even on cache hits (defaults to false on cache hits to save context tokens). */
  includeRawImages?: boolean;
  deckRootDir?: string;
  engine?: StudioAgentEngine;
  visionEnabled?: boolean;
  hasBuiltinApiKey?: boolean;
  visionAnalyzer?: VisionAnalyzerFn;
  videoKeyframeExtractor?: VideoKeyframeExtractorFn;
  ffmpegBin?: string | null;
  signal?: AbortSignal;
}

export interface InspectedMediaItemResult {
  assetRelPath: string;
  name: string;
  kind: 'image' | 'video';
  isLogo?: boolean;
  cached: boolean;
  width?: number;
  height?: number;
  durationSec?: number;
  frameCount: number;
  frameSource?: 'image' | 'ffmpeg-keyframes' | 'poster-fallback' | 'none';
  delivery: 'vision-summary' | 'inline-image' | 'metadata-only';
  visionSummary?: StudioMediaVisionSummary;
  note?: string;
}

export interface InspectUploadedMediaBatchResult {
  ok: boolean;
  visionUnavailable?: boolean;
  visionUnavailableReason?: string;
  guidance?: string;
  mutatedProject: boolean;
  items: InspectedMediaItemResult[];
  unmatchedAssets?: string[];
  inlineImages: Array<{ mimeType: string; data: string }>;
  usage?: AgentTokenUsage;
  error?: string;
}

/**
 * Pure Buffer header parser for PNG, JPEG, WebP, and GIF dimensions (0ms, zero Electron dependency).
 */
export function readImageDimensionsFromBuffer(
  buf: Buffer,
): { width: number; height: number; mimeType: SampledVisionFrame['mimeType'] } | null {
  if (!buf || buf.length < 16) return null;

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR at offset 16..24
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height, mimeType: 'image/png' };
  }

  // 2. GIF: "GIF87a" or "GIF89a"
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height, mimeType: 'image/gif' };
  }

  // 3. WebP: "RIFF" .... "WEBP"
  if (
    buf.length >= 30 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      if (width > 0 && height > 0) return { width, height, mimeType: 'image/webp' };
    } else if (chunk === 'VP8 ' && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, mimeType: 'image/webp' };
    } else if (chunk === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (width > 0 && height > 0) return { width, height, mimeType: 'image/webp' };
    }
  }

  // 4. JPEG: FF D8 ... SOFn markers (C0..CF except C4, C8, CC)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height, mimeType: 'image/jpeg' };
      }
      offset += segLen;
    }
  }

  return null;
}

function inferMimeFromExt(relPath: string): SampledVisionFrame['mimeType'] {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

/**
 * Resolves a deck-relative `assets/...` path while strictly preventing path traversal and symlink escapes.
 */
export async function resolveSafeDeckAssetPath(deckRoot: string, assetRelPath: string): Promise<string | null> {
  const cleaned = String(assetRelPath || '').trim().replace(/\\/g, '/');
  if (!SAFE_DECK_ASSET_REL_RE.test(cleaned) || cleaned.includes('..')) {
    return null;
  }
  const candidate = path.resolve(deckRoot, cleaned);
  if (!existsSync(candidate)) return null;
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(deckRoot), realpath(candidate)]);
    const rel = path.relative(realRoot, realTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

/**
 * Downscales large UI screenshots to <=1600px JPEG when Electron `nativeImage` is active,
 * falling back cleanly to original bytes + pure-Buffer dimension parsing in plain Node test runs.
 */
export function sampleImageBufferForVision(
  buf: Buffer,
  fallbackRelPath: string,
  maxEdgePx = MAX_VISION_IMAGE_EDGE_PX,
): { frame: SampledVisionFrame | null; origWidth?: number; origHeight?: number } {
  const parsed = readImageDimensionsFromBuffer(buf);
  const mimeType = parsed?.mimeType ?? inferMimeFromExt(fallbackRelPath);
  let origWidth = parsed?.width;
  let origHeight = parsed?.height;

  const hasNativeImage =
    typeof nativeImage === 'object' &&
    nativeImage !== null &&
    typeof (nativeImage as { createFromBuffer?: unknown }).createFromBuffer === 'function';

  if (hasNativeImage) {
    try {
      const img = nativeImage.createFromBuffer(buf);
      if (!img.isEmpty()) {
        const size = img.getSize();
        if (size.width > 0 && size.height > 0) {
          origWidth = size.width;
          origHeight = size.height;
        }
        const maxDim = Math.max(size.width, size.height);
        const needsResize = maxDim > maxEdgePx || buf.length > 1_200_000;
        if (needsResize && size.width > 0 && size.height > 0) {
          const scale = Math.min(1, maxEdgePx / maxDim);
          const targetW = Math.max(1, Math.round(size.width * scale));
          const targetH = Math.max(1, Math.round(size.height * scale));
          const resized = scale < 1 ? img.resize({ width: targetW, height: targetH, quality: 'better' }) : img;
          const jpegBuf = resized.toJPEG(84);
          if (jpegBuf.length > 0 && jpegBuf.length <= MAX_INLINE_IMAGE_BYTES) {
            return {
              origWidth,
              origHeight,
              frame: {
                mimeType: 'image/jpeg',
                base64: jpegBuf.toString('base64'),
                width: targetW,
                height: targetH,
              },
            };
          }
        }
      }
    } catch {
      // Fall through to raw buffer path
    }
  }

  if (buf.length > MAX_INLINE_IMAGE_BYTES) {
    return { origWidth, origHeight, frame: null };
  }
  return {
    origWidth,
    origHeight,
    frame: {
      mimeType,
      base64: buf.toString('base64'),
      width: origWidth,
      height: origHeight,
    },
  };
}

export function resolveFfmpegBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const envFfmpeg = (env.FFMPEG_PATH ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (envFfmpeg && existsSync(envFfmpeg)) return envFfmpeg;

  const exeNames = process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'];
  const procRes = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidateDirs: string[] = [];
  if (procRes && procRes.trim()) {
    candidateDirs.push(path.join(procRes, 'bin'), procRes);
  }
  candidateDirs.push(path.join(process.cwd(), 'resources', 'bin'));

  const rawPath = env.PATH ?? env.Path ?? '';
  if (rawPath) {
    const sep = process.platform === 'win32' ? ';' : ':';
    for (const entry of rawPath.split(sep)) {
      const cleaned = entry.trim().replace(/^"(.*)"$/, '$1');
      if (cleaned) candidateDirs.push(cleaned);
    }
  }

  for (const dir of candidateDirs) {
    for (const exe of exeNames) {
      const full = path.join(dir, exe);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export function planVideoKeyframeTimestamps(durationSec?: number): number[] {
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
    return [0.4, 2.0, 4.5];
  }
  if (durationSec <= 2.5) {
    return [Math.max(0.1, Number((durationSec * 0.35).toFixed(2)))];
  }
  if (durationSec < 10) {
    return [0.15, 0.5, 0.85].map((r) => Number((durationSec * r).toFixed(2)));
  }
  return [0.1, 0.38, 0.66, 0.9].map((r) => Number((durationSec * r).toFixed(2)));
}

function runFfmpegExtractSingleFrame(
  ffmpegBin: string,
  videoPath: string,
  timestampSec: number,
  outJpgPath: string,
  maxWidthPx: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-ss',
      String(Math.max(0, timestampSec)),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-vf',
      `scale='min(${Math.max(320, Math.round(maxWidthPx))},iw)':-2`,
      '-q:v',
      '4',
      outJpgPath,
    ];
    const child = execFile(ffmpegBin, args, { timeout: 15_000, windowsHide: true }, (err) => {
      if (err) reject(err);
      else resolve();
    });
    if (signal) {
      const onAbort = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      child.once('close', () => signal.removeEventListener('abort', onAbort));
    }
  });
}

async function extractVideoKeyframesWithFfmpeg(
  ffmpegBin: string,
  videoPath: string,
  timestampsSec: number[],
  maxWidthPx = 1280,
  signal?: AbortSignal,
): Promise<SampledVisionFrame[]> {
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'auro-vid-frames-'));
  try {
    signal?.throwIfAborted();
    const results = await Promise.all(
      timestampsSec.map(async (ts, i): Promise<SampledVisionFrame | null> => {
        signal?.throwIfAborted();
        const outPath = path.join(tmpDir, `frame-${i + 1}.jpg`);
        try {
          await runFfmpegExtractSingleFrame(ffmpegBin, videoPath, ts, outPath, maxWidthPx, signal);
          if (!existsSync(outPath)) return null;
          const buf = await readFile(outPath);
          if (buf.length === 0 || buf.length > MAX_INLINE_IMAGE_BYTES) return null;
          const dims = readImageDimensionsFromBuffer(buf);
          return {
            mimeType: 'image/jpeg',
            base64: buf.toString('base64'),
            width: dims?.width,
            height: dims?.height,
            timestampSec: ts,
            label: tr('关键帧 {0} ({1}s)', i + 1, ts),
          };
        } catch (err) {
          if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
          // Individual seek beyond short video duration is non-fatal
          return null;
        }
      }),
    );
    return results.filter((f): f is SampledVisionFrame => f !== null);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

const str = (description: string) => ({ type: 'STRING', description });
const num = (description: string) => ({ type: 'NUMBER', description });

const MEDIA_VISION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    screenTitle: str('画面对应的软件界面、网页、弹窗或图表名称（≤28 字，无标题时概括画面主体）'),
    visibleControls: {
      type: 'ARRAY',
      items: str('画面中清晰可见的按钮、菜单项、页签、输入框标签或关键指标原文（精确抄录原词，绝不编造，每项 ≤24 字）'),
      description: '真实可见的核心界面控件/按钮/菜单原文列表（最多 14 项）',
    },
    suggestedStepHint: str('该画面所处的操作步骤或展示重点说明（若是多帧视频请概括从首帧到末帧的操作流转，≤90 字）'),
    candidateRegions: {
      type: 'ARRAY',
      description: '最多 5 个最关键的操作按钮或核心区域归一化包围盒（供后续画框打点，拿不准可返回空数组）',
      items: {
        type: 'OBJECT',
        properties: {
          label: str('控件或区域名称（≤18 字）'),
          x: num('左上角归一化横坐标 (0~1)'),
          y: num('左上角归一化纵坐标 (0~1)'),
          w: num('归一化宽度 (0~1)'),
          h: num('归一化高度 (0~1)'),
        },
        required: ['label', 'x', 'y', 'w', 'h'],
      },
    },
  },
  required: ['screenTitle', 'visibleControls', 'suggestedStepHint', 'candidateRegions'],
};

const MEDIA_VISION_SYSTEM_PROMPT = `你是精准的软件界面与演示素材视觉解析器。
请仔细查看用户上传的真实截图或录屏关键帧，提取准确的界面名称、画面中真实可见的控件/按钮原文、操作流转状态以及关键交互区域的归一化坐标（0 到 1）。
最高铁律：
1. \`visibleControls\` 必须 100% 精确抄录画面中肉眼能看清的按钮、菜单、页签或字段原字，看不清或不存在的绝不凭常识脑补！
2. 归一化坐标 \`(x, y, w, h)\` 以整张图片左上角为 \`(0, 0)\`、右下角为 \`(1, 1)\`。若为纯概念配图无明确 UI 控件，\`candidateRegions\` 返回空数组 \`[]\`。
3. 后续将根据坐标自动裁切、放大和标注。优先选与操作任务相关的小按钮、下拉箭头、输入框与菜单项。label 写可见原文，框紧贴完整控件边界，不框整栏或无关区域。位置不确定就省略。`;

export function sanitizeCandidateRegions(raw: unknown): StudioMediaCandidateRegion[] {
  if (!Array.isArray(raw)) return [];
  const out: StudioMediaCandidateRegion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 32) : '';
    const rawBox = Array.isArray(obj.box) ? obj.box : [obj.x, obj.y, obj.w, obj.h];
    if (!label || rawBox.length < 4) continue;
    const x = Number(rawBox[0]);
    const y = Number(rawBox[1]);
    const w = Number(rawBox[2]);
    const h = Number(rawBox[3]);
    if (![x, y, w, h].every((n) => Number.isFinite(n))) continue;
    if (x < -0.02 || y < -0.02 || w <= 0.008 || h <= 0.008 || x >= 1 || y >= 1) continue;
    const cx = Number(Math.max(0, Math.min(0.98, x)).toFixed(4));
    const cy = Number(Math.max(0, Math.min(0.98, y)).toFixed(4));
    const cw = Number(Math.max(0.01, Math.min(1 - cx, w)).toFixed(4));
    const ch = Number(Math.max(0.01, Math.min(1 - cy, h)).toFixed(4));
    out.push({ label, box: [cx, cy, cw, ch] });
    if (out.length >= 5) break;
  }
  return out;
}

async function defaultBuiltinVisionAnalyzer(input: VisionAnalyzerInput): Promise<VisionAnalyzerOutput> {
  const model = activeCardModel();
  const focusLine = input.focus?.trim() ? `\n本次重点关注：${input.focus.trim()}` : '';
  const parts: Part[] = [
    {
      text: `素材类型：${input.kind === 'video' ? `操作录屏（共抽取 ${input.frames.length} 张关键帧）` : '静态图片/界面截图'}｜文件名：《${input.name}》（\`${input.assetRelPath}\`）${focusLine}`,
    },
  ];
  for (const frame of input.frames) {
    if (frame.label) {
      parts.push({ text: `[${frame.label}]` });
    }
    parts.push({
      inlineData: {
        mimeType: frame.mimeType,
        data: frame.base64,
      },
    });
  }
  const raw = await generateJson<Record<string, unknown>>(
    model,
    MEDIA_VISION_SYSTEM_PROMPT,
    parts,
    MEDIA_VISION_SCHEMA,
    { signal: input.signal, temperature: 0.1 },
  );
  const screenTitle =
    (typeof raw?.screenTitle === 'string' && raw.screenTitle.trim().slice(0, 64)) || input.name;
  const visibleControls = Array.isArray(raw?.visibleControls)
    ? raw.visibleControls
        .map((c) => (typeof c === 'string' ? c.trim().slice(0, 36) : ''))
        .filter(Boolean)
        .slice(0, 14)
    : [];
  const suggestedStepHint =
    (typeof raw?.suggestedStepHint === 'string' && raw.suggestedStepHint.trim().slice(0, 220)) || '';
  const candidateRegions = sanitizeCandidateRegions(raw?.candidateRegions);
  return {
    screenTitle,
    visibleControls,
    suggestedStepHint,
    ...(candidateRegions.length > 0 ? { candidateRegions } : {}),
  };
}

type MatchedProjectMedia =
  | { kind: 'image'; item: StudioUploadedImage }
  | { kind: 'video'; item: StudioUploadedVideo };

function matchUploadedAsset(project: StudioProject, query: string): MatchedProjectMedia | null {
  const q = String(query || '').trim();
  if (!q) return null;
  const norm = q.replace(/\\/g, '/').replace(/^\.\//, '');
  const idxMatch = /^\[?(\d+)\]?$/.exec(norm);

  const images = project.uploadedImages ?? [];
  const videos = project.uploadedVideos ?? [];

  // 1. Exact assetRelPath or id match
  for (const img of images) {
    if (img.assetRelPath === norm || img.id === norm) return { kind: 'image', item: img };
  }
  for (const vid of videos) {
    if (vid.assetRelPath === norm || vid.posterRelPath === norm || vid.id === norm) {
      return { kind: 'video', item: vid };
    }
  }

  // 2. Exact display name or basename match
  const base = path.posix.basename(norm).toLowerCase();
  for (const img of images) {
    if (img.name.toLowerCase() === norm.toLowerCase() || path.posix.basename(img.assetRelPath).toLowerCase() === base) {
      return { kind: 'image', item: img };
    }
  }
  for (const vid of videos) {
    if (vid.name.toLowerCase() === norm.toLowerCase() || path.posix.basename(vid.assetRelPath).toLowerCase() === base) {
      return { kind: 'video', item: vid };
    }
  }

  // 3. Numeric index fallback ("[0]" -> images[0])
  if (idxMatch) {
    const idx = Number(idxMatch[1]);
    if (idx >= 0 && idx < images.length) return { kind: 'image', item: images[idx] };
  }

  return null;
}

function isVisionUnsupportedError(err: unknown): boolean {
  if (err instanceof LlmError && (err.status === 400 || err.status === 415 || err.status === 422)) {
    return /image|vision|multimodal|inline_data|image_url|media|unsupported/i.test(err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /does not support image|vision.*not supported|unsupported.*image_url|multimodal/i.test(msg);
}

/**
 * Lists non-logo uploaded images and videos that do not yet have a cached `visionSummary`.
 */
export function listUninspectedUploadedMedia(
  project: Pick<StudioProject, 'uploadedImages' | 'uploadedVideos'>,
): Array<{ kind: 'image' | 'video'; name: string; assetRelPath: string }> {
  const pending: Array<{ kind: 'image' | 'video'; name: string; assetRelPath: string }> = [];
  for (const img of project.uploadedImages ?? []) {
    if (img.isLogo) continue;
    if (!img.visionSummary) {
      pending.push({ kind: 'image', name: img.name, assetRelPath: img.assetRelPath });
    }
  }
  for (const vid of project.uploadedVideos ?? []) {
    if (!vid.visionSummary) {
      pending.push({ kind: 'video', name: vid.name, assetRelPath: vid.assetRelPath });
    }
  }
  return pending;
}

/**
 * Formats cached `visionSummary` metadata for dynamic Agent turns and Stage 2 slide generation prompts.
 * Kept separate from `formatUploadedImagesSummary` so `buildInitialUserContextParts().staticPrefix`
 * never mutates mid-session when `inspect_uploaded_media` populates `visionSummary`!
 */
export function formatCachedMediaVisionContext(
  project: Pick<StudioProject, 'uploadedImages' | 'uploadedVideos'>,
): string {
  const lines: string[] = [];
  for (const img of project.uploadedImages ?? []) {
    if (!img.visionSummary) continue;
    const vs = img.visionSummary;
    const sizeTag = (img.width || vs.width) && (img.height || vs.height) ? `（${img.width || vs.width}×${img.height || vs.height}）` : '';
    const controls = vs.visibleControls.length > 0 ? `｜真实可见控件：${vs.visibleControls.map((c) => `【${c}】`).join('、')}` : '';
    const regions =
      vs.candidateRegions && vs.candidateRegions.length > 0
        ? `｜关键区域坐标：${vs.candidateRegions
            .map((r) => `${r.label}[${r.box.map((n) => Number(n.toFixed(3))).join(',')}]`)
            .join('；')}`
        : '';
    const hint = vs.suggestedStepHint ? `｜状态说明：${vs.suggestedStepHint}` : '';
    lines.push(`- 图片 \`${img.assetRelPath}\`《${img.name}》${sizeTag} → 界面：「${vs.screenTitle}」${controls}${hint}${regions}`);
  }
  for (const vid of project.uploadedVideos ?? []) {
    if (!vid.visionSummary) continue;
    const vs = vid.visionSummary;
    const controls = vs.visibleControls.length > 0 ? `｜真实可见控件：${vs.visibleControls.map((c) => `【${c}】`).join('、')}` : '';
    const hint = vs.suggestedStepHint ? `｜操作流转：${vs.suggestedStepHint}` : '';
    lines.push(`- 视频 \`${vid.assetRelPath}\`《${vid.name}》 → 画面：「${vs.screenTitle}」${controls}${hint}`);
  }
  if (lines.length === 0) return '';
  return [
    '## 已解析上传素材真实界面与控件摘要（防幻觉铁律：步骤与文案中引用的按钮/菜单名必须与下列真实可见控件严格一致，严禁编造不存在的按钮）',
    ...lines,
  ].join('\n');
}

/**
 * Inspects 1..6 uploaded images or videos in parallel-friendly batches:
 * - Hits persistent `visionSummary` cache in 0ms when `contentHash` matches;
 * - Extracts structured UI semantics & normalized boxes when a builtin vision model is active;
 * - Delivers sampled JPEG frames directly via MCP `image`/`extraImages` when running on CLI-only engines;
 * - Degrades deterministically with `visionUnavailable: true` on text-only models without crashing the turn.
 */
export async function inspectUploadedMediaBatch(
  opts: InspectUploadedMediaOptions,
): Promise<InspectUploadedMediaBatchResult> {
  const { project } = opts;
  const deckRoot = opts.deckRootDir ?? studioDeckDir(project.id);
  const rawQueries = (opts.assets ?? []).map((a) => String(a || '').trim()).filter(Boolean);
  const requestedQueries =
    rawQueries.length > 0
      ? [...new Set(rawQueries)].slice(0, MAX_INSPECT_MEDIA_BATCH)
      : listUninspectedUploadedMedia(project)
          .slice(0, MAX_INSPECT_MEDIA_BATCH)
          .map((m) => m.assetRelPath);

  if (requestedQueries.length === 0) {
    const totalMedia = (project.uploadedImages?.length ?? 0) + (project.uploadedVideos?.length ?? 0);
    return {
      ok: true,
      mutatedProject: false,
      items: [],
      inlineImages: [],
      guidance:
        totalMedia === 0
          ? tr('当前项目尚未上传任何图片或视频素材。')
          : tr('全部上传图片与视频均已解析完毕，可直接参考上下文中的视觉摘要规划大纲。'),
    };
  }

  const matchedList: MatchedProjectMedia[] = [];
  const seenPaths = new Set<string>();
  const unmatchedAssets: string[] = [];
  for (const q of requestedQueries) {
    const hit = matchUploadedAsset(project, q);
    if (!hit) {
      unmatchedAssets.push(q);
      continue;
    }
    if (seenPaths.has(hit.item.assetRelPath)) continue;
    seenPaths.add(hit.item.assetRelPath);
    matchedList.push(hit);
  }

  if (matchedList.length === 0) {
    return {
      ok: false,
      mutatedProject: false,
      items: [],
      unmatchedAssets,
      inlineImages: [],
      error: tr('未找到匹配的上传素材（{0}），请传入工作区已列出的 assets/... 相对路径。', unmatchedAssets.join(tr('、'))),
    };
  }

  const engine = opts.engine ?? studioAgentSettings().engine;
  // CLI turns deliver frames directly to their own driver, even if a built-in key is configured.
  const isCliEngine = engine !== 'builtin';
  const visionFlag = !isCliEngine && (opts.visionEnabled ?? Boolean(llmSettings().vision));
  const hasApiKey = visionFlag && (opts.hasBuiltinApiKey ?? Boolean(llmApiKey().trim()));
  const analyzer: VisionAnalyzerFn | null = isCliEngine
    ? null
    : opts.visionAnalyzer ?? (hasApiKey ? defaultBuiltinVisionAnalyzer : null);
  const ffmpegBin = opts.ffmpegBin !== undefined ? opts.ffmpegBin : resolveFfmpegBinary();

  let mutatedProject = false;
  let visionUnavailable = false;
  let visionUnavailableReason = '';
  const items: InspectedMediaItemResult[] = [];
  const inlineImages: Array<{ mimeType: string; data: string }> = [];
  const MAX_TOTAL_INLINE_IMAGES = 6;
  let totalUsage: AgentTokenUsage | undefined;

  for (const entry of matchedList) {
    opts.signal?.throwIfAborted();
    const assetPath = await resolveSafeDeckAssetPath(deckRoot, entry.item.assetRelPath);
    if (!assetPath) {
      items.push({
        assetRelPath: entry.item.assetRelPath,
        name: entry.item.name,
        kind: entry.kind,
        cached: false,
        frameCount: 0,
        frameSource: 'none',
        delivery: 'metadata-only',
        note: tr('素材文件不存在或路径越界，已跳过'),
      });
      continue;
    }

    if (entry.kind === 'image') {
      const img = entry.item;
      const buf = await readFile(assetPath);
      const contentHash = (img.sha256 || createHash('sha256').update(buf).digest('hex')).slice(0, 16);
      const sampled = sampleImageBufferForVision(buf, img.assetRelPath);
      if (sampled.origWidth && sampled.origHeight && (img.width !== sampled.origWidth || img.height !== sampled.origHeight)) {
        img.width = sampled.origWidth;
        img.height = sampled.origHeight;
        mutatedProject = true;
      }

      if (!opts.refresh && img.visionSummary && img.visionSummary.contentHash === contentHash) {
        if (opts.includeRawImages && sampled.frame && inlineImages.length < MAX_TOTAL_INLINE_IMAGES) {
          inlineImages.push({ mimeType: sampled.frame.mimeType, data: sampled.frame.base64 });
        }
        items.push({
          assetRelPath: img.assetRelPath,
          name: img.name,
          kind: 'image',
          ...(img.isLogo ? { isLogo: true } : {}),
          cached: true,
          width: img.width ?? img.visionSummary.width,
          height: img.height ?? img.visionSummary.height,
          frameCount: 1,
          frameSource: 'image',
          delivery: 'vision-summary',
          visionSummary: img.visionSummary,
        });
        continue;
      }

      if (!sampled.frame) {
        items.push({
          assetRelPath: img.assetRelPath,
          name: img.name,
          kind: 'image',
          cached: false,
          width: img.width,
          height: img.height,
          frameCount: 0,
          frameSource: 'none',
          delivery: 'metadata-only',
          note: tr('图片体积超出内联读取上限，请参考文件名或用户文字说明'),
        });
        continue;
      }

      if (analyzer && !visionUnavailable) {
        try {
          const analyzed = await analyzer({
            assetRelPath: img.assetRelPath,
            name: img.name,
            kind: 'image',
            frames: [sampled.frame],
            focus: opts.focus,
            signal: opts.signal,
          });
          if (analyzed.usage) {
            totalUsage = totalUsage
              ? {
                  inputTokens: totalUsage.inputTokens + analyzed.usage.inputTokens,
                  outputTokens: totalUsage.outputTokens + analyzed.usage.outputTokens,
                  totalTokens: totalUsage.totalTokens + analyzed.usage.totalTokens,
                }
              : { ...analyzed.usage };
          }
          const summary: StudioMediaVisionSummary = {
            contentHash,
            analyzedAt: new Date().toISOString(),
            width: img.width,
            height: img.height,
            screenTitle: analyzed.screenTitle,
            visibleControls: analyzed.visibleControls,
            suggestedStepHint: analyzed.suggestedStepHint,
            ...(analyzed.candidateRegions && analyzed.candidateRegions.length > 0
              ? { candidateRegions: analyzed.candidateRegions }
              : {}),
            frameCount: 1,
          };
          img.visionSummary = summary;
          mutatedProject = true;
          if (inlineImages.length < MAX_TOTAL_INLINE_IMAGES) {
            inlineImages.push({ mimeType: sampled.frame.mimeType, data: sampled.frame.base64 });
          }
          items.push({
            assetRelPath: img.assetRelPath,
            name: img.name,
            kind: 'image',
            ...(img.isLogo ? { isLogo: true } : {}),
            cached: false,
            width: img.width,
            height: img.height,
            frameCount: 1,
            frameSource: 'image',
            delivery: 'vision-summary',
            visionSummary: summary,
          });
          continue;
        } catch (err) {
          if (opts.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
          if (isVisionUnsupportedError(err)) {
            visionUnavailable = true;
            visionUnavailableReason = tr('当前配置的模型服务拒绝了图像输入（不支持多模态读图）');
          } else {
            visionUnavailable = true;
            visionUnavailableReason = tr('视觉模型解析失败：{0}', (err instanceof Error ? err.message : String(err)).slice(0, 100));
          }
        }
      }

      if (isCliEngine) {
        const included = inlineImages.length < MAX_TOTAL_INLINE_IMAGES;
        if (included) {
          inlineImages.push({ mimeType: sampled.frame.mimeType, data: sampled.frame.base64 });
        }
        items.push({
          assetRelPath: img.assetRelPath,
          name: img.name,
          kind: 'image',
          ...(img.isLogo ? { isLogo: true } : {}),
          cached: false,
          width: img.width,
          height: img.height,
          frameCount: 1,
          frameSource: 'image',
          delivery: included ? 'inline-image' : 'metadata-only',
          note: included ? '请对照原图识别真实按钮与步骤。操作手册页在大纲 screenshot 中记录可见控件原文和归一化坐标，位置不清时省略。'
            : tr('本次图片数量已达上限，请单独查看该图。'),
        });
      } else {
        visionUnavailable = true;
        if (!visionUnavailableReason) {
          visionUnavailableReason = !visionFlag
            ? '当前模型在「设置 → 模型服务」中未开启视觉（Vision）支持'
            : tr('当前未配置可用的多模态视觉模型密钥');
        }
        items.push({
          assetRelPath: img.assetRelPath,
          name: img.name,
          kind: 'image',
          ...(img.isLogo ? { isLogo: true } : {}),
          cached: false,
          width: img.width,
          height: img.height,
          frameCount: 0,
          frameSource: 'none',
          delivery: 'metadata-only',
          note: visionUnavailableReason,
        });
      }
      continue;
    }

    // Video branch
    const vid = entry.item;
    const contentHash = (vid.sha256 || `${vid.id}-${vid.sizeBytes ?? 0}-${vid.durationSec ?? 0}`).slice(0, 16);
    if (!opts.refresh && vid.visionSummary && vid.visionSummary.contentHash === contentHash) {
      items.push({
        assetRelPath: vid.assetRelPath,
        name: vid.name,
        kind: 'video',
        cached: true,
        width: vid.width ?? vid.visionSummary.width,
        height: vid.height ?? vid.visionSummary.height,
        durationSec: vid.durationSec,
        frameCount: vid.visionSummary.frameCount ?? 1,
        frameSource: 'ffmpeg-keyframes',
        delivery: 'vision-summary',
        visionSummary: vid.visionSummary,
      });
      continue;
    }

    const timestamps = planVideoKeyframeTimestamps(vid.durationSec);
    let frames: SampledVisionFrame[] = [];
    let frameSource: InspectedMediaItemResult['frameSource'] = 'none';

    if (opts.videoKeyframeExtractor) {
      frames = await opts.videoKeyframeExtractor({
        videoPath: assetPath,
        timestampsSec: timestamps,
        maxWidthPx: 1280,
        signal: opts.signal,
      });
      if (frames.length > 0) frameSource = 'ffmpeg-keyframes';
    } else if (ffmpegBin) {
      frames = await extractVideoKeyframesWithFfmpeg(ffmpegBin, assetPath, timestamps, 1280, opts.signal);
      if (frames.length > 0) frameSource = 'ffmpeg-keyframes';
    }

    if (frames.length === 0 && vid.posterRelPath) {
      const posterPath = await resolveSafeDeckAssetPath(deckRoot, vid.posterRelPath);
      if (posterPath) {
        const posterBuf = await readFile(posterPath);
        const sampledPoster = sampleImageBufferForVision(posterBuf, vid.posterRelPath, 1280);
        if (sampledPoster.frame) {
          frames = [{ ...sampledPoster.frame, timestampSec: 0, label: tr('视频首帧 (poster)') }];
          frameSource = 'poster-fallback';
        }
      }
    }

    if (frames[0]?.width && frames[0]?.height && (!vid.width || !vid.height)) {
      vid.width = frames[0].width;
      vid.height = frames[0].height;
      mutatedProject = true;
    }

    if (frames.length === 0) {
      items.push({
        assetRelPath: vid.assetRelPath,
        name: vid.name,
        kind: 'video',
        cached: false,
        durationSec: vid.durationSec,
        frameCount: 0,
        frameSource: 'none',
        delivery: 'metadata-only',
        note: tr('本机未检测到 ffmpeg 且该视频尚无首帧缩略图，无法抽取视频画面，请依据文件名与文字资料或调用 ask_user 询问视频演示流程'),
      });
      continue;
    }

    if (analyzer && !visionUnavailable) {
      try {
        const analyzed = await analyzer({
          assetRelPath: vid.assetRelPath,
          name: vid.name,
          kind: 'video',
          frames,
          focus: opts.focus,
          signal: opts.signal,
        });
        if (analyzed.usage) {
          totalUsage = totalUsage
            ? {
                inputTokens: totalUsage.inputTokens + analyzed.usage.inputTokens,
                outputTokens: totalUsage.outputTokens + analyzed.usage.outputTokens,
                totalTokens: totalUsage.totalTokens + analyzed.usage.totalTokens,
              }
            : { ...analyzed.usage };
        }
        const summary: StudioMediaVisionSummary = {
          contentHash,
          analyzedAt: new Date().toISOString(),
          width: vid.width,
          height: vid.height,
          screenTitle: analyzed.screenTitle,
          visibleControls: analyzed.visibleControls,
          suggestedStepHint: analyzed.suggestedStepHint,
          ...(analyzed.candidateRegions && analyzed.candidateRegions.length > 0
            ? { candidateRegions: analyzed.candidateRegions }
            : {}),
          frameCount: frames.length,
        };
        vid.visionSummary = summary;
        mutatedProject = true;
        for (const f of frames.slice(0, 2)) {
          if (inlineImages.length < MAX_TOTAL_INLINE_IMAGES) {
            inlineImages.push({ mimeType: f.mimeType, data: f.base64 });
          }
        }
        items.push({
          assetRelPath: vid.assetRelPath,
          name: vid.name,
          kind: 'video',
          cached: false,
          width: vid.width,
          height: vid.height,
          durationSec: vid.durationSec,
          frameCount: frames.length,
          frameSource,
          delivery: 'vision-summary',
          visionSummary: summary,
        });
        continue;
      } catch (err) {
        if (opts.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
        if (isVisionUnsupportedError(err)) {
          visionUnavailable = true;
          visionUnavailableReason = tr('当前配置的模型服务不支持多模态图像输入');
        } else {
          visionUnavailable = true;
          visionUnavailableReason = tr('视频关键帧视觉解析失败：{0}', (err instanceof Error ? err.message : String(err)).slice(0, 100));
        }
      }
    }

    if (isCliEngine) {
      let pushed = 0;
      for (const f of frames) {
        if (inlineImages.length < MAX_TOTAL_INLINE_IMAGES) {
          inlineImages.push({ mimeType: f.mimeType, data: f.base64 });
          pushed += 1;
        }
      }
      items.push({
        assetRelPath: vid.assetRelPath,
        name: vid.name,
        kind: 'video',
        cached: false,
        width: vid.width,
        height: vid.height,
        durationSec: vid.durationSec,
        frameCount: pushed,
        frameSource: pushed > 0 ? frameSource : 'none',
        delivery: pushed > 0 ? 'inline-image' : 'metadata-only',
        note:
          pushed > 0
            ? tr('已抽取 {0} 张视频关键帧载入视觉上下文，请对照前后帧变化梳理真实操作步骤', pushed)
            : tr('本次图片数量已达上限，请单独查看该视频。'),
      });
    } else {
      visionUnavailable = true;
      if (!visionUnavailableReason) {
        visionUnavailableReason = !visionFlag
          ? tr('当前模型未开启视觉（Vision）支持')
          : tr('当前未配置可用的多模态视觉模型密钥');
      }
      items.push({
        assetRelPath: vid.assetRelPath,
        name: vid.name,
        kind: 'video',
        cached: false,
        durationSec: vid.durationSec,
        frameCount: frames.length,
        frameSource,
        delivery: 'metadata-only',
        note: visionUnavailableReason,
      });
    }
  }

  const guidance = visionUnavailable
    ? `【视觉不可用防幻觉保护】${visionUnavailableReason}。严禁凭空猜测图片/录屏里的界面内容或编造按钮名称！若现有文件名与挂载文档足以确认内容则按已知事实编排；若图片命名为无意义序号（如 IMG_01.png）导致无法判断操作顺序，请立即调用 ask_user 请用户简述截图顺序或切换支持视觉的模型。`
    : '请严格依据上述真实识别出的界面名称与 visibleControls（真实可见控件原文）编排页面顺序与操作步骤，严禁编造画面中不存在的按钮或菜单。';

  return {
    ok: true,
    ...(visionUnavailable ? { visionUnavailable: true, visionUnavailableReason } : {}),
    guidance,
    mutatedProject,
    items,
    ...(unmatchedAssets.length > 0 ? { unmatchedAssets } : {}),
    inlineImages,
    ...(totalUsage ? { usage: totalUsage } : {}),
  };
}
