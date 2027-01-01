// Self-contained single-file HTML exporter for Auro PPT Studio.
// Produces a standalone offline `.html` deck with:
// - All local images, SVG logos, posters, fonts, AND videos inlined as `data:<mime>;base64,...`
// - `.image-slots.state.json` embedded in `<script type="application/json" id="studio-image-slots-state">`
// - `deck-stage.js` and `image-slot.js` inlined directly (no external script deps, no `studio-guest.js`)
// - Zero speaker notes / slide scripts (`#speaker-notes` and `data-speaker-notes` stripped)

import { uiLocale, tr } from './i18n';
import { randomBytes } from 'crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import {
  parse as parseHtml,
  parseFragment,
  serialize as serializeHtml,
  type DefaultTreeAdapterTypes,
} from 'parse5';
import * as path from 'path';
import {
  decodeCssEscapes,
  extractCssUrlTargets,
  isDangerousInlineCssStyle,
  isSafeCssUrlTarget,
  MAX_CSS_SANITIZE_PASSES,
  normalizeCssOutsideStrings,
  sanitizeStyleSheetCss,
  stripCssStringLiterals,
  SVG_CSS_SANITIZE_OPTIONS,
} from './css-sanitize';
import {
  DANGEROUS_ELEMENTS,
  escapeAngleBracketsInHtmlAttrs,
  isDangerousUrlValue,
  parseSrcsetCandidates,
  runtimeDir,
  SAFE_DATA_IMAGE_RE,
  SRCSET_ATTRS,
  URL_ATTRS,
  XHTML_NS,
} from './ppt-styles';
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

const STANDALONE_URL_ATTRS = new Set([...URL_ATTRS, 'data-src', 'background']);
const IMAGE_DATA_SVG_ALLOWED_TAGS = new Set(['img', 'image', 'image-slot', 'source']);
const VIDEO_DATA_ALLOWED_TAGS = new Set(['image-slot', 'video', 'source', 'audio']);
const SAFE_DATA_VIDEO_BASE64_RE = /^data:video\/(?:mp4|webm|quicktime|ogg);base64,[A-Za-z0-9+/=]*$/i;
const SAFE_DATA_FONT_BASE64_RE = /^data:font\/(?:woff2|woff|ttf|otf);base64,[A-Za-z0-9+/=]*$/i;
const DATA_SVG_BASE64_RE = /^data:image\/svg\+xml;base64,([A-Za-z0-9+/=]*)$/i;
const STYLE_CLOSE_RE = /<\/\s*style/i;
const DANGEROUS_CSS_COMPACT_RE =
  /(?:javascript|vbscript):|expression\(|-moz-binding|-webkit-binding|behavior:|@import|<\/style|data:(?:text\/html|application\/xhtml\+xml|text\/javascript|application\/javascript|text\/xml|application\/xml)/i;

const BASIC_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeHtmlEntitiesOnce(raw: string): string {
  return String(raw ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const cp = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return BASIC_HTML_ENTITIES[code.toLowerCase()] ?? m;
  });
}

function getXmlLocalName(name: string): string {
  const lower = name.toLowerCase();
  const colonIdx = lower.lastIndexOf(':');
  return colonIdx >= 0 ? lower.slice(colonIdx + 1) : lower;
}

