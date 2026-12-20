// Shared comment-stripping, CSS-escape-decoding sanitizer for HTML <style>, inline style attributes,
// SVG <style>/style attributes, style-archive assets/*.css, and imported template CSS.

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:[;,]|$)/i;

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

export interface CssSanitizeOptions {
  /** Allow relative local asset paths (e.g. `assets/foo.png`, `./assets/foo.png`, `font.woff2`). */
  allowLocalRelativeUrls?: boolean;
  /** Allow `../` relative paths (only needed when rewriting into `design-sources/` -> `../deck/assets/`). */
  allowParentTraversal?: boolean;
  /** Allow safe raster `data:image/*` URLs (excludes `data:image/svg+xml`). */
  allowDataRasterImages?: boolean;
  /** Allow fragment-only `#id` URLs (e.g. SVG gradients/clipPaths `url(#grad1)`). */
  allowHashUrls?: boolean;
  /**
   * Allow already-rewritten local hash-named CSS `@import "src-<slug>-<hash>.css";` statements
   * produced by `template-source.ts` (all external/relative/obfuscated `@import` rules stay blocked).
   */
  allowRewrittenLocalImports?: boolean;
}

const DEFAULT_HTML_CSS_OPTS: Required<CssSanitizeOptions> = {
  allowLocalRelativeUrls: true,
  allowParentTraversal: false,
  allowDataRasterImages: true,
  allowHashUrls: true,
  allowRewrittenLocalImports: false,
};

export const SVG_CSS_SANITIZE_OPTIONS: Readonly<Required<CssSanitizeOptions>> = {
  allowLocalRelativeUrls: false,
  allowParentTraversal: false,
  allowDataRasterImages: false,
  allowHashUrls: true,
  allowRewrittenLocalImports: false,
};

/**
 * Decode CSS backslash escapes per CSS Syntax Level 3:
 * - `\<1..6 hex>[optional single whitespace]` -> Unicode code point
 * - `\<newline>` -> line continuation (removed)
 * - `\<other char>` -> literal char
 */
export function decodeCssEscapes(input: string, preserveQuotes = false): string {
  if (!input || !input.includes('\\')) return input;
  let out = '';
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= n) {
      i += 1;
      break;
    }
    const next = input[i + 1];
    // Escaped newline (line continuation)
    if (next === '\n' || next === '\f') {
      i += 2;
      continue;
    }
    if (next === '\r') {
      i += input[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    // Hex escape: 1..6 hex digits + optional single whitespace (\r\n counts as one)
    if (/[0-9a-fA-F]/.test(next)) {
      let j = i + 1;
      while (j < n && j - (i + 1) < 6 && /[0-9a-fA-F]/.test(input[j])) {
        j += 1;
      }
      const hex = input.slice(i + 1, j);
      if (j < n) {
        if (input[j] === '\r' && input[j + 1] === '\n') j += 2;
        else if (input[j] === ' ' || input[j] === '\t' || input[j] === '\n' || input[j] === '\r' || input[j] === '\f') {
          j += 1;
        }
      }
      const cp = parseInt(hex, 16);
      const isValidCp =
        Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
      const decoded = isValidCp ? String.fromCodePoint(cp) : '\uFFFD';
      if (preserveQuotes && (decoded === '"' || decoded === "'" || decoded === '\\')) {
        out += `\\${decoded}`;
      } else {
        out += decoded;
      }
      i = j;
      continue;
    }
    // Single-character non-hex escape
    if (preserveQuotes && (next === '"' || next === "'" || next === '\\')) {
      out += `\\${next}`;
    } else {
      out += next;
    }
    i += 2;
  }
  return out;
}

/**
 * Strip CSS comments outside string literals (including unclosed trailing comments) and
 * decode CSS escapes outside string literals so obfuscated tokens like
 * `@im/* *\/port`, `\75 rl(...)`, `ex\70 ression(...)`, `be\68 avior:` canonicalize before filtering.
 */
export function normalizeCssOutsideStrings(rawCss: string): string {
  if (!rawCss) return '';
  let out = '';
  let i = 0;
  const n = rawCss.length;
  let quote: '"' | "'" | null = null;
  let nonStringChunk = '';

  const flushNonString = () => {
    if (!nonStringChunk) return;
    out += decodeCssEscapes(nonStringChunk, false);
    nonStringChunk = '';
  };

  while (i < n) {
    const ch = rawCss[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        out += rawCss.slice(i, i + 2);
        i += 2;
        continue;
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushNonString();
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && rawCss[i + 1] === '*') {
      const end = rawCss.indexOf('*/', i + 2);
      if (end === -1) {
        // Unclosed comment consumes the remainder of the stylesheet.
        break;
      }
      i = end + 2;
      continue;
    }
    nonStringChunk += ch;
    i += 1;
  }
  flushNonString();
  return out;
}

/**
 * Evaluate whether a CSS `url(...)` / `image-set(...)` target is safe under the given policy.
 */
