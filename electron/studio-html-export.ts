// Self-contained single-file HTML exporter for Auro PPT Studio.
// Produces a standalone offline `.html` deck with:
// - All local images, SVG logos, posters, fonts, AND videos inlined as `data:<mime>;base64,...`
// - `.image-slots.state.json` embedded in `<script type="application/json" id="studio-image-slots-state">`
// - `deck-stage.js` and `image-slot.js` inlined directly (no external script deps, no `studio-guest.js`)
// - Zero speaker notes / slide scripts (`#speaker-notes` and `data-speaker-notes` stripped)

import { randomBytes } from 'crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import { parse as parseHtml, serialize as serializeHtml, type DefaultTreeAdapterTypes } from 'parse5';
import * as path from 'path';
import { escapeAngleBracketsInHtmlAttrs, parseSrcsetCandidates, runtimeDir } from './ppt-styles';
import { safeResolveInside } from './studio-protocol';
import {
  extractRelativeLocalMediaPaths,
  normalizeSyncedMediaRelPath,
  renderDeckHtmlFromProject,
  studioDeckDir,
} from './studio-store';
import type { StudioProject } from './types';

/** Max raw asset bytes allowed before base64-inlining (~128 MB base64, safely below V8's string ceiling). */
export const MAX_STANDALONE_INLINE_BYTES = 96 * 1024 * 1024;

export interface StudioHtmlExportResult {
  slides: number;
  inlinedAssets: number;
  inlinedVideos: number;
  bytes: number;
}

export interface BuildStandaloneDeckHtmlOptions {
  deckDir?: string;
  runtimeDir?: string;
  sidecarRaw?: string;
  maxInlineBytes?: number;
  signal?: AbortSignal;
}

export interface BuildStandaloneDeckHtmlResult {
  html: string;
  slides: number;
  inlinedAssets: number;
  inlinedVideos: number;
}

const INLINE_MIME_TYPES: Record<string, string> = {
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  // Videos
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg',
  // Fonts
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const SIDECAR_URL_KEYS = new Set(['u', 'src', 'url', 'poster', 'href']);

interface InlinedAssetEntry {
  dataUri: string;
  isVideo: boolean;
}

// Escape JSON safely for embedding inside `<script type="application/json">...</script>`.
export function serializeJsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// Escape inline JS so `</script` and HTML comment openers `<!--` cannot terminate
// or enter script-data-escaped mode in HTML5 parsers without changing JS semantics.
export function escapeInlineScriptContent(code: string): string {
  return code
    .replace(/<\/(script)/gi, '<\\/$1')
    .replace(/<!--/g, '<\\!--');
}

function getElementAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const lower = name.toLowerCase();
  const found = el.attrs?.find((a) => a.name.toLowerCase() === lower);
  return found ? found.value : undefined;
}

function isExternalGoogleFontsLink(el: DefaultTreeAdapterTypes.Element): boolean {
  if (el.tagName.toLowerCase() !== 'link') return false;
  const href = (getElementAttr(el, 'href') ?? '').trim();
  if (!href) return false;
  try {
    const normalized = href.startsWith('//') ? `https:${href}` : href;
    const u = new URL(normalized);
    const host = u.hostname.toLowerCase();
    return host === 'fonts.googleapis.com' || host === 'fonts.gstatic.com';
  } catch {
    return false;
  }
}