function hasDangerousSvgPayload(svgText: string): boolean {
  if (!svgText || /<!(?:DOCTYPE|ENTITY)/i.test(svgText)) return true;
  const frag = parseFragment(svgText);
  let dangerous = false;

  const inspect = (
    container: DefaultTreeAdapterTypes.DocumentFragment | DefaultTreeAdapterTypes.Element,
  ): void => {
    if (dangerous) return;
    for (const child of container.childNodes ?? []) {
      if (!('tagName' in child)) continue;
      const tag = child.tagName.toLowerCase();
      const localTag = getXmlLocalName(tag);
      if (DANGEROUS_ELEMENTS.has(tag) || DANGEROUS_ELEMENTS.has(localTag)) {
        dangerous = true;
        return;
      }
      if (tag === 'style' || localTag === 'style') {
        const css = child.childNodes
          .map((n) => {
            if ('value' in n && typeof n.value === 'string') return n.value;
            if ('data' in n && typeof n.data === 'string') return n.data;
            return '';
          })
          .join('');
        if (STYLE_CLOSE_RE.test(css) || isDangerousInlineCssStyle(css, SVG_CSS_SANITIZE_OPTIONS)) {
          dangerous = true;
          return;
        }
      }
      for (const attr of child.attrs ?? []) {
        const nameLower = attr.name.toLowerCase();
        const localAttr = getXmlLocalName(nameLower);
        const fullNameLower = (attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name).toLowerCase();
        if (/^on/i.test(nameLower) || /^on/i.test(localAttr) || nameLower === 'srcdoc' || localAttr === 'srcdoc') {
          dangerous = true;
          return;
        }
        if (
          STANDALONE_URL_ATTRS.has(fullNameLower) ||
          STANDALONE_URL_ATTRS.has(nameLower) ||
          STANDALONE_URL_ATTRS.has(localAttr)
        ) {
          const compact = decodeHtmlEntitiesOnce(attr.value).replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
          if (compact && !compact.startsWith('#') && !SAFE_DATA_IMAGE_RE.test(compact)) {
            dangerous = true;
            return;
          }
        }
        if (
          (nameLower === 'style' || localAttr === 'style') &&
          isDangerousInlineCssStyle(attr.value, SVG_CSS_SANITIZE_OPTIONS)
        ) {
          dangerous = true;
          return;
        }
      }
      inspect(child);
      if ('content' in child && child.content) inspect(child.content);
    }
  };

  inspect(frag);
  return dangerous;
}

function isSafeDataSvgBase64Uri(compact: string): boolean {
  const m = DATA_SVG_BASE64_RE.exec(compact);
  if (!m) return false;
  try {
    const svgText = Buffer.from(m[1], 'base64').toString('utf8');
    return !hasDangerousSvgPayload(svgText);
  } catch {
    return false;
  }
}