export function isSafeCssUrlTarget(rawTarget: string, opts?: CssSanitizeOptions): boolean {
  const policy = { ...DEFAULT_HTML_CSS_OPTS, ...opts };
  let unquoted = (rawTarget || '').trim();
  if (
    (unquoted.startsWith('"') && unquoted.endsWith('"') && unquoted.length >= 2) ||
    (unquoted.startsWith("'") && unquoted.endsWith("'") && unquoted.length >= 2)
  ) {
    unquoted = unquoted.slice(1, -1);
  }
  // Decode CSS escapes inside the URL string, strip ASCII control characters and whitespace for scheme inspection
  const decoded = decodeCssEscapes(unquoted, false).trim();
  if (!decoded) return false;
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!compact) return false;

  if (compact.startsWith('#')) {
    return policy.allowHashUrls;
  }
  if (compact.startsWith('//') || compact.startsWith('\\\\')) {
    return false;
  }
  if (SCHEME_RE.test(compact)) {
    if (policy.allowDataRasterImages && SAFE_DATA_IMAGE_RE.test(compact)) {
      return true;
    }
    return false;
  }
  if (!policy.allowLocalRelativeUrls) {
    return false;
  }
  // Reject absolute filesystem paths or Windows drive paths
  if (compact.startsWith('/') || compact.startsWith('\\') || /^[a-zA-Z]:/.test(compact)) {
    return false;
  }
  const pathPart = compact.split(/[?#]/)[0];
  let decodedPath = pathPart;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    return false;
  }
  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return false;
  }
  const segments = decodedPath.split('/');
  if (!policy.allowParentTraversal && segments.some((seg) => seg === '..')) {
    return false;
  }
  return true;
}

/**
 * Scan and replace all balanced `fnName(...)` calls in CSS (case-insensitive), respecting quoted strings.
 */
