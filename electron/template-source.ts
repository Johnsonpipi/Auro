import { tr } from './i18n';
import { createHash } from 'crypto';
import { existsSync } from 'fs';
import { copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { sanitizeStyleSheetCss } from './css-sanitize';
import { MAX_CROSS_PLATFORM_PDF_BYTES } from './file-formats';
import { deckTextLanguage, extractSlidePlainText, parseDeckSections, parseSrcsetCandidates, sanitizeSvgContent } from './ppt-styles';
import { readPdfSlides } from './pdf-slides';
import { readPptxForStudio } from './pptx-text';
import { safeResolveInside } from './studio-protocol';
import { StudioDesignSource, StudioDesignSourcePageSummary, StudioHubAttachment, StudioSlide } from './types';

export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const MAX_IMPORT_ASSETS = 64;
export const MAX_IMPORT_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_CSS_IMPORT_DEPTH = 4;
const ALLOWED_ASSET_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif', '.avif', '.woff', '.woff2', '.ttf', '.otf', '.css']);

export async function isBroadUserDirectory(dirPath: string): Promise<boolean> {
  const normalized = await realpath(dirPath).catch(() => path.resolve(dirPath));
  const home = await realpath(os.homedir()).catch(() => path.resolve(os.homedir()));
  const tmp = await realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()));
  const fsRoot = path.parse(normalized).root;

  const broadRoots = new Set<string>([
    normalized === fsRoot ? normalized : fsRoot,
    home,
    tmp,
  ]);
  for (const sub of ['Desktop', 'Downloads', 'Documents']) {
    const candidate = path.join(home, sub);
    broadRoots.add(await realpath(candidate).catch(() => path.resolve(candidate)));
  }
  return broadRoots.has(normalized);
}

const TEMPLATE_SLASH_CMD_RE = /^\/(template|tpl|模板)(?:$|\s+([\s\S]*))$/i;

export function publishableTemplateSlides(slides: StudioSlide[]): StudioSlide[] {
  const unfinished: number[] = [];
  const visible = slides.filter((slide, index) => {
    if (slide.skip) return false;
    if (slide.status !== 'done' || !slide.sectionHtml?.trim() || /<section\b[^>]*\bdata-studio-generating\b/i.test(slide.sectionHtml)) {
      unfinished.push(index + 1);
    }
    return true;
  });
  if (unfinished.length) throw new Error(tr('第 {0} 个版式尚未完成，请重新生成或隐藏后再发布', unfinished.join(tr('、'))));
  if (!visible.length) throw new Error(tr('请先生成至少 1 个模板版式再发布'));
  return visible;
}

export function parseTemplateSlashCommand(prompt: string): {
  isTemplate: boolean;
  command?: string;
  body: string;
} {
  const trimmed = (prompt || '').trim();
  const m = trimmed.match(TEMPLATE_SLASH_CMD_RE);
  if (!m) {
    return { isTemplate: false, body: trimmed };
  }
  return {
    isTemplate: true,
    command: `/${m[1].toLowerCase()}`,
    body: (m[2] || '').trim(),
  };
}

// Detects when a user explicitly invokes the `/template` (or `/tpl`, `/模板`) slash command.
export function isTemplateCreationIntent(
  prompt: string,
  _attachments: Pick<StudioHubAttachment, 'kind' | 'name' | 'filePath'>[] = [],
): boolean {
  return parseTemplateSlashCommand(prompt).isTemplate;
}

export function isDesignSourceExtension(filePathOrName: string): boolean {
  const lower = (filePathOrName || '').toLowerCase();
  return lower.endsWith('.pdf') || lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.pptx');
}