function prepareStandaloneDeckAst(
  container:
    | DefaultTreeAdapterTypes.Document
    | DefaultTreeAdapterTypes.DocumentFragment
    | DefaultTreeAdapterTypes.Element,
): void {
  const kept: DefaultTreeAdapterTypes.ChildNode[] = [];
  for (const child of container.childNodes) {
    if (child.nodeName === '#comment' && 'data' in child && typeof child.data === 'string') {
      if (/^\s*(?:keep-text|sample-text):/i.test(child.data)) {
        continue;
      }
      kept.push(child);
      continue;
    }
    if (!('tagName' in child)) {
      kept.push(child);
      continue;
    }
    const tag = child.tagName.toLowerCase();
    if (tag === 'script' && (getElementAttr(child, 'id') ?? '').toLowerCase() === 'speaker-notes') {
      continue;
    }
    if (isExternalGoogleFontsLink(child)) {
      continue;
    }
    if (tag === 'section' && child.attrs) {
      child.attrs = child.attrs.filter((a) => a.name.toLowerCase() !== 'data-speaker-notes');
    }
    if (tag === 'deck-stage') {
      if (!child.attrs) child.attrs = [];
      if (!child.attrs.some((a) => a.name.toLowerCase() === 'data-standalone-present')) {
        child.attrs.push({ name: 'data-standalone-present', value: '' });
      }
    }
    prepareStandaloneDeckAst(child);
    if ('content' in child && child.content) {
      prepareStandaloneDeckAst(child.content);
    }
    kept.push(child);
  }
  container.childNodes = kept;
}

export function assertValidStandaloneScripts(html: string): void {
  const doc = parseHtml(html);
  const seenAllowed = new Set<string>();

  const walk = (
    container:
      | DefaultTreeAdapterTypes.Document
      | DefaultTreeAdapterTypes.DocumentFragment
      | DefaultTreeAdapterTypes.Element,
    insideDeckStage: boolean,
    insideTemplate: boolean,
  ): void => {
    for (const child of container.childNodes) {
      if (!('tagName' in child)) continue;
      const tag = child.tagName.toLowerCase();
      const nextInsideDeckStage = insideDeckStage || tag === 'deck-stage';

      if (insideDeckStage && child.attrs) {
        for (const attr of child.attrs) {
          if (/^on/i.test(attr.name)) {
            throw new Error(`独立 HTML 安全校验失败：检测到未授权的事件处理器属性 ${attr.name}`);
          }
        }
      }

      if (tag === 'script') {
        const src = getElementAttr(child, 'src');
        const id = (getElementAttr(child, 'id') ?? '').toLowerCase();
        const type = (getElementAttr(child, 'type') ?? '').toLowerCase();
        const runtimeRole = (getElementAttr(child, 'data-studio-runtime') ?? '').toLowerCase();

        if (insideDeckStage || insideTemplate || src !== undefined) {
          throw new Error('独立 HTML 安全校验失败：检测到未授权的 <script> 节点');
        }
        let slotKey: string | null = null;
        if (id === 'studio-image-slots-state' && type === 'application/json') {
          slotKey = 'state';
        } else if (runtimeRole === 'deck-stage') {
          slotKey = 'deck-stage';
        } else if (runtimeRole === 'image-slot') {
          slotKey = 'image-slot';
        }
        if (!slotKey || seenAllowed.has(slotKey)) {
          throw new Error('独立 HTML 安全校验失败：检测到未授权的 <script> 节点');
        }
        seenAllowed.add(slotKey);
        continue;
      }

      walk(child, nextInsideDeckStage, insideTemplate);
      if ('content' in child && child.content) {
        walk(child.content, nextInsideDeckStage, true);
      }
    }
  };

  walk(doc, false, false);
}