function rewriteCssFunctionCalls(
  css: string,
  fnPattern: RegExp,
  replacer: (fnName: string, inner: string, fullMatch: string) => string,
): string {
  let out = '';
  let i = 0;
  const n = css.length;
  let quote: '"' | "'" | null = null;

  while (i < n) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        out += css.slice(i, i + 2);
        i += 2;
        continue;
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    fnPattern.lastIndex = i;
    const m = fnPattern.exec(css);
    if (m && m.index === i) {
      const fnName = m[1];
      const openIdx = i + m[0].length - 1;
      // Find matching closing paren while respecting nested parens and quoted strings
      let depth = 1;
      let j = openIdx + 1;
      let innerQuote: '"' | "'" | null = null;
      while (j < n && depth > 0) {
        const c = css[j];
        if (innerQuote) {
          if (c === '\\' && j + 1 < n) {
            j += 2;
            continue;
          }
          if (c === innerQuote) innerQuote = null;
          j += 1;
          continue;
        }
        if (c === '"' || c === "'") {
          innerQuote = c;
          j += 1;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        j += 1;
      }
      const endIdx = depth === 0 ? j : n;
      const inner = depth === 0 ? css.slice(openIdx + 1, endIdx - 1) : css.slice(openIdx + 1);
      const fullMatch = css.slice(i, endIdx);
      out += replacer(fnName, inner, fullMatch);
      i = endIdx;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

const AT_IMPORT_STICKY_RE = /@import(?![a-z0-9_-])/iy;
const EXPRESSION_FN_RE = /(?<![a-z0-9_-])(expression)\s*\(/iy;
const URL_FN_RE = /(?<![a-z0-9_-])(url|src)\s*\(/iy;
const IMAGE_SET_FN_RE = /(?<![a-z0-9_-])(-webkit-image-set|image-set)\s*\(/iy;

const REWRITTEN_LOCAL_IMPORT_RE =
  /^@import\s+(?:"(src-[a-z0-9_-]+-[0-9a-f]{16}\.css)"|'(src-[a-z0-9_-]+-[0-9a-f]{16}\.css)')\s*;?$/i;

function stripAtImportRules(css: string, allowRewrittenLocalImports = false): string {
  // Remove any `@import ...;` (or `@import ...` up to newline/block/EOF), respecting strings.
  let out = '';
  let i = 0;
  const n = css.length;
  let quote: '"' | "'" | null = null;

  while (i < n) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        out += css.slice(i, i + 2);
        i += 2;
        continue;
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '@') {
      AT_IMPORT_STICKY_RE.lastIndex = i;
      if (AT_IMPORT_STICKY_RE.test(css)) {
        let j = i + 7;
        let q: '"' | "'" | null = null;
        while (j < n) {
          const c = css[j];
          if (q) {
            if (c === '\\' && j + 1 < n) {
              j += 2;
              continue;
            }
            if (c === q) q = null;
            j += 1;
            continue;
          }
          if (c === '"' || c === "'") {
            q = c;
            j += 1;
            continue;
          }
          if (c === ';') {
            j += 1;
            break;
          }
          if (c === '}' || c === '{') {
            break;
          }
          j += 1;
        }
        const stmt = css.slice(i, j).trim();
        if (allowRewrittenLocalImports) {
          const localMatch = REWRITTEN_LOCAL_IMPORT_RE.exec(stmt);
          if (localMatch) {
            const safeFile = localMatch[1] ?? localMatch[2];
            out += `@import "${safeFile}";`;
          }
        }
        i = j;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function sanitizeCssOnce(rawCss: string, opts?: CssSanitizeOptions): string {
  // 1. Strip comments and decode escapes outside strings so obfuscated constructs cannot evade rules.
  let css = normalizeCssOutsideStrings(rawCss);

  // 2. Neutralize closing </style> breakout attempts (even inside strings)
  css = css.replace(/<\/\s*style/gi, '');

  // 3. Remove all @import rules (optionally preserving already-rewritten local hash CSS imports)
  css = stripAtImportRules(css, Boolean(opts?.allowRewrittenLocalImports));

  // 4. Neutralize legacy active CSS features: expression(...), behavior:..., -moz-binding:..., -webkit-binding:...
  css = rewriteCssFunctionCalls(css, EXPRESSION_FN_RE, () => 'none');
  css = css
    .replace(/(?:^|[;\s{])(?:-moz-binding|-webkit-binding|behavior)\s*:[^;{}]*(?:;|$)/gi, (m) =>
      m.startsWith('{') ? '{' : m.startsWith(';') ? ';' : '',
    );

  // 5. Filter all url(...) and src(...) calls through strict URL allowlist
  css = rewriteCssFunctionCalls(css, URL_FN_RE, (fnName, inner) => {
    const cleanTarget = decodeCssEscapes(inner.trim(), false);
    if (!isSafeCssUrlTarget(cleanTarget, opts)) {
      return 'none';
    }
    const trimmed = inner.trim();
    const quoted =
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"));
    const unwrapped = quoted ? trimmed.slice(1, -1) : trimmed;
    const normalizedTarget = decodeCssEscapes(unwrapped, false).trim();
    if (!quoted && /^[#a-zA-Z0-9_./+-]+(?:\?[a-zA-Z0-9_=&%.-]+)?$/.test(normalizedTarget)) {
      return `${fnName.toLowerCase()}(${normalizedTarget})`;
    }
    const safeQuoted = normalizedTarget.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `${fnName.toLowerCase()}("${safeQuoted}")`;
  });

  // 6. Filter image-set(...) / -webkit-image-set(...) bare string URLs (Chromium supports image-set("https://..." 1x))
  css = rewriteCssFunctionCalls(css, IMAGE_SET_FN_RE, (_fn, inner, full) => {
    const stringUrls = [...inner.matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g)];
    for (const sm of stringUrls) {
      const val = sm[1] ?? sm[2] ?? '';
      // Skip MIME type strings inside type("image/png")
      const before = inner.slice(0, sm.index ?? 0);
      if (/\btype\s*\(\s*$/i.test(before)) continue;
      if (!isSafeCssUrlTarget(val, opts)) {
        return 'none';
      }
    }
    return full;
  });

  return css;
}

/**
 * Sanitize a CSS stylesheet or `<style>` block. Runs to fixed point (up to 3 passes) to guarantee
 * idempotence against nested comment/escape reconstruction.
 */
export function sanitizeStyleSheetCss(rawCss: string, opts?: CssSanitizeOptions): string {
  if (!rawCss) return '';
  let current = String(rawCss);
  for (let pass = 0; pass < 3; pass++) {
    const next = sanitizeCssOnce(current, opts);
    if (next === current) return next;
    current = next;
  }
  return current;
}

/**
 * Check whether an inline HTML or SVG `style="..."` attribute value contains dangerous CSS
 * constructs (comments/escapes stripped and decoded first) or disallowed `url(...)` targets.
 */
export function isDangerousInlineCssStyle(rawStyle: string, opts?: CssSanitizeOptions): boolean {
  if (!rawStyle) return false;
  // Normalize iteratively (up to 3 passes) to defeat nested comment/escape constructions
  let normalized = String(rawStyle);
  for (let pass = 0; pass < 3; pass++) {
    const next = normalizeCssOutsideStrings(normalized);
    if (next === normalized) break;
    normalized = next;
  }
  const fullyDecoded = decodeCssEscapes(normalized, false);
  const compact = fullyDecoded.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();

  if (
    /(?:javascript|vbscript):|expression\(|-moz-binding|-webkit-binding|behavior:|@import|<\/style|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)/i.test(
      compact,
    )
  ) {
    return true;
  }

  // Validate every url(...) / src(...) / image-set(...) reference inside the inline style
  let unsafeUrl = false;
  rewriteCssFunctionCalls(normalized, URL_FN_RE, (_fn, inner, full) => {
    if (!isSafeCssUrlTarget(inner, opts)) {
      unsafeUrl = true;
    }
    return full;
  });
  if (unsafeUrl) return true;

  rewriteCssFunctionCalls(normalized, IMAGE_SET_FN_RE, (_fn, inner, full) => {
    const stringUrls = [...inner.matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g)];
    for (const sm of stringUrls) {
      const val = sm[1] ?? sm[2] ?? '';
      const before = inner.slice(0, sm.index ?? 0);
      if (/\btype\s*\(\s*$/i.test(before)) continue;
      if (!isSafeCssUrlTarget(val, opts)) {
        unsafeUrl = true;
      }
    }
    return full;
  });
  return unsafeUrl;
}