function isDangerousStandaloneUrl(raw: string, tagLower: string, attrLower: string): boolean {
  const decoded = decodeHtmlEntitiesOnce(raw);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, '');
  const lower = compact.toLowerCase();
  if (!lower) return false;
  if (/^(?:javascript|vbscript|file|studio):/.test(lower)) return true;
  if (lower.startsWith('//') || lower.startsWith('/') || lower.startsWith('\\')) return true;
  if (lower.startsWith('data:')) {
    if (SAFE_DATA_IMAGE_RE.test(lower)) return false;
    if (
      VIDEO_DATA_ALLOWED_TAGS.has(tagLower) &&
      (attrLower === 'src' || attrLower === 'data-src') &&
      SAFE_DATA_VIDEO_BASE64_RE.test(compact)
    ) {
      return false;
    }
    if (
      IMAGE_DATA_SVG_ALLOWED_TAGS.has(tagLower) &&
      (attrLower === 'src' ||
        attrLower === 'data-src' ||
        attrLower === 'href' ||
        attrLower === 'xlink:href' ||
        attrLower === 'srcset' ||
        attrLower === 'imagesrcset') &&
      isSafeDataSvgBase64Uri(compact)
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function isSafeStandaloneCssUrlTarget(rawTarget: string): boolean {
  if (isSafeCssUrlTarget(rawTarget)) return true;
  let unquoted = (rawTarget || '').trim();
  if (
    (unquoted.startsWith('"') && unquoted.endsWith('"') && unquoted.length >= 2) ||
    (unquoted.startsWith("'") && unquoted.endsWith("'") && unquoted.length >= 2)
  ) {
    unquoted = unquoted.slice(1, -1);
  }
  let decoded = unquoted;
  let converged = false;
  for (let pass = 0; pass < MAX_CSS_SANITIZE_PASSES; pass++) {
    const next = decodeCssEscapes(decoded, false);
    if (next === decoded) {
      converged = true;
      break;
    }
    decoded = next;
  }
  if (!converged || /[<>\\]/.test(decoded)) return false;
  const compact = decoded.trim().replace(/[\u0000-\u0020\u007f]+/g, '');
  if (SAFE_DATA_FONT_BASE64_RE.test(compact)) return true;
  if (isSafeDataSvgBase64Uri(compact)) return true;
  return false;
}

function assertValidStandaloneCss(cssText: string): void {
  if (!cssText) return;
  if (STYLE_CLOSE_RE.test(cssText)) {
    throw new Error(tr('独立 HTML 安全校验失败：检测到危险的样式闭合序列'));
  }
  let normalized = cssText;
  let converged = false;
  for (let pass = 0; pass < MAX_CSS_SANITIZE_PASSES; pass++) {
    const next = normalizeCssOutsideStrings(normalized);
    if (next === normalized) {
      converged = true;
      break;
    }
    normalized = next;
  }
  if (!converged || STYLE_CLOSE_RE.test(normalized)) {
    throw new Error(tr('独立 HTML 安全校验失败：检测到未收敛或危险的样式内容'));
  }
  const compactOutside = stripCssStringLiterals(normalized)
    .replace(/[\u0000-\u0020\u007f]+/g, '')
    .toLowerCase();
  if (DANGEROUS_CSS_COMPACT_RE.test(compactOutside)) {
    throw new Error(tr('独立 HTML 安全校验失败：检测到禁止的 CSS 活跃指令'));
  }
  for (const target of extractCssUrlTargets(normalized)) {
    if (!isSafeStandaloneCssUrlTarget(target)) {
      throw new Error(tr('独立 HTML 安全校验失败：检测到危险的 CSS URL 引用'));
    }
  }
}

function hasElementAttr(el: DefaultTreeAdapterTypes.Element, name: string): boolean {
  const lower = name.toLowerCase();
  return Boolean(el.attrs?.some((a) => a.name.toLowerCase() === lower));
}

function getElementAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const lower = name.toLowerCase();
  const found = el.attrs?.find((a) => a.name.toLowerCase() === lower);
  return found ? found.value : undefined;
}

function prepareStandaloneDeckAst(
  container:
    | DefaultTreeAdapterTypes.Document
    | DefaultTreeAdapterTypes.DocumentFragment
    | DefaultTreeAdapterTypes.Element,
  insideHead = false,
  insideDeckStage = false,
  insideTemplate = false,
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
    const localTag = getXmlLocalName(tag);
    if (tag === 'script' || localTag === 'script') {
      const idLower = (getElementAttr(child, 'id') ?? '').toLowerCase();
      if (
        tag !== 'script' ||
        child.namespaceURI !== XHTML_NS ||
        insideDeckStage ||
        insideTemplate ||
        idLower === 'speaker-notes'
      ) {
        continue;
      }
    } else if (tag === 'meta' || localTag === 'meta') {
      if (
        tag !== 'meta' ||
        child.namespaceURI !== XHTML_NS ||
        insideDeckStage ||
        insideTemplate ||
        !insideHead ||
        hasElementAttr(child, 'http-equiv')
      ) {
        continue;
      }
    } else if (tag === 'link' || localTag === 'link') {
      // Strip all <link> elements (including external Google Fonts) for offline standalone security.
      continue;
    } else if (
      DANGEROUS_ELEMENTS.has(tag) ||
      DANGEROUS_ELEMENTS.has(localTag) ||
      ((tag === 'style' || localTag === 'style') && child.namespaceURI !== XHTML_NS)
    ) {
      continue;
    }

    if (tag === 'style') {
      const rawCss = child.childNodes
        .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
        .join('');
      const safeCss = sanitizeStyleSheetCss(rawCss);
      child.childNodes = safeCss ? [createTextNode(child, safeCss)] : [];
    }

    if (child.attrs && child.attrs.length > 0) {
      const nextAttrs: typeof child.attrs = [];
      for (const attr of child.attrs) {
        const nameLower = attr.name.toLowerCase();
        const fullNameLower = (attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name).toLowerCase();
        if (tag === 'section' && nameLower === 'data-speaker-notes') {
          continue;
        }
        if (/^on/i.test(nameLower) || nameLower === 'srcdoc') {
          continue;
        }
        if (
          tag !== 'script' &&
          (STANDALONE_URL_ATTRS.has(fullNameLower) || STANDALONE_URL_ATTRS.has(nameLower))
        ) {
          if (isDangerousUrlValue(attr.value)) {
            continue;
          }
        }
        if (SRCSET_ATTRS.has(nameLower)) {
          const filtered = parseSrcsetCandidates(attr.value)
            .filter((c) => !isDangerousUrlValue(c.url))
            .map((c) => (c.descriptor ? `${c.url} ${c.descriptor}` : c.url));
          if (filtered.length === 0) continue;
          nextAttrs.push({ ...attr, value: filtered.join(', ') });
          continue;
        }
        if (nameLower === 'style' && isDangerousInlineCssStyle(attr.value)) {
          const sanitizedInline = sanitizeStyleSheetCss(attr.value).trim();
          if (!sanitizedInline || isDangerousInlineCssStyle(sanitizedInline)) {
            continue;
          }
          nextAttrs.push({ ...attr, value: sanitizedInline });
          continue;
        }
        nextAttrs.push(attr);
      }
      child.attrs = nextAttrs;
    }

    if (tag === 'deck-stage') {
      if (!child.attrs) child.attrs = [];
      child.attrs = child.attrs.filter((a) => a.name.toLowerCase() !== 'data-auro-language');
      child.attrs.push({ name: 'data-auro-language', value: uiLocale() });
      if (!child.attrs.some((a) => a.name.toLowerCase() === 'data-standalone-present')) {
        child.attrs.push({ name: 'data-standalone-present', value: '' });
      }
    }
    const nextInsideHead = insideHead || tag === 'head';
    const nextInsideDeckStage = insideDeckStage || tag === 'deck-stage';
    prepareStandaloneDeckAst(child, nextInsideHead, nextInsideDeckStage, insideTemplate);
    if ('content' in child && child.content) {
      prepareStandaloneDeckAst(child.content, false, nextInsideDeckStage, true);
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
    insideHead: boolean,
    insideDeckStage: boolean,
    insideTemplate: boolean,
  ): void => {
    for (const child of container.childNodes) {
      if (!('tagName' in child)) continue;
      const tag = child.tagName.toLowerCase();
      const nextInsideHead = insideHead || tag === 'head';
      const nextInsideDeckStage = insideDeckStage || tag === 'deck-stage';

      if (child.attrs) {
        for (const attr of child.attrs) {
          const nameLower = attr.name.toLowerCase();
          const fullNameLower = (attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name).toLowerCase();
          if (/^on/i.test(nameLower)) {
            throw new Error(tr('独立 HTML 安全校验失败：检测到未授权的事件处理器属性 {0}', attr.name));
          }
          if (nameLower === 'srcdoc') {
            throw new Error(tr('独立 HTML 安全校验失败：检测到禁止的 srcdoc 属性'));
          }
          if (
            tag !== 'script' &&
            (STANDALONE_URL_ATTRS.has(fullNameLower) || STANDALONE_URL_ATTRS.has(nameLower))
          ) {
            if (isDangerousStandaloneUrl(attr.value, tag, fullNameLower)) {
              throw new Error(tr('独立 HTML 安全校验失败：检测到危险 URL 属性 {0}', attr.name));
            }
          }
          if (SRCSET_ATTRS.has(nameLower)) {
            for (const cand of parseSrcsetCandidates(attr.value)) {
              if (isDangerousStandaloneUrl(cand.url, tag, nameLower)) {
                throw new Error(tr('独立 HTML 安全校验失败：检测到危险 URL 属性 {0}', attr.name));
              }
            }
          }
          if (nameLower === 'style' && attr.value) {
            assertValidStandaloneCss(attr.value);
          }
        }
      }

      if (tag === 'script' || getXmlLocalName(tag) === 'script') {
        const src = getElementAttr(child, 'src');
        const id = (getElementAttr(child, 'id') ?? '').toLowerCase();
        const type = (getElementAttr(child, 'type') ?? '').toLowerCase();
        const runtimeRole = (getElementAttr(child, 'data-studio-runtime') ?? '').toLowerCase();

        if (
          tag !== 'script' ||
          child.namespaceURI !== XHTML_NS ||
          insideDeckStage ||
          insideTemplate ||
          src !== undefined
        ) {
          throw new Error(tr('独立 HTML 安全校验失败：检测到未授权的 <script> 节点'));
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
          throw new Error(tr('独立 HTML 安全校验失败：检测到未授权的 <script> 节点'));
        }
        seenAllowed.add(slotKey);
        continue;
      }

      if (tag === 'meta' || getXmlLocalName(tag) === 'meta') {
        if (
          tag !== 'meta' ||
          child.namespaceURI !== XHTML_NS ||
          !insideHead ||
          insideDeckStage ||
          insideTemplate ||
          hasElementAttr(child, 'http-equiv')
        ) {
          throw new Error(tr('独立 HTML 安全校验失败：检测到禁止的 <meta> 元素或 http-equiv 指令'));
        }
        continue;
      }

      if (tag === 'style' || getXmlLocalName(tag) === 'style') {
        if (tag !== 'style' || child.namespaceURI !== XHTML_NS) {
          throw new Error(tr('独立 HTML 安全校验失败：检测到非法的外部命名空间 <style> 元素'));
        }
        const cssText = child.childNodes
          .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
          .join('');
        assertValidStandaloneCss(cssText);
        continue;
      }

      if (DANGEROUS_ELEMENTS.has(tag) || DANGEROUS_ELEMENTS.has(getXmlLocalName(tag))) {
        throw new Error(tr('独立 HTML 安全校验失败：检测到禁止的危险元素 <{0}>', tag));
      }

      walk(child, nextInsideHead, nextInsideDeckStage, insideTemplate);
      if ('content' in child && child.content) {
        walk(child.content, false, nextInsideDeckStage, true);
      }
    }
  };

  walk(doc, false, false, false);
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

type RuntimeScriptRole = 'deck-stage' | 'image-slot' | 'studio-guest';

function matchRuntimeScriptSrc(el: DefaultTreeAdapterTypes.Element): RuntimeScriptRole | null {
  if (el.tagName.toLowerCase() !== 'script') return null;
  const rawSrc = (getElementAttr(el, 'src') ?? '').trim();
  if (!rawSrc) return null;
  const clean = rawSrc.split(/[?#]/)[0].replace(/^\.\//, '').toLowerCase();
  if (clean === 'deck-stage.js') return 'deck-stage';
  if (clean === 'image-slot.js') return 'image-slot';
  if (clean === 'studio-guest.js') return 'studio-guest';
  return null;
}

function createTextNode(
  parentNode: DefaultTreeAdapterTypes.ParentNode,
  value: string,
): DefaultTreeAdapterTypes.TextNode {
  return {
    nodeName: '#text',
    value,
    parentNode,
  } as DefaultTreeAdapterTypes.TextNode;
}

function createInlineScriptNode(
  parentNode: DefaultTreeAdapterTypes.ParentNode,
  attrs: Array<{ name: string; value: string }>,
  textContent: string,
): DefaultTreeAdapterTypes.Element {
  const el: DefaultTreeAdapterTypes.Element = {
    nodeName: 'script',
    tagName: 'script',
    attrs,
    namespaceURI: XHTML_NS as DefaultTreeAdapterTypes.Element['namespaceURI'],
    childNodes: [],
    parentNode,
  };
  el.childNodes.push(createTextNode(el, textContent));
  return el;
}

function findBodyElement(
  container:
    | DefaultTreeAdapterTypes.Document
    | DefaultTreeAdapterTypes.DocumentFragment
    | DefaultTreeAdapterTypes.Element,
): DefaultTreeAdapterTypes.Element | null {
  for (const child of container.childNodes) {
    if (!('tagName' in child)) continue;
    if (child.tagName.toLowerCase() === 'body') return child;
    const nested = findBodyElement(child);
    if (nested) return nested;
  }
  return null;
}

function inlineRuntimeScriptsInAst(
  doc: DefaultTreeAdapterTypes.Document,
  stateJson: string,
  deckStageCode: string,
  imageSlotCode: string,
): void {
  const escapedDeckStage = `\n${escapeInlineScriptContent(deckStageCode)}\n`;
  const escapedImageSlot = `\n${escapeInlineScriptContent(imageSlotCode)}\n`;
  let inlinedDeckStage = false;
  let inlinedImageSlot = false;

  const walk = (
    container:
      | DefaultTreeAdapterTypes.Document
      | DefaultTreeAdapterTypes.DocumentFragment
      | DefaultTreeAdapterTypes.Element,
    insideDeckStage: boolean,
    insideTemplate: boolean,
  ): void => {
    const nextChildren: DefaultTreeAdapterTypes.ChildNode[] = [];
    for (const child of container.childNodes) {
      if ('tagName' in child) {
        const tag = child.tagName.toLowerCase();
        if (
          tag === 'script' &&
          child.namespaceURI === XHTML_NS &&
          !insideDeckStage &&
          !insideTemplate
        ) {
          const role = matchRuntimeScriptSrc(child);
          if (role === 'studio-guest') {
            continue;
          }
          if (role === 'deck-stage') {
            if (!inlinedDeckStage) {
              inlinedDeckStage = true;
              nextChildren.push(
                createInlineScriptNode(
                  container,
                  [
                    { name: 'type', value: 'application/json' },
                    { name: 'id', value: 'studio-image-slots-state' },
                  ],
                  stateJson,
                ),
                createTextNode(container, '\n'),
                createInlineScriptNode(
                  container,
                  [{ name: 'data-studio-runtime', value: 'deck-stage' }],
                  escapedDeckStage,
                ),
              );
            }
            continue;
          }
          if (role === 'image-slot') {
            if (!inlinedImageSlot) {
              inlinedImageSlot = true;
              nextChildren.push(
                createInlineScriptNode(
                  container,
                  [{ name: 'data-studio-runtime', value: 'image-slot' }],
                  escapedImageSlot,
                ),
              );
            }
            continue;
          }
        }
        const nextInsideDeckStage = insideDeckStage || tag === 'deck-stage';
        walk(child, nextInsideDeckStage, insideTemplate);
        if ('content' in child && child.content) {
          walk(child.content, nextInsideDeckStage, true);
        }
      }
      nextChildren.push(child);
    }
    container.childNodes = nextChildren;
  };

  walk(doc, false, false);

  if (!inlinedDeckStage || !inlinedImageSlot) {
    const target = findBodyElement(doc) ?? doc;
    if (!inlinedDeckStage) {
      target.childNodes.push(
        createTextNode(target, '\n'),
        createInlineScriptNode(
          target,
          [
            { name: 'type', value: 'application/json' },
            { name: 'id', value: 'studio-image-slots-state' },
          ],
          stateJson,
        ),
        createTextNode(target, '\n'),
        createInlineScriptNode(
          target,
          [{ name: 'data-studio-runtime', value: 'deck-stage' }],
          escapedDeckStage,
        ),
        createTextNode(target, '\n'),
      );
    }
    if (!inlinedImageSlot) {
      target.childNodes.push(
        createTextNode(target, '\n'),
        createInlineScriptNode(
          target,
          [{ name: 'data-studio-runtime', value: 'image-slot' }],
          escapedImageSlot,
        ),
        createTextNode(target, '\n'),
      );
    }
  }
}

export async function buildStandaloneDeckHtml(
  project: StudioProject,
  opts?: BuildStandaloneDeckHtmlOptions,
): Promise<BuildStandaloneDeckHtmlResult> {
  if (!project.slides || project.slides.length === 0) {
    throw new Error(tr('当前项目尚未生成幻灯片'));
  }

  // a) Assemble fresh HTML directly from project (never embeds speaker notes or slide cards)
  const { fullHtml } = renderDeckHtmlFromProject(project);
  if (!fullHtml) {
    throw new Error(tr('当前项目尚未生成幻灯片'));
  }

  const doc = parseHtml(fullHtml);
  prepareStandaloneDeckAst(doc);
  const preRewriteHtml = escapeAngleBracketsInHtmlAttrs(serializeHtml(doc));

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

  // c) Discover all relative local asset paths from HTML, sidecar, and outline logo assets
  const candidates = extractRelativeLocalMediaPaths(preRewriteHtml, sidecarRaw, [
    project.outline?.logoAsset,
    project.outline?.logoAssetDark,
  ]);

  // d) Pre-flight total asset byte budget before loading/base64-encoding so oversized videos
  // never exceed V8's string limit or OOM the main process.
  const maxInlineBytes = opts?.maxInlineBytes ?? MAX_STANDALONE_INLINE_BYTES;
  const resolvedAssets: Array<{ rel: string; resolved: string; mime: string; size: number }> = [];
  let totalRawBytes = 0;

  for (const rel of candidates) {
    if (opts?.signal?.aborted) throw new Error(tr('操作已取消'));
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
        tr('独立 HTML 导出体积超限（内嵌媒体共 {0} MB，单文件上限 {1} MB）。包含大体积视频的演示方案建议改用 PDF / PPTX 导出，或压缩视频后重试。', totalMb, limitMb),
      );
    }
    resolvedAssets.push({ rel, resolved, mime, size: st.size });
  }

  const assetMap = new Map<string, InlinedAssetEntry>();
  for (const item of resolvedAssets) {
    if (opts?.signal?.aborted) throw new Error(tr('操作已取消'));
    const buf = await readFile(item.resolved);
    assetMap.set(item.rel, {
      dataUri: `data:${item.mime};base64,${buf.toString('base64')}`,
      isVideo: item.mime.startsWith('video/'),
    });
  }

  // e) Rewrite relative asset references in HTML AST and sidecar object
  const usedAssets = new Set<string>();
  if (assetMap.size > 0) {
    rewriteAstAssets(doc, assetMap, usedAssets);
  }

  const rewrittenSidecar: Record<string, unknown> = {};
  for (const [slotId, val] of Object.entries(sidecarObj)) {
    rewrittenSidecar[slotId] = rewriteSidecarNode(val, assetMap, usedAssets, true);
  }

  // f) Load deck-stage.js and image-slot.js from runtimeDir
  const rtDir = opts?.runtimeDir ?? runtimeDir();
  const [deckStageCode, imageSlotCode] = await Promise.all([
    readFile(path.join(rtDir, 'deck-stage.js'), 'utf8'),
    readFile(path.join(rtDir, 'image-slot.js'), 'utf8'),
  ]);

  // g) Replace real <script src="..."> AST nodes directly (never regex-replace full serialized HTML
  // so matching literals inside <style>/text/attributes can never corrupt runtime scripts).
  inlineRuntimeScriptsInAst(
    doc,
    serializeJsonForHtmlScript(rewrittenSidecar),
    deckStageCode,
    imageSlotCode,
  );

  // h) Serialize final AST once
  const html = escapeAngleBracketsInHtmlAttrs(serializeHtml(doc));

  // i) Secondary AST validation gate: reject any unauthorized <script>, dangerous element,
  // event handler, srcdoc, <meta http-equiv>, dangerous URL, or unsafe CSS before export.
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
  if (opts?.signal?.aborted) throw new Error(tr('操作已取消'));
  const { html, slides, inlinedAssets, inlinedVideos } = await buildStandaloneDeckHtml(project, {
    signal: opts?.signal,
    maxInlineBytes: opts?.maxInlineBytes,
  });
  if (opts?.signal?.aborted) throw new Error(tr('操作已取消'));

  await mkdir(path.dirname(outHtmlPath), { recursive: true });
  const tmp = `${outHtmlPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, html, 'utf8');
    if (opts?.signal?.aborted) throw new Error(tr('操作已取消'));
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