export function isClaudeDesignHtml(rawHtml: string): boolean {
  return /<x-import\b[^>]*component-from-global-scope=["']deck-stage["']/i.test(rawHtml);
}

// TypeScript port of solution-ppt/scripts/import_dc.py for Claude Design `.dc.html` exports.
export function convertClaudeDesignHtml(src: string): string {
  const helmetMatch = src.match(/<helmet>([\s\S]*?)<\/helmet>/i);
  let head = helmetMatch ? helmetMatch[1].trim() : '<meta charset="utf-8">';
  head = head.replace(
    /<script\s+src=(?:"(?:\.\/)?image-slot\.js"|'(?:\.\/)?image-slot\.js')><\/script>\s*/gi,
    '',
  );

  const openMatch = src.match(/<x-import\b[^>]*component-from-global-scope=["']deck-stage["'][^>]*>/i);
  if (!openMatch || openMatch.index === undefined) return src;

  const openTag = openMatch[0];
  const wMatch = openTag.match(/\bwidth=["'](\d+)["']/i);
  const hMatch = openTag.match(/\bheight=["'](\d+)["']/i);
  const bodyStart = openMatch.index + openTag.length;
  const bodyEnd = src.lastIndexOf('</x-import>');
  let body = bodyEnd > bodyStart ? src.slice(bodyStart, bodyEnd) : src.slice(bodyStart);

  body = body.replace(
    /<x-import((?:(?!>).)*component-from-global-scope=["']image-slot["'][^>]*)>\s*<\/x-import>/gis,
    (_full, rawAttrs: string) => {
      const attrs = rawAttrs
        .replace(/\s*component-from-global-scope=["']image-slot["']/gi, '')
        .replace(/\s*from=["'][^"']*["']/gi, '')
        .replace(/\s*hint-size=["'][^"']*["']/gi, '');
      return `<image-slot${attrs}></image-slot>`;
    },
  );

  body = body
    .replace(/<sc-if[^>]*>/gi, '')
    .replace(/<\/sc-if>/gi, '')
    .replace(/\s*data-uneditable=(?:""|'')/gi, '');

  const width = wMatch ? wMatch[1] : '1920';
  const height = hMatch ? hMatch[1] : '1080';

  return `<!DOCTYPE html>
<html lang="${deckTextLanguage(extractSlidePlainText(body).text)}">
<head>
${head}
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>deck-stage:not(:defined){visibility:hidden}</style>
</head>
<body>
<deck-stage width="${width}" height="${height}">
${body.trim()}
</deck-stage>
<script src="../deck/deck-stage.js"></script>
<script src="../deck/image-slot.js"></script>
</body>
</html>
`;
}

function sanitizeSourceSlug(name: string, fallback: string): string {
  const base = path.basename(name).replace(/\.[^.]+$/, '');
  const slug = base
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
    .toLowerCase();
  return slug || fallback;
}

const CSS_REFERENCE = /(@import\s+)(["'])([^"']+)\2|\b(url\(\s*)(["']?)([^)"']+?)\5\s*\)/gi;
const HTML_REFERENCE = /(\s(?:src|href|poster)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))/gi;
const HTML_SRCSET_REFERENCE = /(\s(?:srcset|imagesrcset)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))/gi;

async function replaceRefs(
  input: string,
  pattern: RegExp,
  transform: (match: RegExpMatchArray) => Promise<string>,
): Promise<string> {
  let out = '';
  let offset = 0;
  for (const match of input.matchAll(pattern)) {
    out += input.slice(offset, match.index) + await transform(match);
    offset = match.index! + match[0].length;
  }
  return out + input.slice(offset);
}

export interface ImportHtmlResourceLimits {
  maxAssets?: number;
  maxTotalBytes?: number;
  maxCssDepth?: number;
  forceBroadRoot?: boolean;
  htmlFileName?: string;
}

export async function importHtmlResources(
  html: string,
  sourceDir: string,
  dest: string,
  limits?: ImportHtmlResourceLimits,
) {
  const root = await realpath(sourceDir);
  const maxAssets = limits?.maxAssets ?? MAX_IMPORT_ASSETS;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_IMPORT_TOTAL_BYTES;
  const maxCssDepth = limits?.maxCssDepth ?? MAX_CSS_IMPORT_DEPTH;
  const broadRoot = limits?.forceBroadRoot ?? (await isBroadUserDirectory(root));

  // When an HTML file is imported directly from a broad shared directory (Home, Desktop, Downloads,
  // Documents, tmpdir root, or filesystem root), refuse arbitrary sibling/tree harvesting. Only allow
  // assets inside a companion directory explicitly named after this HTML file (`<stem>_files`,
  // `<stem>-assets`, `<stem>.assets`).
  const allowedBroadSubdirs = new Set<string>();
  if (broadRoot && limits?.htmlFileName) {
    const stem = path.basename(limits.htmlFileName).replace(/\.[^.]+$/, '');
    if (stem) {
      for (const suffix of ['_files', '-assets', '.assets']) {
        allowedBroadSubdirs.add(path.join(root, `${stem}${suffix}`));
      }
    }
  }

  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  const isInsideAllowedRoot = (candidateRealPath: string): boolean => {
    if (!candidateRealPath.startsWith(rootPrefix)) return false;
    if (!broadRoot) return true;
    for (const sub of allowedBroadSubdirs) {
      const subPrefix = sub.endsWith(path.sep) ? sub : sub + path.sep;
      if (candidateRealPath.startsWith(subPrefix)) return true;
    }
    return false;
  };

  const copied = new Map<string, string>();
  const cssForAgent = new Map<string, string>();
  const skippedBroadDirAssets = new Set<string>();
  let totalCopiedBytes = 0;

  async function copyRef(ref: string, parent: string, ancestors: Set<string>, cssDepth: number): Promise<string | null> {
    if (!ref || /^(?:[a-z][\w+.-]*:|[\\/#])/i.test(ref)) return null;
    const [encoded] = ref.split(/[?#]/);
    let relative: string;
    try { relative = decodeURIComponent(encoded); } catch { return null; }
    const ext = path.extname(relative).toLowerCase();
    if (!ALLOWED_ASSET_EXTS.has(ext)) return null;
    if (ext === '.css' && cssDepth >= maxCssDepth) return null;
    const file = await realpath(path.resolve(parent, relative)).catch(() => '');
    if (!file || path.extname(file).toLowerCase() !== ext) return null;
    if (!isInsideAllowedRoot(file)) {
      if (broadRoot && file.startsWith(rootPrefix)) {
        skippedBroadDirAssets.add(relative);
      }
      return null;
    }
    if (ancestors.has(file)) return null;
    let name = copied.get(file);
    if (!name) {
      if (copied.size >= maxAssets) return null;
      const info = await stat(file).catch(() => null);
      if (!info || !info.isFile() || info.size > MAX_ASSET_BYTES) return null;
      if (totalCopiedBytes + info.size > maxTotalBytes) return null;
      let bytes = await readFile(file);
      if (ext === '.css') {
        const rewrittenCss = await rewriteCss(
          bytes.toString('utf8'),
          path.dirname(file),
          new Set([...ancestors, file]),
          '',
          cssDepth + 1,
        );
        const sanitizedCss = sanitizeStyleSheetCss(rewrittenCss, { allowRewrittenLocalImports: true });
        bytes = Buffer.from(sanitizedCss, 'utf8');
      } else if (ext === '.svg') {
        bytes = Buffer.from(sanitizeSvgContent(bytes.toString('utf8')), 'utf8');
      }
      if (bytes.length > MAX_ASSET_BYTES || totalCopiedBytes + bytes.length > maxTotalBytes) {
        return null;
      }
      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      name = `src-${sanitizeSourceSlug(file, 'asset')}-${hash}${ext}`;
      await writeFile(path.join(dest, name), bytes);
      copied.set(file, name);
      totalCopiedBytes += bytes.length;
      if (ext === '.css') cssForAgent.set(name, bytes.toString('utf8'));
    }
    return name + ref.slice(encoded.length);
  }

  function rewriteCss(css: string, parent: string, ancestors: Set<string>, prefix: string, cssDepth: number) {
    return replaceRefs(css, CSS_REFERENCE, async match => {
      const name = await copyRef((match[3] ?? match[6]).trim(), parent, ancestors, cssDepth);
      if (!name) return match[0];
      const quote = match[2] ?? match[5];
      const url = quote + prefix + name + quote;
      return match[1] ? match[1] + url : `url(${url})`;
    });
  }

  async function rewriteHtml(prefix: string) {
    const withSingleRefs = await replaceRefs(html, HTML_REFERENCE, async match => {
      const name = await copyRef(match[2] ?? match[3] ?? match[4], root, new Set(), 0);
      return name ? `${match[1]}"${prefix}${name}"` : match[0];
    });
    const withSrcset = await replaceRefs(withSingleRefs, HTML_SRCSET_REFERENCE, async match => {
      const raw = match[2] ?? match[3] ?? match[4] ?? '';
      const candidates = parseSrcsetCandidates(raw);
      if (candidates.length === 0) return match[0];
      let changed = false;
      const rewritten: string[] = [];
      for (const cand of candidates) {
        const name = await copyRef(cand.url, root, new Set(), 0);
        if (name) {
          changed = true;
          rewritten.push(cand.descriptor ? `${prefix}${name} ${cand.descriptor}` : `${prefix}${name}`);
        } else {
          rewritten.push(cand.descriptor ? `${cand.url} ${cand.descriptor}` : cand.url);
        }
      }
      if (!changed) return match[0];
      return `${match[1]}"${rewritten.join(', ').replace(/"/g, '&quot;')}"`;
    });
    return rewriteCss(withSrcset, root, new Set(), prefix, 0);
  }

  const renderable = await rewriteHtml('../deck/assets/');
  let agentReadable = (await rewriteHtml('assets/')).replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (_m, open: string, body: string, close: string) => `${open}${sanitizeStyleSheetCss(body)}${close}`,
  );
  // Expose sanitized linked CSS to the design agent as well as to Chromium. Include imports in dependency order.
  const linkedCss = [...cssForAgent.values()].map(css =>
    sanitizeStyleSheetCss(
      css.replace(CSS_REFERENCE, (match, _a, _b, imported, _c, _d, asset) => {
        const ref = imported ?? asset;
        return /^src-[\w-]+\.[\w]+(?:[?#]|$)/.test(ref) ? match.replace(ref, 'assets/' + ref) : match;
      }),
    ),
  );
  if (linkedCss.length) {
    const styles = '<style>\n' + linkedCss.join('\n').replace(/<\/style/gi, '<\\/style') + '\n</style>';
    agentReadable = /<\/head>/i.test(agentReadable)
      ? agentReadable.replace(/<\/head>/i, () => styles + '</head>')
      : '<head>' + styles + '</head>' + agentReadable;
  }
  const skippedBroadDirList = [...skippedBroadDirAssets];
  const warnings: string[] = [];
  if (broadRoot && skippedBroadDirList.length > 0) {
    const sample = skippedBroadDirList.slice(0, 3).join(tr('、'));
    const more = skippedBroadDirList.length > 3 ? (' ' + tr('等 {0} 个资源', skippedBroadDirList.length)) : '';
    const stem = limits?.htmlFileName ? path.basename(limits.htmlFileName).replace(/\.[^.]+$/, '') : '';
    const folderHint = stem
      ? tr('请将 HTML 与配套资源移入独立子文件夹（或放入「{0}_files」目录）后重新导入。', stem)
      : tr('请将 HTML 与配套资源移入独立子文件夹后重新导入。');
    warnings.push(
      tr('检测到 HTML 位于系统共享目录（如桌面/下载/文稿），为防止扫描无关文件已跳过同级相对资源：{0}{1}。{2}', sample, more, folderHint),
    );
  }
  return {
    renderable,
    agentReadable,
    assets: [...new Set(copied.values())].map(name => 'assets/' + name),
    skippedBroadDirAssets: skippedBroadDirList,
    warnings,
  };
}

function summarizeHtmlSections(html: string): StudioDesignSourcePageSummary[] {
  const sections = parseDeckSections(html);
  if (sections.length > 0) {
    return sections.map((sec, idx) => {
      const { title, text } = extractSlidePlainText(sec);
      return {
        page: idx + 1,
        title: title.slice(0, 48) || tr('第 {0} 页', idx + 1),
        snippet: text.replace(/\s+/g, ' ').slice(0, 140),
      };
    });
  }
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const { title, text } = extractSlidePlainText(html);
  return [
    {
      page: 1,
      title: (titleMatch?.[1] || title || tr('HTML 设计文档')).replace(/\s+/g, ' ').trim().slice(0, 48),
      snippet: text.replace(/\s+/g, ' ').slice(0, 180),
    },
  ];
}

export function checkDesignPdfSize(name: string, size: number, platform = process.platform): void {
  if (platform !== 'darwin' && size > MAX_CROSS_PLATFORM_PDF_BYTES) {
    throw new Error(tr('「{0}」超过模板 PDF 的 {1} MB 上限，请压缩或拆分后重新导入', name, MAX_CROSS_PLATFORM_PDF_BYTES / 1048576));
  }
}

export async function ingestDesignSource(
  filePath: string,
  projectDir: string,
  deckAssetsDir: string,
): Promise<StudioDesignSource> {
  const name = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.pdf' && ext !== '.html' && ext !== '.htm' && ext !== '.pptx') {
    throw new Error(tr('设计源与体裁样稿导入支持 PDF、HTML 与 PPTX 文件，暂不支持「{0}」', name));
  }

  const designDir = path.join(projectDir, 'design-sources');
  await mkdir(designDir, { recursive: true });
  await mkdir(deckAssetsDir, { recursive: true });

  const id = `ds-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const slug = sanitizeSourceSlug(
    name,
    ext === '.pdf' ? 'design-pdf' : ext === '.pptx' ? 'design-pptx' : 'design-html',
  );
  const now = new Date().toISOString();

  if (ext === '.pptx') {
    const destName = `${id}-${slug}.pptx`;
    const destPath = path.join(designDir, destName);
    await copyFile(filePath, destPath);
    const parsed = await readPptxForStudio(destPath).catch(async (err) => {
      await rm(destPath, { force: true }).catch(() => {});
      throw err;
    });
    const extractedAssets: string[] = [];
    for (const m of parsed.media) {
      const digest = createHash('sha256').update(m.data).digest('hex').slice(0, 10);
      const assetFileName = `src-${id}-${digest}.${m.ext}`;
      await writeFile(path.join(deckAssetsDir, assetFileName), m.data).catch(() => {});
      extractedAssets.push(`assets/${assetFileName}`);
    }
    const pagesSummary: StudioDesignSourcePageSummary[] = parsed.slides.map((s) => ({
      page: s.index,
      title: (s.title || tr('第 {0} 页', s.index)).slice(0, 48),
      snippet: (s.text || '').replace(/\s+/g, ' ').slice(0, 220),
      ...(s.notes?.trim() ? { notesSnippet: s.notes.replace(/\s+/g, ' ').trim().slice(0, 180) } : {}),
    }));
    return {
      id,
      kind: 'pptx',
      name,
      relPath: `design-sources/${destName}`,
      pageCount: Math.max(1, pagesSummary.length),
      ...(extractedAssets.length > 0 ? { extractedAssets } : {}),
      pagesSummary,
      createdAt: now,
    };
  }

  if (ext === '.pdf') {
    checkDesignPdfSize(name, (await stat(filePath)).size);
    const destName = `${id}-${slug}.pdf`;
    const destPath = path.join(designDir, destName);
    await copyFile(filePath, destPath);
    const slides = await readPdfSlides(destPath).catch(async (err) => {
      await rm(destPath, { force: true }).catch(() => {});
      throw err;
    });
    const pagesSummary: StudioDesignSourcePageSummary[] = slides.map((s) => ({
      page: s.index,
      title: (s.title || tr('第 {0} 页', s.index)).slice(0, 48),
      snippet: (s.text || '').replace(/\s+/g, ' ').slice(0, 140),
    }));
    return {
      id,
      kind: 'pdf',
      name,
      relPath: `design-sources/${destName}`,
      pageCount: slides.length,
      pagesSummary,
      createdAt: now,
    };
  }

  // HTML / Claude Design `.dc.html`
  const rawHtml = await readFile(filePath, 'utf8');
  const isDc = isClaudeDesignHtml(rawHtml);
  const normalizedHtml = isDc ? convertClaudeDesignHtml(rawHtml) : rawHtml;
  const { renderable, agentReadable: agentReadableHtml, assets: extractedAssets, warnings: importWarnings } =
    await importHtmlResources(normalizedHtml, path.dirname(filePath), deckAssetsDir, {
      htmlFileName: name,
    });
  if (importWarnings.length > 0) {
    console.warn('[template-source]', importWarnings.join(' '));
  }
  const renderableHtml = renderable.replace(
    /(<script\b[^>]*\bsrc=["'])(?:\.\.?\/)*(?:runtime\/)?(deck-stage\.js|image-slot\.js)(["'][^>]*>)/gi,
    '$1../deck/$2$3',
  );
  const destName = `${id}-${slug}.html`;
  await writeFile(path.join(designDir, destName), renderableHtml, 'utf8');
  await writeFile(path.join(designDir, `${id}-${slug}.source.html`), agentReadableHtml, 'utf8');

  const pagesSummary = summarizeHtmlSections(agentReadableHtml);
  return {
    id,
    kind: 'html',
    name,
    relPath: `design-sources/${destName}`,
    pageCount: Math.max(1, pagesSummary.length),
    isClaudeDesign: isDc || undefined,
    extractedAssets: extractedAssets.length > 0 ? extractedAssets : undefined,
    ...(importWarnings.length > 0 ? { importWarnings } : {}),
    pagesSummary,
    createdAt: now,
  };
}

export async function readHtmlDesignSourcePage(
  projectDir: string,
  source: StudioDesignSource,
  pageNumber: number,
  maxChars = 14_000,
): Promise<{
  page: number;
  totalPages: number;
  headCss: string;
  sectionHtml: string;
  truncated: boolean;
}> {
  const renderPath = safeResolveInside(projectDir, source.relPath.split(/[\\/]+/));
  if (!renderPath) {
    throw new Error(tr('设计源文件路径非法'));
  }
  const cleanSourcePath = renderPath.replace(/\.html$/i, '.source.html');
  const html = await readFile(existsSync(cleanSourcePath) ? cleanSourcePath : renderPath, 'utf8');

  const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  const rawHead = headMatch ? headMatch[1] : '';
  const headStyles = [...rawHead.matchAll(/<style\b[^>]*>[\s\S]*?<\/style>|<link\b[^>]*>/gi)]
    .map((m) => m[0])
    .join('\n')
    .slice(0, 4000);

  const sections = parseDeckSections(html);
  if (sections.length > 0) {
    const idx = Math.max(0, Math.min(sections.length - 1, Math.floor(pageNumber) - 1));
    const sec = sections[idx];
    const truncated = sec.length > maxChars;
    return {
      page: idx + 1,
      totalPages: sections.length,
      headCss: headStyles,
      sectionHtml: truncated ? `${sec.slice(0, maxChars)}\n<!-- ...truncated... -->` : sec,
      truncated,
    };
  }

  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const body = (bodyMatch ? bodyMatch[1] : html).trim();
  const truncated = body.length > maxChars;
  return {
    page: 1,
    totalPages: 1,
    headCss: headStyles,
    sectionHtml: truncated ? `${body.slice(0, maxChars)}\n<!-- ...truncated... -->` : body,
    truncated,
  };
}