function rewriteSidecarNode(
  node: unknown,
  assetMap: Map<string, InlinedAssetEntry>,
  usedAssets: Set<string>,
  isTopLevelValue: boolean,
): unknown {
  if (typeof node === 'string') {
    if (!isTopLevelValue) return node;
    const norm = normalizeSyncedMediaRelPath(node);
    const entry = norm ? assetMap.get(norm) : undefined;
    if (norm && entry) {
      usedAssets.add(norm);
      return entry.dataUri;
    }
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((item) => rewriteSidecarNode(item, assetMap, usedAssets, true));
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (typeof v === 'string') {
        if (SIDECAR_URL_KEYS.has(k) || v.includes('/')) {
          const norm = normalizeSyncedMediaRelPath(v);
          const entry = norm ? assetMap.get(norm) : undefined;
          if (norm && entry) {
            usedAssets.add(norm);
            out[k] = entry.dataUri;
            continue;
          }
        }
        out[k] = v;
      } else if (v && typeof v === 'object') {
        out[k] = rewriteSidecarNode(v, assetMap, usedAssets, false);
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  return node;
}

const REWRITABLE_HTML_URL_ATTRS = new Set(['src', 'poster', 'data-src', 'href', 'xlink:href']);

function rewriteCssAssetUrls(
  cssText: string,
  assetMap: Map<string, InlinedAssetEntry>,
  usedAssets: Set<string>,
  unquoteDataUri = false,
): string {
  return cssText.replace(/url\(\s*([^)]+?)\s*\)/gi, (full, inner: string) => {
    const trimmed = inner.trim();
    const norm = normalizeSyncedMediaRelPath(trimmed);
    if (!norm) return full;
    const entry = assetMap.get(norm);
    if (!entry) return full;
    usedAssets.add(norm);
    if (unquoteDataUri) {
      // Base64 data URIs contain only valid unquoted CSS URL chars, avoiding `&quot;` bloat inside HTML style="...".
      return `url(${entry.dataUri})`;
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return `url("${entry.dataUri}")`;
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return `url('${entry.dataUri}')`;
    }
    return `url(${entry.dataUri})`;
  });
}

function rewriteAstAssets(
  container:
    | DefaultTreeAdapterTypes.Document
    | DefaultTreeAdapterTypes.DocumentFragment
    | DefaultTreeAdapterTypes.Element,
  assetMap: Map<string, InlinedAssetEntry>,
  usedAssets: Set<string>,
): void {
  for (const child of container.childNodes) {
    if (!('tagName' in child)) continue;
    const tag = child.tagName.toLowerCase();

    if (child.attrs && child.attrs.length > 0) {
      for (const attr of child.attrs) {
        const nameLower = attr.name.toLowerCase();
        const fullNameLower = (attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name).toLowerCase();
        if (REWRITABLE_HTML_URL_ATTRS.has(fullNameLower) || REWRITABLE_HTML_URL_ATTRS.has(nameLower)) {
          const norm = normalizeSyncedMediaRelPath(attr.value);
          const entry = norm ? assetMap.get(norm) : undefined;
          if (norm && entry) {
            usedAssets.add(norm);
            attr.value = entry.dataUri;
          }
        } else if ((nameLower === 'srcset' || nameLower === 'imagesrcset') && attr.value) {
          const cands = parseSrcsetCandidates(attr.value);
          if (cands.length > 0) {
            let changed = false;
            const rebuilt = cands.map(({ url, descriptor }) => {
              const norm = normalizeSyncedMediaRelPath(url);
              const entry = norm ? assetMap.get(norm) : undefined;
              if (norm && entry) {
                usedAssets.add(norm);
                changed = true;
                return descriptor ? `${entry.dataUri} ${descriptor}` : entry.dataUri;
              }
              return descriptor ? `${url} ${descriptor}` : url;
            });
            if (changed) {
              attr.value = rebuilt.join(', ');
            }
          }
        } else if (nameLower === 'style' && attr.value) {
          attr.value = rewriteCssAssetUrls(attr.value, assetMap, usedAssets, true);
        }
      }
    }

    if (tag === 'style') {
      for (const textNode of child.childNodes) {
        if ('value' in textNode && typeof textNode.value === 'string' && textNode.value) {
          textNode.value = rewriteCssAssetUrls(textNode.value, assetMap, usedAssets);
        }
      }
      continue;
    }

    rewriteAstAssets(child, assetMap, usedAssets);
    if ('content' in child && child.content) {
      rewriteAstAssets(child.content, assetMap, usedAssets);
    }
  }
}

export function rewriteHtmlAssets(
  html: string,
  assetMap: Map<string, InlinedAssetEntry>,
  usedAssets: Set<string>,
): string {
  if (assetMap.size === 0) return html;
  const doc = parseHtml(html);
  rewriteAstAssets(doc, assetMap, usedAssets);
  return serializeHtml(doc);
}

function scriptSrcPattern(fileName: string): RegExp {
  const escaped = fileName.replace(/\./g, '\\.');
  return new RegExp(
    `<script\\b[^>]*\\bsrc\\s*=\\s*(?:"(?:\\.\\/)?${escaped}(?:[?#][^"]*)?"|'(?:\\.\\/)?${escaped}(?:[?#][^']*)?'|(?:\\.\\/)?${escaped}(?:[?#][^\\s>]*)?)[^>]*>(?:[\\s\\S]*?<\\/script>)?`,
    'gi',
  );
}

function insertBeforeBodyClose(html: string, snippet: string): string {
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, () => `${snippet}\n</body>`);
  }
  return `${html}\n${snippet}\n`;
}

