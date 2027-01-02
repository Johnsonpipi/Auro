// Shared comment-stripping, CSS-escape-decoding sanitizer for HTML <style>, inline style attributes,
// SVG <style>/style attributes, style-archive assets/*.css, and imported template CSS.

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:[;,]|$)/i;

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

export const MAX_CSS_SANITIZE_PASSES = 12;
const STYLE_CLOSE_STICKY_RE = /<\/\s*style/iy;
const STYLE_CLOSE_RE = /<\/\s*style/i;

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

function decodeCssEscapesInternal(
  input: string,
  quoteMode: 'raw' | 'escape' | 'neutralize',
): string {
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
      if (quoteMode === 'neutralize' && (decoded === '"' || decoded === "'")) {
        out += '\uFFFD';
      } else if (quoteMode === 'escape' && (decoded === '"' || decoded === "'" || decoded === '\\')) {
        out += `\\${decoded}`;
      } else {
        out += decoded;
      }
      i = j;
      continue;
    }
    // Single-character non-hex escape
    if (quoteMode === 'neutralize' && (next === '"' || next === "'")) {
      out += '\uFFFD';
    } else if (quoteMode === 'escape' && (next === '"' || next === "'" || next === '\\')) {
      out += `\\${next}`;
    } else {
      out += next;
    }
    i += 2;
  }
  return out;
}

/**
 * Decode CSS backslash escapes per CSS Syntax Level 3:
 * - `\<1..6 hex>[optional single whitespace]` -> Unicode code point
 * - `\<newline>` -> line continuation (removed)
 * - `\<other char>` -> literal char
 */
export function decodeCssEscapes(input: string, preserveQuotes = false): string {
  return decodeCssEscapesInternal(input, preserveQuotes ? 'escape' : 'raw');
}

/**
 * Strip CSS comments outside string literals (including unclosed trailing comments) and
 * decode CSS escapes outside string literals so obfuscated tokens like
 * `@im/* *\/port`, `\75 rl(...)`, `ex\70 ression(...)`, `be\68 avior:` canonicalize before filtering.
 * Escapes outside strings that would decode to `"` or `'` are replaced with `\uFFFD` so `\22`,
 * `\27`, `\"`, `\'` can never forge string delimiters and hide subsequent CSS declarations.
 */
