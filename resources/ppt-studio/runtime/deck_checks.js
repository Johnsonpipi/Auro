// Browser-side layout checks for a deck. render.mjs evaluates this file inside
// the page (print media, every slide laid out at authored size) as
//   (<this file>)(opts)
// so the file must stay ONE function expression with no imports.
//
// Returns { total, problems[], warnings[], texts[] }.
//   problems  -> fatal (render.mjs exits 2)
//   warnings  -> printed, not fatal
//   texts     -> every visible text run per slide (render.mjs compares them
//                with the layout library to find leftover sample wording)
(opts) => {
  opts = opts || {};
  const ARROW_ONE = /^[→←↑↓›»▶▸►▼▲◀➜➔⟶⇢⇒]$/;
  const ARROW_IN = /[→←↑↓›»➜➔⟶⇢⇒]/;
  const DIR = {
    '→': 'right', '➜': 'right', '➔': 'right', '⟶': 'right', '⇢': 'right', '⇒': 'right', '›': 'right', '»': 'right',
    '▶': 'right', '▸': 'right', '►': 'right', '←': 'left', '◀': 'left', '↑': 'up', '▲': 'up', '↓': 'down', '▼': 'down',
  };
  const slides = [...document.querySelectorAll('deck-stage > section')].filter(s => !s.hasAttribute('data-deck-skip'));
  const out = { total: slides.length, problems: [], warnings: [], texts: [] };
  const range = document.createRange();
  const clean = t => (t || '').trim().replace(/\s+/g, ' ');
  const snip = (t, n = 40) => clean(t).slice(0, n);
  const clear = c => !c || c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c);
  const isBox = cs => {
    if (cs.display === 'inline' || cs.display === 'contents') return false;
    if (!clear(cs.backgroundColor) || cs.backgroundImage !== 'none') return true;
    return ['Top', 'Right', 'Bottom', 'Left'].some(k => parseFloat(cs['border' + k + 'Width']) > 0 && cs['border' + k + 'Style'] !== 'none' && !clear(cs['border' + k + 'Color']));
  };
  const triDir = cs => {
    if (parseFloat(cs.width) !== 0 || parseFloat(cs.height) !== 0) return null;
    const vis = ['Top', 'Right', 'Bottom', 'Left'].filter(k => parseFloat(cs['border' + k + 'Width']) > 0 && !clear(cs['border' + k + 'Color']));
    return vis.length === 1 ? { Left: 'right', Right: 'left', Top: 'down', Bottom: 'up' }[vis[0]] : null;
  };
  // split a block's text into visual lines: [[{c, top}...], ...]
  const linesOf = (block) => {
    const lines = [];
    const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = w.nextNode())) {
      const raw = t.nodeValue || '';
      for (let k = 0; k < raw.length; k++) {
        if (/\s/.test(raw[k])) continue;
        range.setStart(t, k); range.setEnd(t, k + 1);
        const rc = range.getBoundingClientRect();
        if (rc.width === 0 && rc.height === 0) continue;
        const prev = lines[lines.length - 1];
        if (!prev || Math.abs(rc.top - prev[0].top) > Math.max(8, rc.height * 0.45)) lines.push([{ c: raw[k], top: rc.top }]);
        else prev.push({ c: raw[k], top: rc.top });
      }
    }
    return lines;
  };
  const pageNums = [];
  const onlySet = Array.isArray(opts.onlyVisibleSlides) && opts.onlyVisibleSlides.length
    ? new Set(opts.onlyVisibleSlides.map(n => Math.round(Number(n))).filter(n => n >= 1))
    : null;

  const parseRgb = (c) => {
    if (!c || c === 'transparent') return null;
    const m = c.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    const a = m[4] === undefined ? 1 : parseFloat(m[4]);
    return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a };
  };
  const relLum = ({ r, g, b }) => {
    const ch = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const contrastRatio = (c1, c2) => {
    const l1 = relLum(c1), l2 = relLum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const effectiveBg = (el, slideEl) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null; // skip gradient/photo backgrounds
      const rgb = parseRgb(cs.backgroundColor);
      if (rgb && rgb.a >= 0.85) return rgb;
      if (cur === slideEl) break;
      cur = cur.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };

  slides.forEach((s, i) => {
    const slide = i + 1;
    if (onlySet && !onlySet.has(slide)) return;
    const sr = s.getBoundingClientRect();
    const label = s.getAttribute('data-label') || '';
    const seen = new Set();
    const add = (list, why, text) => {
      const txt = snip(text);
      const key = why.replace(/\d+px/, '') + '|' + txt;
      if (seen.has(key)) return;
      seen.add(key); list.push({ slide, label, why, text: txt });
    };
    const problem = (why, text) => add(out.problems, why, text);
    const warn = (why, text) => add(out.warnings, why, text);

    // ---- 1. element boxes: outside slide / clipped / cut off / orphan wrap / contrast / overlap ----
    const textBoxes = [];
    for (const el of s.querySelectorAll('*')) {
      const textNodes = [...el.childNodes].filter(n => n.nodeType === 3 && n.textContent.trim());
      if (!textNodes.length) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const opacity = parseFloat(cs.opacity);
      if (!(opacity < 0.25) && !el.closest('svg, script, style, template') && clean(el.textContent).length >= 2) {
        textBoxes.push({ el, r, text: clean(el.textContent) });
      }
      let why = null;
      if (r.left < sr.left - 1 || r.right > sr.right + 1 || r.top < sr.top - 1 || r.bottom > sr.bottom + 1) why = 'outside slide';
      else if (el.scrollWidth > el.clientWidth + 2 && cs.overflowX !== 'visible') why = 'clipped horizontally';
      else if (el.scrollHeight > el.clientHeight + 2 && cs.overflowY !== 'visible') why = 'clipped vertically';
      else {
        // Walk ALL ancestors up to slide root so outer overflow:hidden containers are also checked!
        let p = el.parentElement;
        while (p && p !== s) {
          const pcs = getComputedStyle(p);
          if (pcs.overflowX !== 'visible' || pcs.overflowY !== 'visible') {
            const pr = p.getBoundingClientRect();
            if (pr.width > 0 && pr.height > 0 && (r.bottom > pr.bottom + 2 || r.right > pr.right + 2 || r.top < pr.top - 2 || r.left < pr.left - 2)) {
              why = 'cut off by container';
              break;
            }
          }
          p = p.parentElement;
        }
      }
      // WCAG contrast sanity warning (skip very low opacity watermarks or gradient backgrounds)
      if (!why && !(opacity < 0.35) && !el.closest('svg, script, style, template')) {
        const fg = parseRgb(cs.color);
        const bg = fg ? effectiveBg(el, s) : null;
        if (fg && bg && fg.a >= 0.7) {
          const ratio = contrastRatio(fg, bg);
          const fs = parseFloat(cs.fontSize) || 20;
          const minRatio = fs >= 28 ? 2.2 : 3.0;
          if (ratio < minRatio && clean(el.textContent).length >= 2) {
            warn(`low text contrast (${ratio.toFixed(1)}:1)`, el.textContent);
          }
        }
      }
      // short heading/label (4-10 CJK chars) whose last line holds a single character
      if (!why && parseFloat(cs.fontSize) >= (opts.orphanMinFont || 18) && !(cs.writingMode && cs.writingMode.startsWith('vertical')) && !el.querySelector('br')) {
        const isInlineTextUnit = (node) => [...node.children].every(c => {
          const tag = c.tagName.toLowerCase();
          if (tag === 'svg' || tag === 'img') return true;
          return getComputedStyle(c).display === 'inline' && isInlineTextUnit(c);
        });
        const parentIsInlineUnit = el.parentElement && el.parentElement !== s && cs.display === 'inline' && isInlineTextUnit(el.parentElement);
        if (!parentIsInlineUnit && isInlineTextUnit(el)) {
          const trimmed = el.textContent.trim().replace(/\s+/g, '');
          const cjkCount = (trimmed.match(/[一-鿿]/g) || []).length;
          if (cjkCount >= 4 && cjkCount <= 10 && trimmed.length <= 16) {
            const lines = linesOf(el);
            if (lines.length >= 2 && lines[lines.length - 1].length === 1) why = `orphan 1-char wrap ('${lines[lines.length - 1][0].c}')`;
          }
        }
      }
      if (why) problem(why, el.textContent);
    }

    // ---- 1b. sibling text-block overlap detection ----
    const branchPosFlags = (node, other) => {
      let abs = false;
      let transformed = false;
      let cur = node;
      while (cur && cur !== s && !cur.contains(other)) {
        const curCs = getComputedStyle(cur);
        if (curCs.position === 'absolute') abs = true;
        if (curCs.transform && curCs.transform !== 'none') transformed = true;
        if (abs && transformed) break;
        cur = cur.parentElement;
      }
      return { abs, transformed };
    };
    for (let a = 0; a < textBoxes.length; a++) {
      const ba = textBoxes[a];
      for (let b = a + 1; b < textBoxes.length; b++) {
        const bb = textBoxes[b];
        if (ba.el.contains(bb.el) || bb.el.contains(ba.el)) continue;
        const ox = Math.min(ba.r.right, bb.r.right) - Math.max(ba.r.left, bb.r.left);
        const oy = Math.min(ba.r.bottom, bb.r.bottom) - Math.max(ba.r.top, bb.r.top);
        if (ox <= 6 || oy <= 6) continue;
        const fa = branchPosFlags(ba.el, bb.el);
        const fb = branchPosFlags(bb.el, ba.el);
        const isTransformed = fa.transformed || fb.transformed;
        const isAbsolute = fa.abs || fb.abs;
        const minOverlapPx = isTransformed ? 6 : 10;
        const minRatio = isTransformed ? 0.15 : 0.35;
        if (ox > minOverlapPx && oy > minOverlapPx) {
          const inter = ox * oy;
          const minArea = Math.min(ba.r.width * ba.r.height, bb.r.width * bb.r.height);
          if (minArea > 0 && inter / minArea > minRatio) {
            const detail = `${snip(ba.text, 18)} ∩ ${snip(bb.text, 18)}`;
            if (isAbsolute || isTransformed) problem('overlapping text blocks', detail);
            else warn('overlapping text blocks', detail);
          }
        }
      }
    }

    // ---- 2. text runs: overflowing their own box, page numbers, inline arrows ----
    const slideTexts = [];
    const arrowBlocks = new Set();
    const tw = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
    let tn;
    while ((tn = tw.nextNode())) {
      const raw = tn.nodeValue || '';
      if (!raw.trim()) continue;
      const pe = tn.parentElement;
      if (!pe || pe.closest('svg, script, style, template')) continue;
      const cs = getComputedStyle(pe);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      range.selectNodeContents(tn);
      const rects = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 1);
      if (!rects.length) continue;
      slideTexts.push(clean(raw));
      const u = rects.reduce((a, r) => ({ l: Math.min(a.l, r.left), t: Math.min(a.t, r.top), r: Math.max(a.r, r.right), b: Math.max(a.b, r.bottom) }), { l: 1e9, t: 1e9, r: -1e9, b: -1e9 });
      const fs = parseFloat(cs.fontSize);

      // page-number candidates: explicit [data-studio-role="page-num|page-fraction"] anywhere,
      // or bare "07" / "07 / 20" in the footer band or the top-right corner
      const pm = clean(raw).match(/^(\d{1,3})(?:\s*\/\s*(\d{1,3}))?$/);
      if (pm && fs <= 130) {
        const inPageTotal = Boolean(pe.closest('[data-studio-role="page-total"]'));
        if (inPageTotal) {
          const declaredTotal = Number(pm[1]);
          if (declaredTotal !== slides.length) {
            problem(`page total shows ${declaredTotal} but the deck has ${slides.length} slides`, clean(raw));
          }
        } else {
          const explicitRoleEl = pe.closest('[data-studio-role="page-num"], [data-studio-role="page-fraction"]');
          const explicitRole = explicitRoleEl ? explicitRoleEl.getAttribute('data-studio-role') : null;
          // When a page-fraction wrapper wraps separate child page-num / page-total spans,
          // only treat direct page-num or self-contained page-fraction text as an explicit candidate.
          const isExplicit = Boolean(
            explicitRole === 'page-num' ||
              (explicitRole === 'page-fraction' &&
                !explicitRoleEl.querySelector('[data-studio-role="page-num"], [data-studio-role="page-total"]')),
          );
          const foot = sr.bottom - u.b < sr.height * 0.1 && u.t - sr.top > sr.height * 0.8;
          const topRight = u.l - sr.left > sr.width * 0.78 && u.t - sr.top < sr.height * 0.19;
          if (isExplicit || foot || topRight) {
            const zone = foot ? 'foot' : topRight ? 'top' : (u.t - sr.top < sr.height * 0.5 ? 'top' : 'foot');
            pageNums.push({
              slide,
              label,
              n: Number(pm[1]),
              total: pm[2] ? Number(pm[2]) : null,
              sig: zone + (fs >= 60 ? ':big' : ':small') + (pm[2] ? ':frac' : ''),
              text: clean(raw),
              explicit: isExplicit,
            });
          }
        }
      }

      // text sticking out of a visible box (card, chip, bar, fixed-height row) that contains it
      if (fs <= 120) {
        let p = pe;
        while (p && p !== s) {
          const pcs = getComputedStyle(p);
          if (isBox(pcs)) {
            const pr = p.getBoundingClientRect();
            if (pr.width > 0 && pr.height > 0) {
              const by = Math.max(u.b - pr.bottom, u.r - pr.right, pr.top - u.t, pr.left - u.l);
              if (by > 3) { problem(`text overflows its box by ${Math.round(by)}px`, raw); break; }
            }
          }
          // an absolutely positioned element is allowed to sit outside its ancestors
          if (pcs.position === 'absolute' || pcs.position === 'fixed') break;
          p = p.parentElement;
        }
      }

      if (ARROW_IN.test(raw) && !(cs.writingMode && cs.writingMode.startsWith('vertical'))) {
        let b = pe;
        while (b && b !== s && getComputedStyle(b).display.startsWith('inline')) b = b.parentElement;
        if (b && b !== s) arrowBlocks.add(b);
      }
    }
    out.texts.push({ slide, label, texts: slideTexts });

    // ---- 3a. arrows inside running text: a wrapped line must not start or end with one ----
    for (const b of arrowBlocks) {
      const lines = linesOf(b);
      if (lines.length < 2) continue;
      lines.forEach((L, li) => {
        if (li > 0 && ARROW_IN.test(L[0].c)) problem(`line ${li + 1} starts with arrow '${L[0].c}' (text wrapped)`, b.textContent);
        else if (li < lines.length - 1 && ARROW_IN.test(L[L.length - 1].c)) problem(`line ${li + 1} ends with arrow '${L[L.length - 1].c}' (text wrapped)`, b.textContent);
      });
    }

    // ---- 3b. standalone arrows (CSS triangles / single-glyph elements) between steps ----
    const groups = new Map(); // container -> [{item, dir}]
    for (const el of s.querySelectorAll('*')) {
      if (el.closest('svg')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const glyph = el.children.length === 0 ? el.textContent.trim() : '';
      const dir = glyph ? (ARROW_ONE.test(glyph) ? DIR[glyph] : null) : triDir(cs);
      if (!dir) continue;
      // the arrow "item" is the outermost wrapper that holds nothing but the arrow
      let item = el;
      while (item.parentElement && item.parentElement !== s && item.parentElement.children.length === 1 && item.parentElement.textContent.trim() === glyph) item = item.parentElement;
      const cont = item.parentElement;
      if (!cont || cont === s) continue;
      const ccs = getComputedStyle(cont);
      if (!/flex|grid/.test(ccs.display)) continue; // inline arrow inside a sentence: handled in 3a
      if ([...cont.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim())) continue;
      const pos = getComputedStyle(item).position;
      if (pos === 'absolute' || pos === 'fixed') continue;
      const axis = ccs.display.includes('grid')
        ? (ccs.gridTemplateColumns.split(' ').length > 1 ? 'row' : 'column')
        : (ccs.flexDirection.startsWith('column') ? 'column' : 'row');
      if ((dir === 'left' || dir === 'right' ? 'row' : 'column') !== axis) continue; // e.g. ↑ label ↑ in a row: decoration, not a connector
      if (!groups.has(cont)) groups.set(cont, { axis, arrows: [] });
      groups.get(cont).arrows.push(item);
    }
    for (const [cont, g] of groups) {
      const kids = [...cont.children].filter(c => { const k = getComputedStyle(c); return k.display !== 'none' && k.position !== 'absolute' && k.position !== 'fixed'; });
      const isArrow = c => g.arrows.includes(c);
      const isCard = el => !!el.textContent.trim() && [el, ...el.querySelectorAll('*')].some(x => isBox(getComputedStyle(x)));
      const stepText = (idx, step) => { for (let k = idx + step; k >= 0 && k < kids.length; k += step) if (!isArrow(kids[k]) && kids[k].textContent.trim()) return kids[k].textContent; return cont.textContent; };
      g.arrows.forEach((a) => {
        const idx = kids.indexOf(a);
        if (idx < 0) return;
        const prev = kids[idx - 1], next = kids[idx + 1];
        if (next && isArrow(next)) { problem('two arrows side by side (a step between them is missing)', 'after: ' + stepText(idx, -1)); return; }
        if (prev && isArrow(prev)) return; // already reported from the first of the pair
        if (!prev || !next) {
          if (kids.length < 2) return; // an arrow alone in its box is an icon, not a connector
          // "A → B" with one side deleted looks exactly like a decorative trailing arrow, so a lone arrow only warns
          const why = !prev ? 'dangling arrow at the start of a step row (no step before it)' : 'dangling arrow at the end of a step row (no step after it)';
          const what = (!prev ? 'before: ' : 'after: ') + stepText(idx, !prev ? 1 : -1);
          if (g.arrows.length >= 2) problem(why, what);
          // lone arrow: only when what is left beside it is a card (text inside a background / border).
          // A ruler line or a plain label next to the arrow ("逐级下钻 ↓") is decoration.
          else if (isCard(prev || next)) warn(why + ' — if one side of "A → B" was deleted, delete the arrow too', what);
          return;
        }
        if (g.axis === 'row' && prev && next) {
          const pr = prev.getBoundingClientRect(), nr = next.getBoundingClientRect(), ar = a.getBoundingClientRect();
          const overlap = (x, y) => Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
          if (overlap(pr, nr) < 2 || overlap(ar, pr) < 2 || overlap(ar, nr) < 2) problem('arrow separated from its steps by a line wrap (row no longer fits)', 'after: ' + stepText(idx, -1));
        }
      });
    }

    // ---- 4. images ----
    for (const slot of s.querySelectorAll('image-slot')) {
      const id = slot.getAttribute('id') || '(no id)';
      const src = (slot.getAttribute('src') || '').trim();
      const box = slot.getBoundingClientRect();
      if (!src) {
        // data-source="user": a real product screenshot / event or customer photo. An AI picture there would pass as evidence.
        const real = slot.getAttribute('data-source') === 'user' || !slot.getAttribute('data-prompt');
        warn('image slot is empty, a grey placeholder will be exported (' + (real ? 'needs a real screenshot/photo from the user — ask for it, do not generate it' : '可在顶部或画布配图工具栏按需生成或上传图片') + ')', id);
        continue;
      }
      const isVideoSlot =
        (slot.getAttribute('media') || '').toLowerCase() === 'video' ||
        /\.(?:mp4|m4v|webm|mov)(?:[?#].*)?$/i.test(src);
      if (isVideoSlot) {
        const video = slot.shadowRoot && slot.shadowRoot.querySelector('video');
        if (!video || (!video.getAttribute('src') && !video.currentSrc)) {
          problem('video failed to load', id + ' ← ' + src);
        }
        continue;
      }
      const img = slot.shadowRoot && [...slot.shadowRoot.querySelectorAll('img')].find(im => im.naturalWidth > 0);
      if (!img) { problem('image failed to load', id + ' ← ' + src); continue; }
      const fit = slot.getAttribute('fit') || 'cover';
      if (fit === 'cover' && box.width > 0 && box.height > 0) {
        const ir = img.naturalWidth / img.naturalHeight, br = box.width / box.height;
        const kept = Math.min(ir, br) / Math.max(ir, br);
        if (kept < (opts.minKept || 0.6)) warn(`image cropped by ${Math.round((1 - kept) * 100)}% (image ${ir.toFixed(2)}:1 in a ${br.toFixed(2)}:1 slot)`, id);
      }
    }
    for (const img of s.querySelectorAll('img')) {
      if (img.getAttribute('src') && img.naturalWidth === 0) problem('image failed to load', img.getAttribute('src'));
    }
  });

  // ---- 5. page numbers: must equal the slide's position; "NN / TOTAL" must equal the slide count ----
  const explicitBySlide = new Map();
  for (const p of pageNums) {
    if (!p.explicit) continue;
    const prev = explicitBySlide.get(p.slide);
    if (!prev || (p.total !== null && prev.total === null) || (prev.n !== p.slide && p.n === p.slide)) {
      explicitBySlide.set(p.slide, p);
    }
  }
  const sigCount = {};
  pageNums.forEach(p => { sigCount[p.sig] = (sigCount[p.sig] || 0) + 1; });
  const mainSig = Object.keys(sigCount).sort((a, b) => sigCount[b] - sigCount[a])[0];
  const bySlide = new Map(explicitBySlide);
  if (mainSig && sigCount[mainSig] >= Math.min(3, slides.length)) {
    const zone = mainSig.split(':')[0];
    for (const p of pageNums) {
      if (explicitBySlide.has(p.slide)) continue;
      if (p.sig.split(':')[0] !== zone) continue;
      const prev = bySlide.get(p.slide);
      if (!prev) {
        bySlide.set(p.slide, p);
      } else if (prev.n === p.slide && p.n !== p.slide) {
        // Never let a later decorative/column badge (e.g. "03") overwrite an already-valid page number ("04")
        continue;
      } else if (
        (p.sig === mainSig && prev.sig !== mainSig) ||
        (prev.n !== p.slide && p.n === p.slide && (p.sig === mainSig || prev.sig !== mainSig))
      ) {
        bySlide.set(p.slide, p);
      }
    }
  }
  for (const p of bySlide.values()) {
    if (p.n !== p.slide) out.problems.push({ slide: p.slide, label: p.label, why: `page number shows ${p.n} but this is slide ${p.slide}`, text: p.text });
    else if (p.total !== null && p.total !== slides.length) out.problems.push({ slide: p.slide, label: p.label, why: `page total shows ${p.total} but the deck has ${slides.length} slides`, text: p.text });
  }

  // ---- 6. fonts: is the first declared family really available? ----
  if (slides.length) {
    const fam = getComputedStyle(slides[0]).fontFamily.split(',')[0].trim().replace(/^["']|["']$/g, '');
    if (fam && !/^(serif|sans-serif|monospace|system-ui|ui-sans-serif|-apple-system|BlinkMacSystemFont)$/i.test(fam)) {
      const probe = document.createElement('span');
      probe.textContent = '方案汇报永远的字体ABCgjw0123';
      probe.style.cssText = 'position:absolute;left:-9999px;top:0;font-size:72px;white-space:nowrap;visibility:hidden';
      document.body.appendChild(probe);
      const width = f => { probe.style.fontFamily = f; return probe.getBoundingClientRect().width; };
      const missing = ['monospace', 'serif'].every(g => Math.abs(width(`"${fam}", ${g}`) - width(g)) < 0.5);
      probe.remove();
      if (missing) out.warnings.push({ slide: 0, label: 'deck', why: 'font not available, a fallback font was used (install it or go online, then re-render)', text: fam });
    }
  }

  out.problems.sort((a, b) => a.slide - b.slide);
  return out;
}
