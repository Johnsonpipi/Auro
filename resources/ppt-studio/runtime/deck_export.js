// Display-list extractor for the PPTX export (render.mjs --pptx).
// Evaluated in the page by render.mjs:  (<this file>)(opts)  — keep it a single async function expression.
// Runs in print media, where every slide is laid out at its authored 1920x1080, after fonts and images loaded.
//
// For every slide it walks the rendered DOM in paint order and returns what PowerPoint can hold natively:
//   rect   box with fill / gradient / outline / radius / shadow, CSS triangles
//   line   a single-side border
//   text   one text box per run of inline text, with the line breaks Chrome chose and the baseline it used
//   pic    <img>, <image-slot>, url() backgrounds — placed box + crop fractions of the untouched source file
//   path   an inline SVG made of plain paths and basic shapes with solid paint: one freeform per element (elements
//          with the same stroke share one), several of them wrapped in a `group`
//   patch  anything else (other inline SVG, layered / repeating backgrounds, empty image slots, rotated elements):
//          render.mjs screenshots just that element on a transparent background and places it as a picture
// Coordinates are CSS px relative to the slide's top-left corner.
async (opts) => {
  // PowerPoint's "exactly" line spacing (pptx_writer.mjs TEXT_MODEL): the baseline sits A * L below the top of a line
  // slot of height L — except when L is tighter than TIGHT * font size, where it sits L - descent * size if that is lower.
  const TM = opts.textModel || {}; const A = TM.a ?? 0.75, TIGHT = TM.tight ?? 1.24, BX = TM.biasX ?? 0, BY = TM.biasY ?? 0, DESC = TM.descent || {};
  const slotBase = (L, S, font) => { const d = font in DESC ? DESC[font] : DESC['*']; return d != null && L < TIGHT * S ? Math.max(A * L, L - d * S) : A * L; };
  const slides = [...document.querySelectorAll('deck-stage > section')].filter(s => !s.hasAttribute('data-deck-skip'));
  const out = { slides: [], patches: [], notes: {}, warnings: [] };
  let slideNo = 0;
  const note = (k) => { (out.notes[k] = out.notes[k] || []).push(slideNo); };
  let patchSeq = 0;
  const range = document.createRange();

  // ---------- small helpers ----------
  const COLOR_RE = /rgba?\([^)]*\)|color\([^)]*\)/;
  const parseColor = (str) => {
    if (!str) return null;
    let m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/.exec(str);
    let rgb, a = 1;
    if (m) { rgb = [m[1], m[2], m[3]].map(Number); if (m[4] != null) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]); }
    else if ((m = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(str))) { rgb = [m[1], m[2], m[3]].map(v => Number(v) * 255); if (m[4] != null) a = parseFloat(m[4]); }
    else return null;
    return { c: rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase(), a };
  };
  const inter = (a, b) => { if (!a || !b) return null; const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h); return x2 - x > 0.01 && y2 - y > 0.01 ? { x, y, w: x2 - x, h: y2 - y } : null; };
  const splitTop = (s) => { const parts = []; let depth = 0, cur = ''; for (const ch of s) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch; } if (cur.trim()) parts.push(cur.trim()); return parts; };
  const styleCache = new WeakMap();
  const CS = el => { let c = styleCache.get(el); if (!c) { c = getComputedStyle(el); styleCache.set(el, c); } return c; };
  const cv = document.createElement('canvas').getContext('2d'); const ascCache = new Map();
  const ascentOf = cs => { const key = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`; if (!ascCache.has(key)) { cv.font = key; ascCache.set(key, cv.measureText('Hx国').fontBoundingBoxAscent); } return ascCache.get(key); };
  const nomCache = new Map(); // advance of a lone character, without letter-spacing
  const nominal = (cs, ch) => { const key = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`; const k2 = key + '|' + ch; if (!nomCache.has(k2)) { cv.font = key; nomCache.set(k2, cv.measureText(ch).width); } return nomCache.get(k2); };
  const GENERIC = /^(sans-serif|serif|monospace|system-ui|ui-sans-serif|ui-serif|ui-monospace|-apple-system|BlinkMacSystemFont|cursive|fantasy)$/i;
  // Which family of a font-family list really draws a character: a web font only covers the unicode-ranges of its
  // loaded files (Google's Noto Sans SC has no "—", Chrome takes it from the next family), a local one must be installed.
  const webFaces = new Map();
  for (const f of document.fonts) {
    if (f.status !== 'loaded') continue;
    const fam = f.family.replace(/^["']|["']$/g, ''); if (!webFaces.has(fam)) webFaces.set(fam, []);
    for (const part of (f.unicodeRange || 'U+0-10FFFF').split(',')) { const m = /U\+([0-9A-F?]+)(?:-([0-9A-F]+))?/i.exec(part); if (m) webFaces.get(fam).push([parseInt(m[1].replace(/\?/g, '0'), 16), parseInt(m[2] || m[1].replace(/\?/g, 'F'), 16)]); }
  }
  const localCache = new Map();
  const isInstalled = fam => { if (!localCache.has(fam)) { const w = f => { cv.font = `72px ${f}`; return cv.measureText('mmmmmmmmlli国永').width; }; localCache.set(fam, w(`"${fam}", monospace`) !== w('monospace') || w(`"${fam}", serif`) !== w('serif')); } return localCache.get(fam); };
  const famCache = new Map();
  const fontFor = (ff, cp) => {
    let lists = famCache.get(ff); if (!lists) { lists = splitTop(ff).map(f => f.replace(/^["']|["']$/g, '')); famCache.set(ff, lists); }
    for (const fam of lists) {
      if (GENERIC.test(fam)) break;
      const faces = webFaces.get(fam);
      if (faces ? faces.some(([a, b]) => cp >= a && cp <= b) : isInstalled(fam)) return fam;
    }
    return opts.fallbackFont || 'PingFang SC';
  };
  const fileKind = url => { const m = /^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp|svg(?:\+xml)?)[;,]/i.exec(url); if (m) return m[1].toLowerCase().replace(/\+xml$/, ''); const e = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.exec(url.split(/[?#]/)[0]); return /^(?:file|studio):/i.test(url) && e ? e[1].toLowerCase() : null; };
  const isReplaced = n => n.tagName === 'IMG' || n.tagName === 'IMAGE-SLOT' || n instanceof SVGElement || /^(CANVAS|VIDEO|IFRAME|OBJECT|EMBED)$/.test(n.tagName);

  // natural sizes of url() backgrounds
  const natural = new Map();
  { const urls = new Set();
    for (const s of slides) for (const el of [s, ...s.querySelectorAll('*')]) for (const m of CS(el).backgroundImage.matchAll(/url\("?([^")]+)"?\)/g)) urls.add(m[1]);
    await Promise.all([...urls].map(u => {
      let timer;
      return Promise.race([
        new Promise(res => {
          const im = new Image();
          im.onload = () => { clearTimeout(timer); natural.set(u, { w: im.naturalWidth, h: im.naturalHeight }); res(); };
          im.onerror = () => { clearTimeout(timer); res(); };
          im.src = u;
        }),
        new Promise(res => { timer = setTimeout(res, 4000); }),
      ]);
    })); }

  const parseRadius = (cs, w, h) => {
    const one = v => { const p = v.split(' ')[0]; return p.endsWith('%') ? parseFloat(p) / 100 * w : parseFloat(p) || 0; };
    const r = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map(one).map(v => Math.min(v, Math.min(w, h) / 2));
    return { max: Math.max(...r), uniform: r.every(v => Math.abs(v - r[0]) < 0.5) };
  };
  const geomFor = (rad, w, h) => {
    if (!rad || rad.max < 0.5) return { geom: 'rect' };
    if (rad.max >= Math.min(w, h) / 2 - 0.5 && Math.abs(w - h) < 1) return { geom: 'ellipse' };
    return { geom: 'roundRect', adj: Math.min(50000, rad.max / Math.min(w, h) * 100000) };
  };
  const parseShadow = (str) => {
    if (!str || str === 'none') return null;
    const first = splitTop(str).find(s => !/inset/.test(s)); if (!first) return null;
    const col = parseColor(first); const nums = first.replace(COLOR_RE, '').match(/-?[\d.]+px/g);
    if (!col || col.a <= 0 || !nums || nums.length < 3) return null;
    const [dx, dy, blur, spread = 0] = nums.map(parseFloat);
    return { dx, dy, blur, spread, c: col.c, a: col.a };
  };
  const shadowGrow = cs => { const sh = parseShadow(cs.boxShadow); return sh ? sh.blur + sh.spread + Math.abs(sh.dx) + Math.abs(sh.dy) : 0; };
  const covers = (a, b) => a && b && a.x <= b.x + 1 && a.y <= b.y + 1 && a.x + a.w >= b.x + b.w - 1 && a.y + a.h >= b.y + b.h - 1;
  const parseGradient = (layer, w, h) => { // -> {ang, stops:[{p,c,a}]} | null
    const m = /^linear-gradient\((.*)\)$/s.exec(layer); if (!m) return null;
    const parts = splitTop(m[1]); let ang = 180;
    if (/deg$|turn$|rad$|^to /.test(parts[0])) {
      const t = parts.shift();
      if (t.startsWith('to ')) { const d = { 'to top': 0, 'to right': 90, 'to bottom': 180, 'to left': 270 }[t]; if (d == null) return null; ang = d; }
      else if (t.endsWith('deg')) ang = parseFloat(t); else if (t.endsWith('turn')) ang = parseFloat(t) * 360; else ang = parseFloat(t) * 180 / Math.PI;
    }
    const rad = ang * Math.PI / 180; const len = Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad));
    const stops = [];
    for (const p of parts) {
      const col = parseColor(p); if (!col) return null;
      const rest = p.replace(COLOR_RE, '').trim();
      const pos = rest ? rest.split(/\s+/).map(v => v.endsWith('%') ? parseFloat(v) / 100 : v.endsWith('px') ? parseFloat(v) / (len || 1) : NaN) : [null];
      if (pos.some(v => Number.isNaN(v))) return null;
      for (const v of pos) stops.push({ p: v, c: col.c, a: col.a });
    }
    if (stops.length < 2) return null;
    if (stops[0].p == null) stops[0].p = 0; if (stops[stops.length - 1].p == null) stops[stops.length - 1].p = 1;
    for (let i = 1; i < stops.length - 1; i++) if (stops[i].p == null) { let j = i; while (stops[j].p == null) j++; const a0 = stops[i - 1].p, step = (stops[j].p - a0) / (j - i + 1); for (let k = i; k < j; k++) stops[k].p = a0 + step * (k - i + 1); }
    for (let i = 1; i < stops.length; i++) stops[i].p = Math.max(stops[i].p, stops[i - 1].p);
    // a fully transparent stop takes the hue of its neighbour, as CSS premultiplied interpolation effectively does
    stops.forEach((st, i) => { if (st.a === 0) { const nb = stops[i + 1] && stops[i + 1].a > 0 ? stops[i + 1] : stops[i - 1]; if (nb) st.c = nb.c; } });
    return { ang: ((ang % 360) + 360) % 360, stops: stops.map(st => ({ p: Math.max(0, Math.min(1, st.p)), c: st.c, a: st.a })) };
  };
  // where an image of natural size nw x nh lands inside `area` for the given object-fit / background-size and position
  const placeImage = (area, nw, nh, fit, posStr) => {
    let dw, dh;
    const contain = Math.min(area.w / nw, area.h / nh), cover = Math.max(area.w / nw, area.h / nh);
    if (fit === 'fill' || fit === '100% 100%') { dw = area.w; dh = area.h; }
    else if (fit === 'contain') { dw = nw * contain; dh = nh * contain; }
    else if (fit === 'cover') { dw = nw * cover; dh = nh * cover; }
    else if (fit === 'none' || fit === 'auto' || fit === 'auto auto') { dw = nw; dh = nh; }
    else if (fit === 'scale-down') { const k = Math.min(1, contain); dw = nw * k; dh = nh * k; }
    else { // "W H" lengths
      const [a, b = 'auto'] = fit.split(/\s+/); const len = (v, ref) => v.endsWith('%') ? parseFloat(v) / 100 * ref : v.endsWith('px') ? parseFloat(v) : null;
      dw = len(a, area.w); dh = len(b, area.h);
      if (dw == null && dh == null) return null;
      if (dw == null) dw = dh * nw / nh; if (dh == null) dh = dw * nh / nw;
    }
    const [px = '50%', py = '50%'] = (posStr || '50% 50%').split(/\s+/);
    const off = (v, free) => v.endsWith('%') ? parseFloat(v) / 100 * free : parseFloat(v) || 0;
    return { x: area.x + off(px, area.w - dw), y: area.y + off(py, area.h - dh), w: dw, h: dh };
  };

  for (const s of slides) {
    slideNo++;
    // The export window is disposable. Lift the ECharts SVG labels into the
    // existing text pipeline at their measured screen positions before painting.
    for (const svg of s.querySelectorAll('[data-plot] > svg[data-echarts]')) {
      const host = svg.parentElement;
      const origin = host.getBoundingClientRect();
      for (const text of svg.querySelectorAll('text')) {
        const box = text.getBoundingClientRect(), cs = CS(text);
        const label = document.createElement('div');
        label.setAttribute('data-chart-text', '');
        Object.assign(label.style, {
          position: 'absolute', whiteSpace: 'pre', color: cs.fill, fontFamily: cs.fontFamily,
          fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: box.height + 'px',
          left: (box.left - origin.left) + 'px', top: (box.top - origin.top) + 'px',
        });
        label.textContent = text.textContent;
        host.append(label);
        text.remove();
      }
    }
    const o = s.getBoundingClientRect();
    const slideRect = { x: 0, y: 0, w: o.width, h: o.height };
    const slide = { slideId: s.getAttribute('data-slide-id') || '', label: s.getAttribute('data-label') || '', bg: null, items: [] };
    const rel = r => ({ x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height });
    const nameOf = el => (el.id ? '#' + el.id : el.getAttribute('data-label') || (typeof el.className === 'string' && el.className.split(/\s+/)[0]) || el.tagName.toLowerCase());
    const warn = (why, text) => out.warnings.push({ slide: slideNo, label: slide.label, why, text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 60) });


    // ---- inline SVG -> freeform shapes. Icons built from paths / basic shapes with solid paint qualify; anything
    // with text, gradients, filters, masks, <use> ... returns null and is screenshotted as before.
    const arcTo = (out, x0, y0, rx, ry, deg, large, sweep, x, y) => { // SVG elliptical arc as cubic Béziers
      if (x0 === x && y0 === y) return;
      if (!rx || !ry) { out.push(['L', x, y]); return; }
      rx = Math.abs(rx); ry = Math.abs(ry); const phi = deg * Math.PI / 180, cp = Math.cos(phi), sp = Math.sin(phi);
      const dx = (x0 - x) / 2, dy = (y0 - y) / 2, x1 = cp * dx + sp * dy, y1 = -sp * dx + cp * dy;
      const lam = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry); if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
      const den = rx * rx * y1 * y1 + ry * ry * x1 * x1; const co = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - den) / den));
      const cx1 = co * rx * y1 / ry, cy1 = -co * ry * x1 / rx, cx = cp * cx1 - sp * cy1 + (x0 + x) / 2, cy = sp * cx1 + cp * cy1 + (y0 + y) / 2;
      const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
      const t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry); let dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
      if (!sweep && dt > 0) dt -= 2 * Math.PI; else if (sweep && dt < 0) dt += 2 * Math.PI;
      const n = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9)), step = dt / n, k = 4 / 3 * Math.tan(step / 4);
      const P = a => [cx + rx * Math.cos(a) * cp - ry * Math.sin(a) * sp, cy + rx * Math.cos(a) * sp + ry * Math.sin(a) * cp];
      const D = a => [-rx * Math.sin(a) * cp - ry * Math.cos(a) * sp, -rx * Math.sin(a) * sp + ry * Math.cos(a) * cp];
      for (let i = 0; i < n; i++) { const a1 = t1 + i * step, a2 = a1 + step, p1 = P(a1), p2 = i === n - 1 ? [x, y] : P(a2), d1 = D(a1), d2 = D(a2);
        out.push(['C', p1[0] + k * d1[0], p1[1] + k * d1[1], p2[0] - k * d2[0], p2[1] - k * d2[1], p2[0], p2[1]]); }
    };
    const parsePath = (d) => { // path data -> absolute M / L / C / Z
      const out = []; const n = d.length; let i = 0, x = 0, y = 0, sx = 0, sy = 0, px = 0, py = 0, pc = '', cmd = '', closed = false;
      const ws = () => { while (i < n && /[\s,]/.test(d[i])) i++; };
      const num = () => { ws(); const m = /^[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/.exec(d.slice(i, i + 40)); if (!m) throw new Error('path'); i += m[0].length; return parseFloat(m[0]); };
      const flag = () => { ws(); const c = d[i]; if (c !== '0' && c !== '1') throw new Error('path'); i++; return +c; };
      const draw = k => { if (closed) { out.push(['M', sx, sy]); closed = false; } out.push(k); };
      for (;;) {
        ws(); if (i >= n) break;
        if (/[a-zA-Z]/.test(d[i])) cmd = d[i++]; else if (!cmd) throw new Error('path');
        const C = cmd.toUpperCase(), r = cmd !== C, ox = r ? x : 0, oy = r ? y : 0;
        if (C === 'M') { x = num() + ox; y = num() + oy; sx = x; sy = y; out.push(['M', x, y]); closed = false; cmd = r ? 'l' : 'L'; }
        else if (C === 'L') { x = num() + ox; y = num() + oy; draw(['L', x, y]); }
        else if (C === 'H') { x = num() + ox; draw(['L', x, y]); }
        else if (C === 'V') { y = num() + oy; draw(['L', x, y]); }
        else if (C === 'C') { const a = [num() + ox, num() + oy, num() + ox, num() + oy, num() + ox, num() + oy]; draw(['C', ...a]); px = a[2]; py = a[3]; x = a[4]; y = a[5]; }
        else if (C === 'S') { const s1 = /[CS]/.test(pc), x1 = s1 ? 2 * x - px : x, y1 = s1 ? 2 * y - py : y; const a = [num() + ox, num() + oy, num() + ox, num() + oy]; draw(['C', x1, y1, ...a]); px = a[0]; py = a[1]; x = a[2]; y = a[3]; }
        else if (C === 'Q' || C === 'T') { let qx, qy; if (C === 'Q') { qx = num() + ox; qy = num() + oy; } else { const s1 = /[QT]/.test(pc); qx = s1 ? 2 * x - px : x; qy = s1 ? 2 * y - py : y; }
          const ex = num() + ox, ey = num() + oy; draw(['C', x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), ex + 2 / 3 * (qx - ex), ey + 2 / 3 * (qy - ey), ex, ey]); px = qx; py = qy; x = ex; y = ey; }
        else if (C === 'A') { const rx = num(), ry = num(), rot = num(), large = flag(), sweep = flag(), ex = num() + ox, ey = num() + oy; if (closed) { out.push(['M', sx, sy]); closed = false; } arcTo(out, x, y, rx, ry, rot, large, sweep, ex, ey); x = ex; y = ey; }
        else if (C === 'Z') { out.push(['Z']); x = sx; y = sy; closed = true; }
        else throw new Error('path');
        pc = C;
      }
      return out;
    };
    const svgGeometry = (n) => { // one SVG shape element -> path commands in its own user units (null: not a plain shape)
      const t = n.tagName.toLowerCase(), v = k => n[k].baseVal.value, out = [];
      if (t === 'path') return parsePath(n.getAttribute('d') || '');
      if (t === 'line') return [['M', v('x1'), v('y1')], ['L', v('x2'), v('y2')]];
      if (t === 'polyline' || t === 'polygon') { const pts = [...n.points]; if (pts.length < 2) return []; pts.forEach((p, i) => out.push([i ? 'L' : 'M', p.x, p.y])); if (t === 'polygon') out.push(['Z']); return out; }
      if (t === 'circle' || t === 'ellipse') { const cx = v('cx'), cy = v('cy'), rx = t === 'circle' ? v('r') : v('rx'), ry = t === 'circle' ? rx : v('ry'); if (!(rx > 0 && ry > 0)) return [];
        out.push(['M', cx + rx, cy]); arcTo(out, cx + rx, cy, rx, ry, 0, 0, 1, cx - rx, cy); arcTo(out, cx - rx, cy, rx, ry, 0, 0, 1, cx + rx, cy); out.push(['Z']); return out; }
      if (t === 'rect') { const x = v('x'), y = v('y'), w = v('width'), h = v('height'); if (!(w > 0 && h > 0)) return [];
        let rx = n.hasAttribute('rx') ? v('rx') : null, ry = n.hasAttribute('ry') ? v('ry') : null; if (rx == null) rx = ry || 0; if (ry == null) ry = rx; rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
        if (!(rx > 0 && ry > 0)) return [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];
        out.push(['M', x + rx, y], ['L', x + w - rx, y]); arcTo(out, x + w - rx, y, rx, ry, 0, 0, 1, x + w, y + ry); out.push(['L', x + w, y + h - ry]); arcTo(out, x + w, y + h - ry, rx, ry, 0, 0, 1, x + w - rx, y + h);
        out.push(['L', x + rx, y + h]); arcTo(out, x + rx, y + h, rx, ry, 0, 0, 1, x, y + h - ry); out.push(['L', x, y + ry]); arcTo(out, x, y + ry, rx, ry, 0, 0, 1, x + rx, y); out.push(['Z']); return out; }
      return null;
    };
    const svgShapes = (svg, box, st, opacity) => {
      if (svg.tagName.toLowerCase() !== 'svg') return null;
      if (svg.querySelector('svg, text, image, use, foreignObject, linearGradient, radialGradient, pattern, filter, mask, clipPath, marker, style, symbol, switch, a, animate, animateTransform, animateMotion, set')) return null;
      const rcs = CS(svg); const rbg = parseColor(rcs.backgroundColor);
      if ((rbg && rbg.a > 0) || rcs.backgroundImage !== 'none' || ['Top', 'Right', 'Bottom', 'Left'].some(k => parseFloat(rcs[`border${k}Width`]) > 0 && rcs[`border${k}Style`] !== 'none')) return null;
      const shapes = [];
      const walkSvg = (parent, op) => {
        for (const c of parent.children) {
          const t = c.tagName.toLowerCase(); if (/^(title|desc|defs|metadata)$/.test(t)) continue;
          const cs = getComputedStyle(c); if (cs.display === 'none') continue;
          const ov = parseFloat(cs.opacity), op2 = op * (Number.isFinite(ov) ? ov : 1);
          if (t === 'g') { walkSvg(c, op2); continue; }
          const cmds = svgGeometry(c); if (cmds === null) throw new Error('element');
          if (!cmds.length || cs.visibility !== 'visible' || op2 <= 0.004) continue;
          const m = c.getScreenCTM(); if (!m) throw new Error('ctm');
          const sc = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));
          const paint = (val, alpha) => { if (!val || val === 'none') return null; const col = parseColor(val); if (!col) throw new Error('paint'); const al = parseFloat(alpha); const a = col.a * (Number.isFinite(al) ? al : 1) * op2 * opacity; return a > 0.004 ? { c: col.c, a } : null; };
          const stroke = paint(cs.stroke, cs.strokeOpacity), sw = parseFloat(cs.strokeWidth) || 0; let line = null;
          const fill = t === 'line' ? null : paint(cs.fill, cs.fillOpacity); // a <line> has no inside; SVG's default black fill paints nothing
          if (fill && t === 'path' && (cs.fillRule || c.getAttribute('fill-rule') || '').toLowerCase() === 'evenodd') {
            const rawD = c.getAttribute('d') || '';
            const subpaths = Math.max((rawD.match(/[Mm]/g) || []).length, cmds.filter(k => k[0] === 'M').length);
            if (subpaths >= 2) throw new Error('evenodd');
          }
          if (stroke && sw > 0) {
            const fixed = cs.vectorEffect === 'non-scaling-stroke';
            if (!fixed && Math.abs(Math.hypot(m.a, m.b) - Math.hypot(m.c, m.d)) > 0.02 * sc) throw new Error('uneven scale');
            const da = cs.strokeDasharray && cs.strokeDasharray !== 'none' ? cs.strokeDasharray.split(/[\s,]+/).map(parseFloat) : null; if (da && da.some(v => !(v >= 0))) throw new Error('dash');
            line = { c: stroke.c, a: stroke.a, w: sw * (fixed ? 1 : sc), cap: cs.strokeLinecap, join: cs.strokeLinejoin, miter: parseFloat(cs.strokeMiterlimit) || 4, dashes: da && da.some(v => v > 0) ? (da.length % 2 ? [...da, ...da] : da).map(v => v / sw) : null };
          }
          if (!fill && !line) continue;
          const d = cmds.map(k => { const q = [k[0]]; for (let i = 1; i < k.length; i += 2) q.push(m.a * k[i] + m.c * k[i + 1] + m.e - o.left, m.b * k[i] + m.d * k[i + 1] + m.f - o.top); return q; });
          const key = fill ? null : JSON.stringify(line); const last = shapes[shapes.length - 1];
          if (key && last && last.key === key) last.d.push(...d); else shapes.push({ key, d, fill, line, name: c.getAttribute('data-label') }); // strokes of one pen stay one shape
        }
      };
      try { walkSvg(svg, 1); } catch { return null; }
      const items = shapes.map(sh => {
        // the frame takes in the control points too: PowerPoint refuses to open a file whose path has negative coordinates
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const k of sh.d) for (let i = 1; i < k.length; i += 2) { x0 = Math.min(x0, k[i]); y0 = Math.min(y0, k[i + 1]); x1 = Math.max(x1, k[i]); y1 = Math.max(y1, k[i + 1]); }
        return { t: 'path', x: x0, y: y0, w: x1 - x0, h: y1 - y0, d: sh.d.map(k => k.map((v, i) => i ? v - (i % 2 ? x0 : y0) : v)), fill: sh.fill, line: sh.line, name: sh.name || 'icon ' + nameOf(svg) };
      }).filter(it => { if (it.w < 0.05 || it.h < 0.05) it.fill = null; return Number.isFinite(it.w + it.h) && (it.fill || it.line); }); // (a filled shape without area stalls PowerPoint's PDF export)
      if (!items.length) return [];
      const u = { x: Math.min(...items.map(i => i.x)), y: Math.min(...items.map(i => i.y)) }; u.w = Math.max(...items.map(i => i.x + i.w)) - u.x; u.h = Math.max(...items.map(i => i.y + i.h)) - u.y;
      // whatever the page would cut off (the svg's own viewport, an overflow:hidden ancestor) cannot be cut in a freeform
      const pen = Math.max(0, ...items.map(i => i.line ? i.line.w / 2 : 0)); const ink = { x: u.x - pen, y: u.y - pen, w: u.w + 2 * pen, h: u.h + 2 * pen };
      const within = (a, b, tol) => a.x >= b.x - tol && a.y >= b.y - tol && a.x + a.w <= b.x + b.w + tol && a.y + a.h <= b.y + b.h + tol;
      if (!within(ink, st.clip, 0.75) || (rcs.overflow !== 'visible' && !within(ink, box, 1.5))) return null;
      return items.length === 1 || svg.hasAttribute('data-echarts') ? items : [{ t: 'group', ...u, items, name: 'icon ' + nameOf(svg) }];
    };

    // deep: the element with everything inside it; otherwise only its own background / border
    const patch = (el, box, st, deep, sink, grow = 0, generated) => {
      const g = { x: Math.floor(box.x - grow), y: Math.floor(box.y - grow) }; g.w = Math.ceil(box.x + box.w + grow) - g.x; g.h = Math.ceil(box.y + box.h + grow) - g.y;
      const v = inter(g, st.clip); if (!v) return;
      const id = ++patchSeq; el.setAttribute(generated ? 'data-pptx-generated' : 'data-pptx-patch', String(id));
      out.patches.push({ id, deep, generated, x: v.x + o.left + scrollX, y: v.y + o.top + scrollY, w: v.w, h: v.h });
      sink.push({ t: 'patch', id, x: v.x, y: v.y, w: v.w, h: v.h, name: (generated ? 'generated ' : deep ? 'graphic ' : 'background ') + nameOf(el) });
    };

    let handDown = null; // shadow of an unfilled masking box, waiting for the picture that fills it
    const pic = (url, disp, frame, st, opacity, rad, sink, name) => {
      const inFrame = inter(disp, frame); if (!inFrame) return;
      // A picture that fills a rounded mask becomes that shape, even where it runs off the slide; otherwise it is cut
      // to the visible rectangle. Either way the crop is expressed against the untouched original.
      const masked = st.clipR && covers(inFrame, st.clipR);
      const v = masked ? { x: st.clipR.x, y: st.clipR.y, w: st.clipR.w, h: st.clipR.h } : inter(inFrame, st.clip); if (!v) return;
      const it = { t: 'pic', x: v.x, y: v.y, w: v.w, h: v.h, url, name, alpha: opacity,
        crop: { l: (v.x - disp.x) / disp.w, t: (v.y - disp.y) / disp.h, r: (disp.x + disp.w - v.x - v.w) / disp.w, b: (disp.y + disp.h - v.y - v.h) / disp.h } };
      if (masked) Object.assign(it, geomFor(st.clipR.rad, v.w, v.h));
      else if (rad && rad.max >= 0.5 && rad.uniform && covers(v, inFrame)) Object.assign(it, geomFor(rad, v.w, v.h));
      if (handDown && Math.abs(handDown.x - v.x) < 1.5 && Math.abs(handDown.y - v.y) < 1.5 && Math.abs(handDown.w - v.w) < 1.5 && Math.abs(handDown.h - v.h) < 1.5) it.shadow = handDown.shadow;
      handDown = null;
      sink.push(it);
    };

    // img: the element that paints the bitmap; frame: the box that masks it; radEl: where the corner radius lives
    const emitImg = (img, frame, radEl, st, opacity, sink, name) => {
      const cs = CS(img); const nw = img.naturalWidth, nh = img.naturalHeight; if (!nw || !nh) return false;
      const url = img.currentSrc || img.src; if (!fileKind(url)) return false;
      const box = rel(img.getBoundingClientRect());
      const disp = placeImage(box, nw, nh, cs.objectFit || 'fill', cs.objectPosition);
      if (!disp) return false;
      pic(url, disp, inter(box, frame) || box, st, opacity, parseRadius(CS(radEl), frame.w, frame.h), sink, name);
      return true;
    };

    // Showcase windows have solid, full-width bars and notices have a narrow
    // left accent. Clip just the fill to the inner corners of its parent. The
    // separator on the straight edge, text and media still paint independently.
    const edgeFillPath = (box, pad, radius, cs) => {
      const { x, y, w, h } = box;
      if (cs.backgroundImage !== 'none' || !parseColor(cs.backgroundColor)?.a ||
          cs.boxShadow !== 'none' || parseRadius(cs, w, h).max || cs.transform !== 'none') return null;
      const r = radius;
      const noBorder = side => !parseFloat(cs['border' + side + 'Width']);
      if (Math.abs(w - pad.w) < 0.1 && h >= r && pad.h - h >= r && noBorder('Left') && noBorder('Right')) {
        const top = Math.abs(y - pad.y) < 0.1;
        if (!top && Math.abs(y + h - pad.y - pad.h) >= 0.1) return null;
        if (!noBorder(top ? 'Top' : 'Bottom')) return null;
        const edge = top ? 0 : h, inside = top ? r : h - r, base = top ? h : 0;
        const d = [['M', 0, base], ['L', 0, inside]];
        arcTo(d, 0, inside, r, r, 0, 0, +top, r, edge);
        d.push(['L', w - r, edge]);
        arcTo(d, w - r, edge, r, r, 0, 0, +top, w, inside);
        d.push(['L', w, base], ['Z']);
        return d;
      }
      if (Math.abs(h - pad.h) < 0.1 && Math.abs(x - pad.x) < 0.1 && pad.w - w >= r &&
          ['Top', 'Right', 'Bottom', 'Left'].every(noBorder)) {
        // When the accent is thinner than the radius it ends partway through each arc.
        const end = Math.min(w, r), inset = r - Math.sqrt(r * r - (r - end) ** 2);
        const d = [['M', 0, h - r], ['L', 0, r]];
        arcTo(d, 0, r, r, r, 0, 0, 1, end, inset);
        if (w > r) d.push(['L', w, 0], ['L', w, h]);
        d.push(['L', end, h - inset]);
        arcTo(d, end, h - inset, r, r, 0, 0, 1, 0, h - r);
        d.push(['Z']);
        return d;
      }
      return null;
    };

    // own decoration of a box: background, borders, radius, shadow
    const emitBox = (el, cs, box, st, opacity, sink) => {
      const side = k => ({ w: parseFloat(cs[`border${k}Width`]) || 0, style: cs[`border${k}Style`], col: parseColor(cs[`border${k}Color`]) });
      const B = { t: side('Top'), r: side('Right'), b: side('Bottom'), l: side('Left') };
      const vis = b => b.w > 0 && b.style !== 'none' && b.style !== 'hidden' && b.col && b.col.a > 0;
      const visible = Object.keys(B).filter(k => vis(B[k]));
      const bg = parseColor(cs.backgroundColor); const hasBg = bg && bg.a > 0;
      // "gradient, colour" computes to two layers, the last one "none": keep the real ones with their own size / repeat / position
      const bi = cs.backgroundImage; const pick = (v, i) => { const l = splitTop(v); return l[i % l.length]; };
      const layers = bi && bi !== 'none' ? splitTop(bi).map((layer, i) => ({ layer, size: pick(cs.backgroundSize, i), rep: pick(cs.backgroundRepeat, i), pos: pick(cs.backgroundPosition, i) })).filter(l => l.layer !== 'none') : [];
      const shadow = parseShadow(cs.boxShadow);
      const grow = shadow ? shadow.blur + shadow.spread + Math.abs(shadow.dx) + Math.abs(shadow.dy) : 0;
      const asPicture = why => { patch(el, box, st, false, sink, grow); note(why); };

      // CSS triangle: zero content box, one coloured border between two equal transparent ones
      if (el.clientWidth === 0 && el.clientHeight === 0 && visible.length === 1 && box.w > 0 && box.h > 0 && cs.display !== 'inline' && !layers.length) {
        const k = visible[0]; const nb = k === 'l' || k === 'r' ? [B.t, B.b] : [B.l, B.r];
        if (!(nb.every(b => b.w > 0) && Math.abs(nb[0].w - nb[1].w) < 0.75)) return asPicture('irregular CSS triangle → picture');
        const reg = { l: { x: box.x, y: box.y, w: B.l.w, h: box.h }, r: { x: box.x + box.w - B.r.w, y: box.y, w: B.r.w, h: box.h }, t: { x: box.x, y: box.y, w: box.w, h: B.t.w }, b: { x: box.x, y: box.y + box.h - B.b.w, w: box.w, h: B.b.w } }[k];
        const rot = { b: 0, l: 90, t: 180, r: 270 }[k]; const cx = reg.x + reg.w / 2, cy = reg.y + reg.h / 2;
        const w = rot % 180 ? reg.h : reg.w, h = rot % 180 ? reg.w : reg.h;
        if (inter(reg, st.clip)) sink.push({ t: 'rect', geom: 'triangle', x: cx - w / 2, y: cy - h / 2, w, h, rot, fill: { c: B[k].col.c, a: B[k].col.a * opacity }, name: 'arrow' });
        return;
      }
      if (box.w < 0.25 || box.h < 0.25) return;
      if (!hasBg && !layers.length && !visible.length && !shadow) return;
      const rad = parseRadius(cs, box.w, box.h);
      const uniform = visible.length === 4 && ['r', 'b', 'l'].every(k => Math.abs(B[k].w - B.t.w) < 0.01 && B[k].style === B.t.style && B[k].col.c === B.t.col.c && B[k].col.a === B.t.col.a);
      if (rad.max >= 0.5 && !rad.uniform) return asPicture('box with unequal corner radii → picture');
      if (rad.max > 2 && visible.length && !uniform) return asPicture('rounded box with unequal borders → picture');
      if (layers.length > 1) return asPicture('layered background → picture');

      // background layer
      let fill = hasBg ? { c: bg.c, a: bg.a * opacity } : null; const extra = [];
      if (layers.length === 1) {
        const { layer, size, rep, pos } = layers[0];
        const area = { x: box.x + B.l.w, y: box.y + B.t.w, w: box.w - B.l.w - B.r.w, h: box.h - B.t.w - B.b.w };
        const um = /^url\("?([^")]+)"?\)$/.exec(layer);
        if (um) {
          const n = natural.get(um[1]); const disp = n && fileKind(um[1]) ? placeImage(area, n.w, n.h, size, pos) : null;
          const covers = disp && disp.x <= area.x + 0.5 && disp.y <= area.y + 0.5 && disp.x + disp.w >= area.x + area.w - 0.5 && disp.y + disp.h >= area.y + area.h - 0.5;
          if (!disp || (rep !== 'no-repeat' && !covers)) return asPicture('tiled / unsupported background image → picture');
          extra.push(() => pic(um[1], disp, box, st, opacity, rad, sink, 'background ' + nameOf(el)));
        } else {
          const g = parseGradient(layer, area.w, area.h);
          const solid = g && g.stops.every(x => x.c === g.stops[0].c && x.a === g.stops[0].a);
          if (g && (size === 'auto' || size === '100% 100%' || size === 'auto auto')) {
            g.stops.forEach(x => { x.a *= opacity; });
            if (fill && g.stops.some(x => x.a < 0.999)) extra.push(() => sink.push({ t: 'rect', ...geomFor(rad, box.w, box.h), x: box.x, y: box.y, w: box.w, h: box.h, fill: { grad: g }, name: 'gradient ' + nameOf(el) }));
            else fill = { grad: g };
          } else if (solid && rep === 'no-repeat') { // a colour block painted through a sized gradient layer (corner marks, bars)
            const v = inter(placeImage(area, 1, 1, size, pos), inter(box, st.clip));
            if (v) extra.push(() => sink.push({ t: 'rect', geom: 'rect', x: v.x, y: v.y, w: v.w, h: v.h, fill: { c: g.stops[0].c, a: g.stops[0].a * opacity }, name: 'mark ' + nameOf(el) }));
          } else return asPicture('patterned background → picture');
        }
      }

      const sh = shadow ? { ...shadow, a: shadow.a * opacity } : null;
      if (sh && !fill && !extra.length) { // PowerPoint draws no shadow for an unfilled shape: give it to the picture that fills the box, else rasterise it
        const kid = [...el.children].find(c => (c.tagName === 'IMG' || c.tagName === 'IMAGE-SLOT') && covers(rel(c.getBoundingClientRect()), box));
        if (!kid || uniform || visible.length) return asPicture('shadow of an unfilled box → picture');
        handDown = { ...box, shadow: sh }; return;
      }
      const draw = (bx, cuttable) => {
        if (!inter(bx, st.clip)) return;
        if (cuttable && !uniform && !sh && rad.max < 0.5 && fill && st.clipR && covers(bx, st.clipR)) { // fills a rounded mask
          sink.push({ t: 'rect', ...geomFor(st.clipR.rad, st.clipR.w, st.clipR.h), x: st.clipR.x, y: st.clipR.y, w: st.clipR.w, h: st.clipR.h, fill, name: nameOf(el) });
          for (const f of extra.splice(0)) f(); return;
        }
        if (uniform) {
          const w = B.t.w; const inset = { x: bx.x + w / 2, y: bx.y + w / 2, w: bx.w - w, h: bx.h - w };
          sink.push({ t: 'rect', ...geomFor(rad, inset.w, inset.h), ...inset, fill, line: { w, c: B.t.col.c, a: B.t.col.a * opacity, dash: B.t.style }, shadow: sh, name: nameOf(el) });
        } else if (fill || sh) {
          // plain boxes are cut to an overflow:hidden ancestor; rounded / shadowed ones keep their shape
          const r = cuttable && !sh && rad.max < 0.5 ? inter(bx, st.clip) : bx;
          const d = st.clipR?.edgeFills?.get(el);
          if (d) sink.push({ t: 'path', ...r, d, fill, name: nameOf(el) });
          else sink.push({ t: 'rect', ...geomFor(rad, r.w, r.h), ...r, fill, shadow: sh, name: nameOf(el) });
        }
        for (const f of extra.splice(0)) f();
        if (!uniform) for (const k of visible) {
          const b = B[k]; const ln = { t: 'line', w: b.w, c: b.col.c, a: b.col.a * opacity, dash: b.style, name: 'border ' + nameOf(el) };
          if (k === 't') Object.assign(ln, { x1: bx.x, x2: bx.x + bx.w, y1: bx.y + b.w / 2, y2: bx.y + b.w / 2 });
          if (k === 'b') Object.assign(ln, { x1: bx.x, x2: bx.x + bx.w, y1: bx.y + bx.h - b.w / 2, y2: bx.y + bx.h - b.w / 2 });
          if (k === 'l') Object.assign(ln, { y1: bx.y, y2: bx.y + bx.h, x1: bx.x + b.w / 2, x2: bx.x + b.w / 2 });
          if (k === 'r') Object.assign(ln, { y1: bx.y, y2: bx.y + bx.h, x1: bx.x + bx.w - b.w / 2, x2: bx.x + bx.w - b.w / 2 });
          const c = st.clip; // keep the part inside the clip
          if (ln.x1 === ln.x2 ? (ln.x1 < c.x - 0.5 || ln.x1 > c.x + c.w + 0.5) : (ln.y1 < c.y - 0.5 || ln.y1 > c.y + c.h + 0.5)) continue;
          ln.x1 = Math.max(c.x, Math.min(c.x + c.w, ln.x1)); ln.x2 = Math.max(c.x, Math.min(c.x + c.w, ln.x2)); ln.y1 = Math.max(c.y, Math.min(c.y + c.h, ln.y1)); ln.y2 = Math.max(c.y, Math.min(c.y + c.h, ln.y2));
          if (Math.abs(ln.x2 - ln.x1) + Math.abs(ln.y2 - ln.y1) > 0.5) sink.push(ln);
        }
      };
      if (cs.display === 'inline') { for (const r of el.getClientRects()) draw(rel(r), false); } else draw(box, true);
    };

    // returns the state for the children, or null when the element was handled as a whole
    const emitElement = (el, cs, st, sink) => {
      const own = parseFloat(cs.opacity); const opacity = st.opacity * (Number.isFinite(own) ? own : 1);
      if (opacity <= 0.004) return null;
      const hidden = cs.visibility !== 'visible';
      const box = rel(el.getBoundingClientRect());
      const tag = el.tagName;
      const sinkMark = sink.length;
      const patchMark = out.patches.length;
      const whole = (why, grow = 0) => { if (box.w > 0 && box.h > 0) { patch(el, box, st, true, sink, grow); note(why); } return null; };
      if (tag === 'IMAGE-SLOT') {
        if (hidden) return null;
        const sr = el.shadowRoot; const imgs = sr ? [...sr.querySelectorAll('img')].filter(i => i.naturalWidth > 0 && CS(i).display !== 'none') : [];
        const img = imgs.find(i => i.getAttribute('part') === 'image') || imgs[0];
        if (!img) return whole('empty image slot → placeholder picture');
        const mark = sink.length;
        const transparentAttr = el.hasAttribute('transparent') && !/^(?:0|false|no|off)$/i.test((el.getAttribute('transparent') || '').trim());
        const frame = sr.querySelector('.frame');
        const frameBg = !transparentAttr && frame ? parseColor(CS(frame).backgroundColor) : null;
        if (!emitImg(img, box, el, st, opacity * (parseFloat(CS(img).opacity) || 1), sink, 'image ' + nameOf(el))) return whole('image slot in an unsupported format → picture');
        const p = sink[mark]; const fr = inter(box, st.clip); // letterbox tint of a contain-fit slot
        if (p && fr && !transparentAttr && frameBg && frameBg.a > 0 && (p.w < box.w - 1 || p.h < box.h - 1)) sink.splice(mark, 0, { t: 'rect', geom: 'rect', ...fr, fill: { c: frameBg.c, a: frameBg.a * opacity }, name: 'image frame ' + nameOf(el) });
        return null;
      }
      if (tag === 'IMG') {
        let label = el.getAttribute('alt');
        if (!label) {
          label = (el.getAttribute('src') || '').split(/[?#]/)[0].split('/').pop();
          try { label = decodeURIComponent(label); } catch { /* Keep literal % in a filename. */ }
        }
        const nm = 'image ' + (label || 'img').slice(0, 40);
        if (!hidden && !el.naturalWidth) warn('图片未能加载', nm);
        else if (!hidden && !emitImg(el, box, el, st, opacity, sink, nm)) whole('image in an unsupported format (svg / webp / remote) → picture');
        return null;
      }
      if (el instanceof SVGElement) { if (hidden) return null; const v = svgShapes(el, box, st, opacity); if (!v) return whole('inline SVG → picture', 2); sink.push(...v); return null; }
      if (/^(CANVAS|VIDEO|IFRAME|OBJECT|EMBED)$/.test(tag)) return hidden ? null : whole('embedded content → picture');
      if (el !== s) {
        if (cs.transform !== 'none') { const m = /matrix\(([^)]+)\)/.exec(cs.transform); const v = m ? m[1].split(',').map(Number) : null; if (!v || Math.abs(v[0] - 1) > 1e-3 || Math.abs(v[3] - 1) > 1e-3 || Math.abs(v[1]) > 1e-3 || Math.abs(v[2]) > 1e-3) return whole('rotated / scaled element → picture', 2); }
        if (cs.filter !== 'none' || cs.clipPath !== 'none' || (cs.maskImage && cs.maskImage !== 'none') || (cs.webkitMaskImage && cs.webkitMaskImage !== 'none')) return whole('filter / clip-path / mask → picture', 2);
        if (/text/.test(cs.webkitBackgroundClip || '') || /text/.test(cs.backgroundClip || '')) return whole('gradient text (background-clip:text) → picture');
      }
      if (!hidden) {
        if (el === s) { // slide background: a solid colour becomes the real slide background
          let bg = null; for (let p = el; p && !bg; p = p.parentElement || (p.getRootNode() instanceof ShadowRoot ? p.getRootNode().host : null)) { const c = parseColor(getComputedStyle(p).backgroundColor); if (c && c.a > 0.999) bg = c; }
          if (bg) slide.bg = bg.c;
          if (cs.backgroundImage !== 'none') emitBox(el, cs, box, st, opacity, sink);
        } else emitBox(el, cs, box, st, opacity, sink);
        // Generated text isn't in childNodes. Isolate only that ink in a
        // transparent layer so its host and the list body stay editable.
        const parts = [];
        let pad = 2;
        const candidates = cs.display === 'list-item' ? ['marker', 'before', 'after'] : ['before', 'after'];
        for (const part of candidates) {
          const style = getComputedStyle(el, '::' + part);
          if (style.display === 'none' || style.visibility !== 'visible' || parseFloat(style.opacity) === 0) continue;
          const content = style.content;
          if (!content || content === 'none') continue;
          if (content === 'normal' && (part !== 'marker' || (cs.listStyleType === 'none' && cs.listStyleImage === 'none'))) continue;
          // Clearfixes have no ink. Empty boxes with fills, borders or shadows are real decorations.
          if (content === '""' && style.backgroundImage === 'none' && parseColor(style.backgroundColor)?.a === 0 &&
              style.boxShadow === 'none' && style.outlineStyle === 'none' && style.borderImageSource === 'none' &&
              !['Top', 'Right', 'Bottom', 'Left'].some(side =>
                parseFloat(style['border' + side + 'Width']) && parseColor(style['border' + side + 'Color'])?.a !== 0)) continue;
          parts.push(part);
          pad = Math.max(pad, Math.ceil(parseFloat(style.fontSize) || 0), shadowGrow(style));
          if (parts[0] === 'marker') el.style.setProperty('--pptx-' + part, style.color);
        }
        if (parts.length) {
          // Only the slide and its clipping ancestors bound generated ink. The inspector
          // narrows this rectangle to Chromium's actual pseudo-element layout before capture.
          patch(el, st.clip, st, false, sink, 0, { parts, pad, scrollX, scrollY });
        }
      }
      let clip = st.clip, hard = st.hard, clipR = st.clipR;
      if (el !== s && /hidden|clip|scroll|auto/.test(cs.overflowX + ' ' + cs.overflowY)) {
        const bl = parseFloat(cs.borderLeftWidth) || 0, bt = parseFloat(cs.borderTopWidth) || 0, br = parseFloat(cs.borderRightWidth) || 0, bb = parseFloat(cs.borderBottomWidth) || 0;
        const pad = { x: box.x + bl, y: box.y + bt, w: box.w - bl - br, h: box.h - bt - bb };
        const rad = parseRadius(cs, box.w, box.h); clipR = null;
        if (rad.max > 2) {
          // Rounded mask. Keep whole fills and supported edge strips native.
          // Any other corner intersection still needs a picture of the whole element.
          const visiblePad = inter(pad, hard);
          if (rad.uniform && visiblePad && Math.abs(visiblePad.w - pad.w) < 0.5 && Math.abs(visiblePad.h - pad.h) < 0.5) {
            clipR = { ...pad, rad };
          }
          const edgeRadius = clipR && bl === br && bl === bt && bl === bb && el.closest('[data-primitive-root="showcase"]')
            ? rad.max - bl : 0;
          const R = rad.max, outside = (x, y) => { const dx = x < pad.x + R ? pad.x + R - x : x > pad.x + pad.w - R ? x - (pad.x + pad.w - R) : 0, dy = y < pad.y + R ? pad.y + R - y : y > pad.y + pad.h - R ? y - (pad.y + pad.h - R) : 0; return dx > 0 && dy > 0 && Math.hypot(dx, dy) > R + 0.75; };
          for (const d of el.querySelectorAll('*')) {
            const c = CS(d); if (c.display === 'none' || c.visibility !== 'visible') continue;
            const media = isReplaced(d), paints = media || parseColor(c.backgroundColor)?.a > 0 || c.backgroundImage !== 'none' || ['Top', 'Right', 'Bottom', 'Left'].some(k => parseFloat(c[`border${k}Width`]) > 0 && c[`border${k}Style`] !== 'none' && parseColor(c[`border${k}Color`])?.a > 0);
            if (!paints) continue;
            const r = inter(rel(d.getBoundingClientRect()), pad); if (!r) continue;
            const fills = r.x <= pad.x + 1 && r.y <= pad.y + 1 && r.x + r.w >= pad.x + pad.w - 1 && r.y + r.h >= pad.y + pad.h - 1;
            if (fills && rad.uniform && (d.tagName === 'IMG' || d.tagName === 'IMAGE-SLOT' || (!media && c.backgroundImage === 'none'))) continue;
            if (outside(r.x, r.y) || outside(r.x + r.w, r.y) || outside(r.x, r.y + r.h) || outside(r.x + r.w, r.y + r.h)) {
              if (edgeRadius > 0 && !media && d.parentElement === el) {
                const path = edgeFillPath(r, pad, edgeRadius, c);
                if (path) { (clipR.edgeFills ??= new Map()).set(d, path); continue; }
              }
              sink.length = sinkMark; out.patches.length = patchMark;
              return whole('content cut by rounded corners → picture', shadowGrow(cs));
            }
          }
        }
        clip = inter(clip, pad) || { x: 0, y: 0, w: 0, h: 0 }; hard = inter(hard, pad) || { x: 0, y: 0, w: 0, h: 0 };
      }
      return { clip, hard, clipR, opacity };
    };

    // ---------- text ----------
    const emitText = (group, blockEl, sink) => {
      const bcs = CS(blockEl);
      const chars = [];
      for (const { n, opacity, clip } of group) {
        const pe = n.parentElement; const pcs = CS(pe); if (pcs.visibility !== 'visible') continue;
        const text = n.nodeValue; const asc = ascentOf(pcs); const size = parseFloat(pcs.fontSize);
        for (let i = 0; i < text.length;) {
          const len = text.codePointAt(i) > 0xFFFF ? 2 : 1; const ch = text.substr(i, len);
          range.setStart(n, i); range.setEnd(n, i + len); i += len;
          const rs = range.getClientRects(); if (!rs.length) continue;
          const rc = rs[0]; if (rc.width <= 0 || rc.height <= 0) continue;
          const c = { ch: /[\n\r\t\f]/.test(ch) ? ' ' : ch, l: rc.left - o.left, t: rc.top - o.top, r: rc.right - o.left, b: rc.bottom - o.top, bl: rc.top - o.top + asc, pcs, opacity, size, font: ch.trim() ? fontFor(pcs.fontFamily, ch.codePointAt(0)) : null };
          if ((c.l + c.r) / 2 < clip.x || (c.l + c.r) / 2 > clip.x + clip.w || (c.t + c.b) / 2 < clip.y || (c.t + c.b) / 2 > clip.y + clip.h) continue; // cut off by overflow:hidden
          chars.push(c);
        }
      }
      if (!chars.some(c => c.ch.trim())) return;
      { let last = null; for (const c of chars) { if (c.font) last = c.font; else c.font = last; } const first = chars.find(c => c.font); for (const c of chars) if (!c.font) c.font = first.font; } // spaces follow their neighbour
      // "——": Chrome joins a run of em dashes into one thin full-width rule (the web font's own dash is narrower and as
      // heavy as the text). PowerPoint does no such joining, so those dashes go out in the fallback CJK font, whose
      // dash is the full-width rule.
      chars.forEach((c, i) => { if (c.ch !== '\u2014' && c.ch !== '\u2015') return; const twin = [chars[i - 1], chars[i + 1]].some(o => o && o.ch === c.ch);
        if (twin && c.r - c.l >= 0.97 * c.size && nominal(c.pcs, c.ch) < 0.97 * c.size) c.font = opts.fallbackFont || 'PingFang SC'; });
      // Chrome squeezes adjacent full-width punctuation ("）、" takes 1.5em, not 2em); PowerPoint does not. Where a
      // punctuation mark is narrower than its glyph, tighten the character spacing at that spot by the same amount.
      for (let i = 0; i < chars.length; i++) {
        const c = chars[i]; const cp = c.ch.codePointAt(0);
        if (!((cp >= 0x3000 && cp <= 0x303F) || (cp >= 0xFF00 && cp <= 0xFF65) || (cp >= 0x2018 && cp <= 0x201D))) continue;
        const ls = parseFloat(c.pcs.letterSpacing) || 0; const cut = (c.r - c.l - ls) - nominal(c.pcs, c.ch);
        if (cut > -0.2 * c.size) continue;
        const opening = /[（〔［｛〈《「『【“‘]/.test(c.ch); const prev = chars[i - 1];
        if (!opening) c.adj = (c.adj || 0) + cut; else if (prev && Math.abs(prev.bl - c.bl) < 1 && Math.abs(prev.r - c.l) < 1) prev.adj = (prev.adj || 0) + cut;
      }
      const runOf = (c) => {
        const col = parseColor(c.pcs.webkitTextFillColor) || parseColor(c.pcs.color) || { c: '000000', a: 1 };
        const deco = c.pcs.textDecorationLine || '';
        return { key: [c.font, c.pcs.fontSize, c.pcs.fontWeight, c.pcs.fontStyle, col.c, col.a, c.pcs.letterSpacing, c.adj ? Math.round(c.adj * 4) : 0, deco, c.pcs.textTransform, c.opacity].join('|'),
          text: '', font: c.font, weight: parseInt(c.pcs.fontWeight, 10) || 400, size: c.size, italic: /italic|oblique/.test(c.pcs.fontStyle), color: col.c, alpha: col.a * c.opacity,
          spacing: (parseFloat(c.pcs.letterSpacing) || 0) + (c.adj || 0), underline: /underline/.test(deco), strike: /line-through/.test(deco), tt: c.pcs.textTransform };
      };
      const runsOf = (cs) => { const runs = []; for (const c of cs) { const r = runOf(c); if (runs.length && runs[runs.length - 1].key === r.key) runs[runs.length - 1].text += c.ch; else { r.text = c.ch; runs.push(r); } }
        return runs.map(r => { const { key, tt, ...rest } = r; if (tt === 'uppercase') rest.text = rest.text.toUpperCase(); else if (tt === 'lowercase') rest.text = rest.text.toLowerCase(); return rest; }); };
      const nameT = cs => cs.map(c => c.ch).join('').trim().slice(0, 24);

      // vertical writing: one text box per column
      if ((bcs.writingMode || '').startsWith('vertical')) {
        const cols = [];
        for (const c of chars) { const cx = (c.l + c.r) / 2; const cur = cols[cols.length - 1]; if (cur && Math.abs(cur.cx - cx) < 0.5 * c.size) cur.chars.push(c); else cols.push({ cx, chars: [c] }); }
        for (const col of cols) {
          const cs2 = col.chars; while (cs2.length && cs2[0].ch === ' ') cs2.shift(); while (cs2.length && cs2[cs2.length - 1].ch === ' ') cs2.pop(); if (!cs2.length) continue;
          const S = Math.max(...cs2.map(c => c.size)); const L = S * 1.2;
          const l = Math.min(...cs2.map(c => c.l)), r = Math.max(...cs2.map(c => c.r)), t = Math.min(...cs2.map(c => c.t)), b = Math.max(...cs2.map(c => c.b));
          // the column's line slot runs along the right edge of the box; the glyph centre sits A*L - 0.38*S in from it
          sink.push({ t: 'text', vert: 'eaVert', x: (l + r) / 2 + A * L - 0.38 * S - L, y: t, w: L, h: b - t, align: 'left', paras: [{ L, runs: runsOf(cs2) }], name: nameT(cs2) });
        }
        return;
      }

      // lines by baseline, then segments by horizontal gaps
      const lines = [];
      for (const c of chars) { const cur = lines[lines.length - 1]; if (cur && Math.abs(cur.bl - c.bl) < 0.3 * Math.min(cur.size, c.size) + 0.5) { cur.chars.push(c); if (c.size > cur.size) { cur.size = c.size; cur.bl = c.bl; } } else lines.push({ chars: [c], bl: c.bl, size: c.size }); }
      let split = false;
      for (const ln of lines) { // a glyph from a fallback font sits in its own inline box: take the baseline most characters share
        const b = ln.chars.filter(c => c.size === ln.size && c.ch.trim()).map(c => c.bl).sort((x, y) => x - y); if (b.length) ln.bl = b[b.length >> 1];
      }
      for (const ln of lines) {
        while (ln.chars.length && ln.chars[0].ch === ' ') ln.chars.shift();
        while (ln.chars.length && ln.chars[ln.chars.length - 1].ch === ' ') ln.chars.pop();
        ln.segs = [];
        for (const c of ln.chars) { const seg = ln.segs[ln.segs.length - 1]; const prev = seg && seg[seg.length - 1]; if (prev && c.l - prev.r <= Math.max(6, 0.5 * Math.max(c.size, prev.size)) && c.l - prev.r > -0.6 * prev.size) { if (Math.abs(c.l - prev.r) > 1) prev.adj = (prev.adj || 0) + c.l - prev.r; seg.push(c); } else ln.segs.push([c]); } // a small gap (inline margin or padding) stays in the box as character spacing
        if (ln.segs.length > 1) split = true;
      }
      const live = lines.filter(ln => ln.chars.length); if (!live.length) return;
      const lh = parseFloat(bcs.lineHeight);
      const box1 = (cs) => ({ l: Math.min(...cs.map(c => c.l)), r: Math.max(...cs.map(c => c.r)) });
      const blockBox = (() => { const r = rel(blockEl.getBoundingClientRect()); const pl = (parseFloat(bcs.paddingLeft) || 0) + (parseFloat(bcs.borderLeftWidth) || 0), pr = (parseFloat(bcs.paddingRight) || 0) + (parseFloat(bcs.borderRightWidth) || 0); return { l: r.x + pl, r: r.x + r.w - pr }; })();
      const endAligned = /right|end/.test(bcs.textAlign) || (/flex/.test(bcs.display) && /end|right/.test(bcs.justifyContent));
      const alignOne = (b) => { const gl = b.l - blockBox.l, gr = blockBox.r - b.r; if (gl > 3 && Math.abs(gl - gr) <= 1.5) return 'center'; if (gl > 3 && gr <= 1.5 && endAligned) return 'right'; return 'left'; };
      // a single line is free to choose its slot height: stay out of the tight regime so only A matters
      const single = (cs, bl, size) => { const b = box1(cs); const L = Math.max(Number.isFinite(lh) ? lh : size * 1.3, TIGHT * size);
        sink.push({ t: 'text', x: b.l - BX, y: bl - A * L - BY, w: b.r - b.l, h: L, align: alignOne(b), paras: [{ L, runs: runsOf(cs) }], name: nameT(cs) }); };
      const singles = () => { for (const ln of live) for (const seg of ln.segs) if (seg.some(c => c.ch.trim())) single(seg, ln.bl, Math.max(...seg.map(c => c.size))); };
      if (split || live.length === 1) return singles();

      const boxes = live.map(ln => box1(ln.chars)); const L0 = Math.min(...boxes.map(b => b.l)), R0 = Math.max(...boxes.map(b => b.r));
      const same = f => boxes.every(b => Math.abs(f(b) - f(boxes[0])) <= 1.5);
      const align = same(b => b.l) ? 'left' : same(b => (b.l + b.r) / 2) ? 'center' : same(b => b.r) ? 'right' : null;
      if (!align) return singles(); // indented first line, text flowing around a chip, justified text …
      const pitch = live.slice(1).map((ln, i) => ln.bl - live[i].bl);
      const uniform = pitch.every(p => Math.abs(p - pitch[0]) <= 1);
      let paras, top, height; const big = live[0].chars.find(c => c.size === live[0].size && c.ch.trim()) || live[0].chars[0];
      if (uniform) {
        const L = pitch.reduce((a, b) => a + b, 0) / pitch.length; const runs = [];
        live.forEach((ln, i) => { const rs = runsOf(ln.chars); if (i) runs.push({ br: true, like: rs[0] }); runs.push(...rs); });
        paras = [{ L, runs }]; top = live[0].bl - slotBase(L, live[0].size, big.font); height = L * live.length;
      } else { // each visual line is its own paragraph with the spacing that reproduces its baseline
        const Ls = [Math.max(TIGHT * live[0].size, Number.isFinite(lh) ? Math.min(lh, pitch[0] / A) : pitch[0])];
        for (let i = 1; i < live.length; i++) Ls.push(Math.max(1, (pitch[i - 1] - (1 - A) * Ls[i - 1]) / A));
        paras = live.map((ln, i) => ({ L: Ls[i], runs: runsOf(ln.chars) })); top = live[0].bl - A * Ls[0]; height = Ls.reduce((a, b) => a + b, 0);
      }
      sink.push({ t: 'text', x: L0 - BX, y: top - BY, w: R0 - L0, h: height, align, paras, name: nameT(live[0].chars) });
    };

    // ---------- paint-order walk ----------
    // "layers" (positioned, translucent, transformed, z-indexed flex items) paint after the normal flow of the layer
    // they sit in, ordered by z-index; everything else paints in document order.
    const isLayer = (cs, parentCs) => cs.position !== 'static' || parseFloat(cs.opacity) < 1 || cs.transform !== 'none' || (cs.zIndex !== 'auto' && /flex|grid/.test(parentCs.display));
    // Index before painting: when an ancestor is rasterized we never visit the block.
    const blocks = new Map(
      [...s.querySelectorAll('[data-chart-root] > [data-chart-id], [data-primitive-root="showcase"] > [data-primitive-id]')].map(
        el => [el, null],
      ),
    );
    const walk = (el, cs, st, flow, layers) => {
      let group = [];
      const flush = () => { if (group.length) { emitText(group, el, flow); group = []; } };
      const visit = (node, nodeCs, stIn) => {
        for (const n of node.childNodes) {
          if (n.nodeType === 3) { if (n.nodeValue && (n.nodeValue.trim() || group.length)) group.push({ n, opacity: stIn.opacity, clip: stIn.clip }); continue; }
          if (n.nodeType !== 1) continue;
          const c = CS(n); if (c.display === 'none') continue;
          if (isLayer(c, nodeCs)) { layers.push({ el: n, st: stIn, z: c.position !== 'static' || /flex|grid/.test(nodeCs.display) ? (parseInt(c.zIndex, 10) || 0) : 0 }); continue; }
          // Static grid items also need their own group, at their normal flow position.
          if (blocks.has(n)) { flush(); paint(n, stIn, flow); continue; }
          if (c.display === 'inline' && !isReplaced(n)) { const child = emitElement(n, c, stIn, flow); if (child) visit(n, c, child); continue; }
          if (!isReplaced(n) || c.display !== 'inline') flush();
          const child = emitElement(n, c, stIn, flow);
          if (child) walk(n, c, child, flow, layers);
        }
      };
      visit(el, cs, st); flush();
    };
    const paint = (root, st, target) => {
      const cs = CS(root); if (cs.display === 'none') return;
      // A component owns its child layers. Preserve their paint order and absolute slide
      // coordinates (the OOXML writer uses the same box for off/ext and chOff/chExt).
      const grouped = blocks.has(root);
      const sink = grouped ? [] : target;
      const child = emitElement(root, cs, st, sink);
      if (!child) {
        if (grouped) target.push(...sink);
        return;
      }
      const flow = [], layers = [];
      walk(root, cs, child, flow, layers);
      const neg = layers.filter(l => l.z < 0).sort((a, b) => a.z - b.z), pos = layers.filter(l => l.z >= 0).sort((a, b) => a.z - b.z);
      for (const l of neg) paint(l.el, l.st, sink);
      sink.push(...flow);
      for (const l of pos) paint(l.el, l.st, sink);
      if (grouped && sink.length) {
        const box = rel(root.getBoundingClientRect());
        if (box.w > 0 && box.h > 0) {
          blocks.set(root, sink);
          target.push({ t: 'group', ...box, items: sink, name: nameOf(root) });
        }
        else target.push(...sink);
      }
    };
    paint(s, { clip: slideRect, hard: { x: -1e6, y: -1e6, w: 2e6, h: 2e6 }, clipR: null, opacity: 1 }, slide.items);
    for (const [el, items] of blocks) {
      const isShowcase = el.hasAttribute('data-primitive-id');
      const blockId = isShowcase ? el.getAttribute('data-primitive-id') : el.getAttribute('data-chart-id');
      const check = { slide: slideNo, blockId, text: 0, shape: 0, path: 0, pic: 0, patch: 0 };
      const count = it => {
        if (it.t === 'group') it.items.forEach(count);
        else if (it.t === 'rect' || it.t === 'line') check.shape++;
        else if (it.t === 'text' || it.t === 'path' || it.t === 'pic' || it.t === 'patch') check[it.t]++;
      };
      if (items) items.forEach(count);
      else if (el.closest('[data-pptx-patch]')) check.patch++;
      if (check.patch) check.reason = '组件或其父元素包含栅格化内容';
      else if (!items) check.reason = '组件未导出为独立分组';
      else if (isShowcase) {
        if (el.querySelectorAll('[data-showcase-text]').length > 0 && check.text === 0) {
          check.reason = '展示原语缺少可编辑文本';
        }
      } else if (check.text < el.querySelectorAll('[data-chart-text]').length ||
               check.path < el.querySelectorAll('[data-chart-row]').length) check.reason = '组件缺少可编辑文本或路径';
      if (check.reason) warn(check.reason, nameOf(el));
      (out.chartChecks ??= []).push(check);
    }
    out.slides.push(slide);
  }
  return out;
}