export async function buildStandaloneDeckHtml(
  project: StudioProject,
  opts?: BuildStandaloneDeckHtmlOptions,
): Promise<BuildStandaloneDeckHtmlResult> {
  if (!project.slides || project.slides.length === 0) {
    throw new Error('当前项目尚未生成幻灯片');
  }

  // a) Assemble fresh HTML directly from project (never embeds speaker notes or slide cards)
  const { fullHtml } = renderDeckHtmlFromProject(project);
  if (!fullHtml) {
    throw new Error('当前项目尚未生成幻灯片');
  }

  const doc = parseHtml(fullHtml);
  prepareStandaloneDeckAst(doc);
  let html = escapeAngleBracketsInHtmlAttrs(serializeHtml(doc));

  // b) Read .image-slots.state.json sidecar (default {})
  const deckRoot = opts?.deckDir ?? studioDeckDir(project.id);
  const sidecarRaw =
    opts?.sidecarRaw !== undefined
      ? opts.sidecarRaw
      : await readFile(path.join(deckRoot, '.image-slots.state.json'), 'utf8').catch(() => '');

  let sidecarObj: Record<string, unknown> = {};
  if (sidecarRaw.trim()) {
    try {
      const parsed = JSON.parse(sidecarRaw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        sidecarObj = parsed as Record<string, unknown>;
      }
    } catch {
      sidecarObj = {};
    }
  }

  // c) Discover all relative local asset paths from HTML, sidecar, and outline logoAsset
  const candidates = extractRelativeLocalMediaPaths(html, sidecarRaw, [project.outline?.logoAsset]);

  // d) Pre-flight total asset byte budget before loading/base64-encoding so oversized videos
  // never exceed V8's string limit or OOM the main process.
  const maxInlineBytes = opts?.maxInlineBytes ?? MAX_STANDALONE_INLINE_BYTES;
  const resolvedAssets: Array<{ rel: string; resolved: string; mime: string; size: number }> = [];
  let totalRawBytes = 0;

  for (const rel of candidates) {
    if (opts?.signal?.aborted) throw new Error('操作已取消');
    const ext = path.extname(rel).toLowerCase();
    const mime = INLINE_MIME_TYPES[ext];
    if (!mime) continue;
    const segs = rel.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    const resolved = safeResolveInside(deckRoot, segs.map(encodeURIComponent));
    if (!resolved) continue;
    const st = await stat(resolved).catch(() => null);
    if (!st || !st.isFile()) continue;
    totalRawBytes += st.size;
    if (totalRawBytes > maxInlineBytes) {
      const totalMb = (totalRawBytes / 1048576).toFixed(1);
      const limitMb = Math.max(1, Math.round(maxInlineBytes / 1048576));
      throw new Error(
        `独立 HTML 导出体积超限（内嵌媒体共 ${totalMb} MB，单文件上限 ${limitMb} MB）。包含大体积视频的演示方案建议改用 PDF / PPTX 导出，或压缩视频后重试。`,
      );
    }
    resolvedAssets.push({ rel, resolved, mime, size: st.size });
  }

  const assetMap = new Map<string, InlinedAssetEntry>();
  for (const item of resolvedAssets) {
    if (opts?.signal?.aborted) throw new Error('操作已取消');
    const buf = await readFile(item.resolved);
    assetMap.set(item.rel, {
      dataUri: `data:${item.mime};base64,${buf.toString('base64')}`,
      isVideo: item.mime.startsWith('video/'),
    });
  }

  // e) Rewrite relative asset references in HTML and sidecar object
  const usedAssets = new Set<string>();
  if (assetMap.size > 0) {
    rewriteAstAssets(doc, assetMap, usedAssets);
    html = escapeAngleBracketsInHtmlAttrs(serializeHtml(doc));
  }

  const rewrittenSidecar: Record<string, unknown> = {};
  for (const [slotId, val] of Object.entries(sidecarObj)) {
    rewrittenSidecar[slotId] = rewriteSidecarNode(val, assetMap, usedAssets, true);
  }

  // f) Build inline #studio-image-slots-state JSON script (always present so file:// never fetches)
  const stateTag = `<script type="application/json" id="studio-image-slots-state">${serializeJsonForHtmlScript(rewrittenSidecar)}</script>`;

  // g) Load & escape deck-stage.js and image-slot.js from runtimeDir
  const rtDir = opts?.runtimeDir ?? runtimeDir();
  const [deckStageCode, imageSlotCode] = await Promise.all([
    readFile(path.join(rtDir, 'deck-stage.js'), 'utf8'),
    readFile(path.join(rtDir, 'image-slot.js'), 'utf8'),
  ]);
  const inlineDeckStageTag = `<script data-studio-runtime="deck-stage">\n${escapeInlineScriptContent(deckStageCode)}\n</script>`;
  const inlineImageSlotTag = `<script data-studio-runtime="image-slot">\n${escapeInlineScriptContent(imageSlotCode)}\n</script>`;

  // h) Remove studio-guest.js completely (no editor bridge in standalone export)
  html = html.replace(scriptSrcPattern('studio-guest.js'), '');

  // Replace deck-stage.js & image-slot.js script tags using function replacers
  // (avoids `$&` / `$1` interpretation inside JS source)
  const deckStageRe = scriptSrcPattern('deck-stage.js');
  if (deckStageRe.test(html)) {
    deckStageRe.lastIndex = 0;
    let firstDeckStage = true;
    html = html.replace(deckStageRe, () => {
      if (firstDeckStage) {
        firstDeckStage = false;
        return `${stateTag}\n${inlineDeckStageTag}`;
      }
      return '';
    });
  } else {
    html = insertBeforeBodyClose(html, `${stateTag}\n${inlineDeckStageTag}`);
  }

  const imageSlotRe = scriptSrcPattern('image-slot.js');
  if (imageSlotRe.test(html)) {
    imageSlotRe.lastIndex = 0;
    let firstImageSlot = true;
    html = html.replace(imageSlotRe, () => {
      if (firstImageSlot) {
        firstImageSlot = false;
        return inlineImageSlotTag;
      }
      return '';
    });
  } else {
    html = insertBeforeBodyClose(html, inlineImageSlotTag);
  }

  // i) Secondary AST validation gate: reject any unauthorized <script> or event handler before export.
  assertValidStandaloneScripts(html);

  let inlinedVideos = 0;
  for (const rel of usedAssets) {
    if (assetMap.get(rel)?.isVideo) inlinedVideos += 1;
  }

  return {
    html,
    slides: project.slides.length,
    inlinedAssets: usedAssets.size,
    inlinedVideos,
  };
}

export async function exportStudioDeckHtml(
  project: StudioProject,
  outHtmlPath: string,
  opts?: { signal?: AbortSignal; maxInlineBytes?: number },
): Promise<StudioHtmlExportResult> {
  if (opts?.signal?.aborted) throw new Error('操作已取消');
  const { html, slides, inlinedAssets, inlinedVideos } = await buildStandaloneDeckHtml(project, {
    signal: opts?.signal,
    maxInlineBytes: opts?.maxInlineBytes,
  });
  if (opts?.signal?.aborted) throw new Error('操作已取消');

  await mkdir(path.dirname(outHtmlPath), { recursive: true });
  const tmp = `${outHtmlPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, html, 'utf8');
    if (opts?.signal?.aborted) throw new Error('操作已取消');
    await rename(tmp, outHtmlPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }

  return {
    slides,
    inlinedAssets,
    inlinedVideos,
    bytes: Buffer.byteLength(html, 'utf8'),
  };
}