export function normalizeCssOutsideStrings(rawCss: string): string {
  if (!rawCss) return '';
  let out = '';
  let i = 0;
  const n = rawCss.length;
  let quote: '"' | "'" | null = null;
  let nonStringChunk = '';

  const flushNonString = (followedByDelimiter: boolean) => {
    if (!nonStringChunk) return;
    const decoded = decodeCssEscapesInternal(nonStringChunk, 'neutralize');
    out += decoded;
    // If decoding `\\` leaves a trailing literal `\` immediately before a real quote, insert a
    // space separator so the decoded backslash cannot escape the opening quote on a subsequent pass.
    if (followedByDelimiter && decoded.endsWith('\\')) {
      out += ' ';
    }
    nonStringChunk = '';
  };

  while (i < n) {
    const ch = rawCss[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        if (rawCss[i + 1] === '\r' && rawCss[i + 2] === '\n') {
          out += rawCss.slice(i, i + 3);
          i += 3;
          continue;
        }
        out += rawCss.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '\f') {
        quote = null;
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    // Outside strings, keep backslash escapes intact so `\"` / `\'` never open a string literal.
    if (ch === '\\' && i + 1 < n) {
      if (rawCss[i + 1] === '\r' && rawCss[i + 2] === '\n') {
        nonStringChunk += rawCss.slice(i, i + 3);
        i += 3;
        continue;
      }
      nonStringChunk += rawCss.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushNonString(true);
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
  flushNonString(false);
  return out;
}

/**
 * Replace the contents of quoted CSS string literals with empty strings while keeping delimiters
 * intact, so outside-string keyword checks cannot be triggered or bypassed by string interiors.
 */
export function stripCssStringLiterals(css: string): string {
  if (!css) return '';
  let out = '';
  let i = 0;
  const n = css.length;
  let quote: '"' | "'" | null = null;

  while (i < n) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '\f') {
        quote = null;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      if (css[i + 1] === '\r' && css[i + 2] === '\n') {
        out += css.slice(i, i + 3);
        i += 3;
        continue;
      }
      out += css.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Evaluate whether a CSS `url(...)` / `image-set(...)` target is safe under the given policy.
 */
export function isSafeCssUrlTarget(rawTarget: string, opts?: CssSanitizeOptions): boolean {
  const policy = { ...DEFAULT_HTML_CSS_OPTS, ...opts };
  let unquoted = (rawTarget || '').trim();
  const startsWithQuote = unquoted.startsWith('"') || unquoted.startsWith("'");
  const endsWithQuote = unquoted.endsWith('"') || unquoted.endsWith("'");
  if (startsWithQuote) {
    const q = unquoted[0];
    if (unquoted.length < 2 || unquoted[unquoted.length - 1] !== q) {
      return false;
    }
    unquoted = unquoted.slice(1, -1);
  } else if (endsWithQuote) {
    return false;
  }
  // Decode CSS escapes iteratively inside the URL string; fail closed if deeply nested escapes do not converge.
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
  if (!converged) return false;
  decoded = decoded.trim();
  if (!decoded) return false;
  // Disallow angle brackets and lingering backslashes inside CSS url() targets to block </style> smuggling.
  if (/[<>\\]/.test(decoded)) return false;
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
        if (css[i + 1] === '\r' && css[i + 2] === '\n') {
          out += css.slice(i, i + 3);
          i += 3;
          continue;
        }
        out += css.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '\f') {
        quote = null;
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      if (css[i + 1] === '\r' && css[i + 2] === '\n') {
        out += css.slice(i, i + 3);
        i += 3;
        continue;
      }
      out += css.slice(i, i + 2);
      i += 2;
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
            j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
            continue;
          }
          if (c === '\n' || c === '\r' || c === '\f') {
            innerQuote = null;
            j += 1;
            continue;
          }
          if (c === innerQuote) innerQuote = null;
          j += 1;
          continue;
        }
        if (c === '\\' && j + 1 < n) {
          j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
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
        if (css[i + 1] === '\r' && css[i + 2] === '\n') {
          out += css.slice(i, i + 3);
          i += 3;
          continue;
        }
        out += css.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '\f') {
        quote = null;
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      if (css[i + 1] === '\r' && css[i + 2] === '\n') {
        out += css.slice(i, i + 3);
        i += 3;
        continue;
      }
      out += css.slice(i, i + 2);
      i += 2;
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
              j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
              continue;
            }
            if (c === '\n' || c === '\r' || c === '\f') {
              q = null;
              j += 1;
              continue;
            }
            if (c === q) q = null;
            j += 1;
            continue;
          }
          if (c === '\\' && j + 1 < n) {
            j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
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

/**
 * Neutralize `</style` breakout sequences without empty-string deletion (which can concatenate
 * surrounding tokens like `<<<<</style/style/...`).
 * - Outside CSS string literals, `</style` is never valid CSS: fail closed and clear the stylesheet.
 * - Inside CSS string literals, escape `<` as `\3c ` so HTML5 RAWTEXT cannot close `<style>` while
 *   preserving CSS string semantics and converging in a single pass.
 */
function neutralizeStyleCloseTags(css: string): { css: string; cleared: boolean } {
  if (!STYLE_CLOSE_RE.test(css)) {
    return { css, cleared: false };
  }
  let out = '';
  let i = 0;
  const n = css.length;
  let quote: '"' | "'" | null = null;

  while (i < n) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        if (css[i + 1] === '\r' && css[i + 2] === '\n') {
          out += css.slice(i, i + 3);
          i += 3;
          continue;
        }
        // Do not let `\</style` hide `<` from HTML5 RAWTEXT: replace `\<` with `\3c `.
        if (css[i + 1] === '<' && css[i + 2] === '/') {
          STYLE_CLOSE_STICKY_RE.lastIndex = i + 1;
          const m = STYLE_CLOSE_STICKY_RE.exec(css);
          if (m) {
            if (/[\r\n\f]/.test(m[0])) {
              return { css: '', cleared: true };
            }
            out += '\\3c ';
            i += 2;
            continue;
          }
        }
        out += css.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '\f') {
        quote = null;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '<' && css[i + 1] === '/') {
        STYLE_CLOSE_STICKY_RE.lastIndex = i;
        const m = STYLE_CLOSE_STICKY_RE.exec(css);
        if (m) {
          if (/[\r\n\f]/.test(m[0])) {
            return { css: '', cleared: true };
          }
          out += '\\3c ';
          i += 1;
          continue;
        }
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < n) {
      if (css[i + 1] === '\r' && css[i + 2] === '\n') {
        out += css.slice(i, i + 3);
        i += 3;
        continue;
      }
      if (css[i + 1] === '<' && css[i + 2] === '/') {
        STYLE_CLOSE_STICKY_RE.lastIndex = i + 1;
        if (STYLE_CLOSE_STICKY_RE.test(css)) {
          return { css: '', cleared: true };
        }
      }
      out += css.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '<' && css[i + 1] === '/') {
      STYLE_CLOSE_STICKY_RE.lastIndex = i;
      if (STYLE_CLOSE_STICKY_RE.test(css)) {
        return { css: '', cleared: true };
      }
    }

    out += ch;
    i += 1;
  }

  return { css: out, cleared: false };
}

const LEGACY_ACTIVE_PROP_STICKY_RE = /(?:-moz-binding|-webkit-binding|behavior)\s*:/iy;

/**
 * Remove legacy active CSS declarations (`behavior:`, `-moz-binding:`, `-webkit-binding:`) ONLY
 * outside quoted string literals so string content like `content: " behavior:a"` never loses its
 * closing quote or corrupts quote parity for subsequent `url(...)` rules.
 */
function stripLegacyActiveCssDeclarations(css: string): string {
  let out = '';
  let i = 0;
  const n = css.length;
  let quote: '"' | "'" | null = null;

  while (i < n) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        if (css[i + 1] === '\r' && css[i + 2] === '\n') {
          out += css.slice(i, i + 3);
          i += 3;
          continue;
        }
        out += css.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '\f') {
        quote = null;
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < n) {
      if (css[i + 1] === '\r' && css[i + 2] === '\n') {
        out += css.slice(i, i + 3);
        i += 3;
        continue;
      }
      out += css.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (i === 0 || /[;\s{}]/.test(css[i - 1])) {
      LEGACY_ACTIVE_PROP_STICKY_RE.lastIndex = i;
      const m = LEGACY_ACTIVE_PROP_STICKY_RE.exec(css);
      if (m) {
        let j = i + m[0].length;
        let q: '"' | "'" | null = null;
        while (j < n) {
          const c = css[j];
          if (q) {
            if (c === '\\' && j + 1 < n) {
              j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
              continue;
            }
            if (c === '\n' || c === '\r' || c === '\f') {
              q = null;
              j += 1;
              continue;
            }
            if (c === q) q = null;
            j += 1;
            continue;
          }
          if (c === '\\' && j + 1 < n) {
            j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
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
          if (c === '{' || c === '}') {
            break;
          }
          j += 1;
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

interface ScannedCssString {
  value: string;
  start: number;
  end: number;
}

const IMAGE_SET_TYPE_FN_PREFIX_RE = /(?<![a-z0-9_-])type\s*\(\s*$/i;
const UNCLOSED_CSS_STRING_SENTINEL = 'unsafe:unclosed-css-string';

/**
 * State-machine CSS string literal scanner matching `stripCssStringLiterals`:
 * - Handles CSS Syntax Level 3 backslash escapes including escaped-newline line continuations
 *   (`\\\n`, `\\\r\n`, `\\\r`, `\\\f`) inside quoted strings.
 * - Flags unescaped newlines (`<bad-string-token>`) and EOF-terminated unclosed strings via
 *   `hasUnclosedString` so callers can fail closed.
 */
function scanCssStringLiterals(css: string): {
  strings: ScannedCssString[];
  hasUnclosedString: boolean;
} {
  const strings: ScannedCssString[] = [];
  let hasUnclosedString = false;
  let i = 0;
  const n = css.length;

  while (i < n) {
    const ch = css[i];
    if (ch === '\\') {
      if (i + 1 < n) {
        i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      const contentStart = i;
      let closed = false;
      while (i < n) {
        const c = css[i];
        if (c === '\\') {
          if (i + 1 >= n) {
            hasUnclosedString = true;
            i += 1;
            break;
          }
          i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
          continue;
        }
        if (c === '\n' || c === '\r' || c === '\f') {
          hasUnclosedString = true;
          strings.push({ value: css.slice(contentStart, i), start, end: i });
          i += 1;
          closed = true;
          break;
        }
        if (c === quote) {
          strings.push({ value: css.slice(contentStart, i), start, end: i + 1 });
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        hasUnclosedString = true;
        strings.push({ value: css.slice(contentStart, i), start, end: i });
      }
      continue;
    }
    i += 1;
  }

  return { strings, hasUnclosedString };
}

function decodeCssEscapesToFixedPoint(input: string): string | null {
  let cur = input;
  for (let pass = 0; pass < MAX_CSS_SANITIZE_PASSES; pass++) {
    const next = decodeCssEscapes(cur, false);
    if (next === cur) return cur;
    cur = next;
  }
  return null;
}

function sanitizeCssOnce(rawCss: string, opts?: CssSanitizeOptions): string {
  // 1. Strip comments and decode escapes outside strings so obfuscated constructs cannot evade rules.
  let css = normalizeCssOutsideStrings(rawCss);

  // 2. Neutralize closing </style> breakout attempts without empty-string deletion concatenation.
  const preNeutralized = neutralizeStyleCloseTags(css);
  if (preNeutralized.cleared) return '';
  css = preNeutralized.css;

  // 3. Remove all @import rules (optionally preserving already-rewritten local hash CSS imports)
  css = stripAtImportRules(css, Boolean(opts?.allowRewrittenLocalImports));

  // 4. Neutralize legacy active CSS features: expression(...), behavior:..., -moz-binding:..., -webkit-binding:...
  css = rewriteCssFunctionCalls(css, EXPRESSION_FN_RE, () => 'none');
  css = stripLegacyActiveCssDeclarations(css);

  // 5. Filter all url(...) and src(...) calls through strict URL allowlist
  css = rewriteCssFunctionCalls(css, URL_FN_RE, (fnName, inner) => {
    const trimmed = inner.trim();
    if (!isSafeCssUrlTarget(trimmed, opts)) {
      return 'none';
    }
    const quoted =
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"));
    const unwrapped = quoted ? trimmed.slice(1, -1) : trimmed;
    const decodedTarget = decodeCssEscapesToFixedPoint(unwrapped);
    if (decodedTarget === null) {
      return 'none';
    }
    const normalizedTarget = decodedTarget.trim();
    if (!isSafeCssUrlTarget(normalizedTarget, opts) || /[<>\\]/.test(normalizedTarget)) {
      return 'none';
    }
    if (!quoted && /^[#a-zA-Z0-9_./+-]+(?:\?[a-zA-Z0-9_=&%.-]+)?$/.test(normalizedTarget)) {
      return `${fnName.toLowerCase()}(${normalizedTarget})`;
    }
    const safeQuoted = normalizedTarget.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `${fnName.toLowerCase()}("${safeQuoted}")`;
  });

  // 6. Filter image-set(...) / -webkit-image-set(...) bare string URLs (Chromium supports image-set("https://..." 1x))
  css = rewriteCssFunctionCalls(css, IMAGE_SET_FN_RE, (_fn, inner, full) => {
    const scanned = scanCssStringLiterals(inner);
    if (scanned.hasUnclosedString) {
      return 'none';
    }
    for (const sm of scanned.strings) {
      // Skip MIME type strings inside type("image/png")
      const before = inner.slice(0, sm.start);
      if (IMAGE_SET_TYPE_FN_PREFIX_RE.test(before)) continue;
      if (!isSafeCssUrlTarget(sm.value, opts)) {
        return 'none';
      }
    }
    return full;
  });

  // 7. Re-check </style> after rule rewrites so removed rules can never expose a closing tag.
  const postNeutralized = neutralizeStyleCloseTags(css);
  if (postNeutralized.cleared) return '';
  return postNeutralized.css;
}

/**
 * Sanitize a CSS stylesheet or `<style>` block. Runs to fixed point (up to MAX_CSS_SANITIZE_PASSES)
 * and fails closed to `''` if convergence is not reached or any `</style` sequence remains.
 */
export function sanitizeStyleSheetCss(rawCss: string, opts?: CssSanitizeOptions): string {
  if (!rawCss) return '';
  let current = String(rawCss);
  let converged = false;
  for (let pass = 0; pass < MAX_CSS_SANITIZE_PASSES; pass++) {
    const next = sanitizeCssOnce(current, opts);
    if (next === current) {
      converged = true;
      break;
    }
    current = next;
  }
  if (!converged || STYLE_CLOSE_RE.test(current)) {
    return '';
  }
  return current;
}

/**
 * Extract all raw target strings referenced by `url(...)`, `src(...)`, and `image-set(...)` calls
 * in an already-normalized CSS string.
 */
export function extractCssUrlTargets(normalizedCss: string): string[] {
  const targets: string[] = [];
  rewriteCssFunctionCalls(normalizedCss, URL_FN_RE, (_fn, inner, full) => {
    targets.push(inner);
    return full;
  });
  rewriteCssFunctionCalls(normalizedCss, IMAGE_SET_FN_RE, (_fn, inner, full) => {
    const scanned = scanCssStringLiterals(inner);
    if (scanned.hasUnclosedString) {
      targets.push(UNCLOSED_CSS_STRING_SENTINEL);
    }
    for (const sm of scanned.strings) {
      const before = inner.slice(0, sm.start);
      if (IMAGE_SET_TYPE_FN_PREFIX_RE.test(before)) continue;
      targets.push(sm.value);
    }
    return full;
  });
  return targets;
}

/**
 * Check whether an inline HTML or SVG `style="..."` attribute value contains dangerous CSS
 * constructs (comments/escapes stripped and decoded to fixed point) or disallowed `url(...)` targets.
 */
export function isDangerousInlineCssStyle(rawStyle: string, opts?: CssSanitizeOptions): boolean {
  if (!rawStyle) return false;
  const raw = String(rawStyle);
  if (STYLE_CLOSE_RE.test(raw)) return true;

  // Normalize iteratively to fixed point; fail closed if nested escapes/comments do not converge.
  let normalized = raw;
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
    return true;
  }

  const compactOutside = stripCssStringLiterals(normalized)
    .replace(/[\u0000-\u0020\u007f]+/g, '')
    .toLowerCase();

  if (
    /(?:javascript|vbscript):|expression\(|-moz-binding|-webkit-binding|behavior:|@import|<\/style|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/javascript|application\/javascript|text\/xml|application\/xml)/i.test(
      compactOutside,
    )
  ) {
    return true;
  }

  // Validate every url(...) / src(...) / image-set(...) reference inside the inline style
  for (const target of extractCssUrlTargets(normalized)) {
    if (!isSafeCssUrlTarget(target, opts)) {
      return true;
    }
  }
  return false;
}
