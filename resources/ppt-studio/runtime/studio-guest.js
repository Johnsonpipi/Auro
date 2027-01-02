// Guest runtime injected into Studio HTML decks to connect <deck-stage> & <image-slot>
// with the Stealth Prompter Studio canvas and built-in fullscreen StagePlayer.
(() => {
  if (window.__studioGuestReady) return;
  window.__studioGuestReady = true;

  const TRANSIENT_SECTION_ATTRS = [
    'data-screen-label',
    'data-om-validate',
    'data-deck-slide',
    'data-deck-active',
    'data-deck-last-visible',
    'data-studio-hover',
    'data-studio-selected',
    'data-studio-overflow',
    'data-studio-point-hover',
    'data-studio-point-target',
  ];
  const TRANSIENT_CHILD_ATTRS = [
    'contenteditable',
    'spellcheck',
    'data-studio-hover',
    'data-studio-selected',
    'data-studio-overflow',
    'data-studio-point-hover',
    'data-studio-point-target',
  ];

  // image-slot.js recomputes these on connection. Keep slot IDs and authored attributes.
  const TRANSIENT_SLOT_ATTRS = [
    'data-filled', 'data-editable', 'data-video', 'data-no-poster', 'data-swapping',
    'data-attribution-error', 'data-credit', 'data-reframe', 'data-panning', 'data-over',
  ];

  const params = new URLSearchParams(location.search);
  const isInspect = params.has('inspect');
  let currentMode = params.get('mode') || 'edit'; // 'edit' | 'preview' | 'present'
  if (currentMode !== 'present' && !isInspect && document.documentElement) {
    document.documentElement.style.background = '#efede8';
  }

  const post = (payload) => {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(Object.assign({ __studio: true }, payload), '*');
      }
    } catch {}
  };

  // Provide window.omelette.writeFile so <image-slot> enables editable controls, drag-drop, and Reframe crops.
  if (currentMode !== 'present') {
    window.omelette = {
      writeFile: (file, content) => {
        post({ type: 'write-sidecar', file: String(file || ''), content: String(content || '') });
        return Promise.resolve();
      },
    };
  }

  // Inject subtle Claude Design-inspired edit-mode selection & overflow styles into document head.
  const editStyle = document.createElement('style');
  editStyle.id = 'studio-guest-style';
  editStyle.setAttribute('data-omelette-injected', '');
  editStyle.textContent = `
    html[data-studio-mode="edit"] deck-stage > section [data-studio-hover] {
      outline: 2px dashed rgba(26, 86, 194, 0.48) !important;
      outline-offset: 3px !important;
      cursor: text;
    }
    html[data-studio-mode="edit"] deck-stage > section image-slot[data-studio-hover] {
      cursor: pointer;
    }
    html[data-studio-mode="edit"] deck-stage > section image-slot[data-over] {
      outline: 2.5px solid #1A56C2 !important;
      outline-offset: 3px !important;
      box-shadow: 0 0 0 5px rgba(26, 86, 194, 0.16) !important;
    }
    html[data-studio-mode="edit"] deck-stage > section [data-studio-selected] {
      outline: 2.5px solid #1A56C2 !important;
      outline-offset: 4px !important;
    }
    html[data-studio-mode="edit"] deck-stage > section [data-studio-overflow] {
      outline: 2.5px solid #D97706 !important;
      outline-offset: 3px !important;
    }
    html[data-studio-mode="edit"][data-studio-point-mode="1"] deck-stage > section {
      cursor: crosshair !important;
    }
    html[data-studio-mode="edit"][data-studio-point-mode="1"] deck-stage > section * {
      cursor: crosshair !important;
    }
    html[data-studio-mode="edit"][data-studio-point-mode="1"] deck-stage > section [data-studio-point-hover] {
      outline: 1.5px dashed rgba(59, 130, 246, 0.72) !important;
      outline-offset: 3px !important;
    }
    html[data-studio-mode="edit"][data-studio-point-mode="1"] deck-stage > section [data-studio-point-target] {
      outline: 1.5px solid rgba(59, 130, 246, 0.92) !important;
      outline-offset: 3px !important;
      box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.14) !important;
    }
    html[data-studio-mode="edit"] deck-stage > section [contenteditable="plaintext-only"] {
      outline: 2.5px solid #1A56C2 !important;
      outline-offset: 4px !important;
      background-color: rgba(26, 86, 194, 0.05);
      border-radius: 2px;
      cursor: text;
    }
    @keyframes studioSlideAuraDrift {
      0%, 100% { transform: translate(-50%, -50%) scale(1) rotate(0deg); }
      50% { transform: translate(-48%, -53%) scale(1.1) rotate(18deg); }
    }
    @keyframes studioSlideAuraDriftAlt {
      0%, 100% { transform: translate(-50%, -50%) scale(1); }
      50% { transform: translate(-54%, -47%) scale(1.12); }
    }
    @keyframes studioSlideAuraShimmer {
      0% { transform: translateX(-35%); opacity: 0.45; }
      50% { transform: translateX(35%); opacity: 0.85; }
      100% { transform: translateX(-35%); opacity: 0.45; }
    }
    deck-stage > section[data-studio-generating="1"] [data-aura-orb] {
      animation: studioSlideAuraDrift 7.5s ease-in-out infinite;
    }
    deck-stage > section[data-studio-generating="1"] [data-aura-orb-accent] {
      animation: studioSlideAuraDriftAlt 10s ease-in-out infinite;
    }
    deck-stage > section[data-studio-generating="1"] [data-aura-shimmer] {
      animation: studioSlideAuraShimmer 5.2s ease-in-out infinite;
    }
    [data-deck-thumb] section[data-studio-generating="1"] [data-aura-orb],
    [data-deck-thumb] section[data-studio-generating="1"] [data-aura-orb-accent],
    [data-deck-thumb] section[data-studio-generating="1"] [data-aura-shimmer] {
      animation: none !important;
    }
    @media (prefers-reduced-motion: reduce) {
      deck-stage > section[data-studio-generating="1"] [data-aura-orb],
      deck-stage > section[data-studio-generating="1"] [data-aura-orb-accent],
      deck-stage > section[data-studio-generating="1"] [data-aura-shimmer] {
        animation: none !important;
      }
    }
    @media print {
      [data-studio-hover], [data-studio-selected], [data-studio-overflow],
      [data-studio-point-hover], [data-studio-point-target] {
        outline: none !important;
      }
    }
  `;

  function ensureStyle() {
    if (!document.getElementById('studio-guest-style') && document.head) {
      document.head.appendChild(editStyle);
    }
  }

  function getStage() {
    return document.querySelector('deck-stage');
  }

  function getSections() {
    const stage = getStage();
    if (!stage) return [];
    return Array.from(stage.children).filter((el) => el.tagName === 'SECTION');
  }

  function serializeCleanSection(sec) {
    const clone = sec.cloneNode(true);
    TRANSIENT_SECTION_ATTRS.forEach((a) => clone.removeAttribute(a));
    clone.querySelectorAll('*').forEach((el) => {
      TRANSIENT_CHILD_ATTRS.forEach((a) => el.removeAttribute(a));
    });
    clone.querySelectorAll('[data-primitive-root="showcase"] image-slot').forEach((slot) => {
      TRANSIENT_SLOT_ATTRS.forEach((a) => slot.removeAttribute(a));
    });
    return clone.outerHTML;
  }

  // Fast single-slide layout check (overflow & CJK 1-char orphan wrap) on the scaled live slide.
  function checkLiveSlide(sec) {
    if (!sec) return [];
    const hadStyleAttr = typeof sec.hasAttribute === 'function' ? sec.hasAttribute('style') : true;
    const prevCv = sec.style ? sec.style.contentVisibility : '';
    if (sec.style) sec.style.contentVisibility = 'visible';
    try {
      const sr = sec.getBoundingClientRect();
      if (!sr.width || !sr.height) return [];
      const scale = sr.width / 1920 || 1;
      const issues = [];
      const range = document.createRange();

      sec.querySelectorAll('[data-studio-overflow]').forEach((el) => el.removeAttribute('data-studio-overflow'));

      const isBox = (cs) => {
        if (cs.display === 'inline' || cs.display === 'contents') return false;
        const clear = (c) => !c || c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c);
        if (!clear(cs.backgroundColor) || cs.backgroundImage !== 'none') return true;
        return ['Top', 'Right', 'Bottom', 'Left'].some(
          (k) => parseFloat(cs['border' + k + 'Width']) > 0 && cs['border' + k + 'Style'] !== 'none' && !clear(cs['border' + k + 'Color']),
        );
      };

      const linesOf = (block) => {
        const lines = [];
        const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        let t;
        while ((t = w.nextNode())) {
          const raw = t.nodeValue || '';
          for (let k = 0; k < raw.length; k++) {
            if (/\s/.test(raw[k])) continue;
            range.setStart(t, k);
            range.setEnd(t, k + 1);
            const rc = range.getBoundingClientRect();
            if (rc.width === 0 && rc.height === 0) continue;
            const prev = lines[lines.length - 1];
            if (!prev || Math.abs(rc.top - prev[0].top) > Math.max(8 * scale, rc.height * 0.45)) {
              lines.push([{ c: raw[k], top: rc.top }]);
            } else {
              prev.push({ c: raw[k], top: rc.top });
            }
          }
        }
        return lines;
      };

      for (const el of sec.querySelectorAll('*')) {
        const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent || '').trim());
        if (!hasDirectText) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;

        let why = null;
        if (r.left < sr.left - 2 * scale || r.right > sr.right + 2 * scale || r.top < sr.top - 2 * scale || r.bottom > sr.bottom + 2 * scale) {
          why = '文字超出幻灯片画布边界';
        } else if ((el.scrollWidth - el.clientWidth) > 3 && cs.overflowX !== 'visible') {
          why = `文字横向被裁切 ${Math.round(el.scrollWidth - el.clientWidth)}px`;
        } else if ((el.scrollHeight - el.clientHeight) > 3 && cs.overflowY !== 'visible') {
          why = `文字纵向被裁切 ${Math.round(el.scrollHeight - el.clientHeight)}px`;
        } else {
          let p = el.parentElement;
          while (p && p !== sec) {
            const pcs = getComputedStyle(p);
            if (isBox(pcs)) {
              const pr = p.getBoundingClientRect();
              const overPx = Math.round(Math.max(r.bottom - pr.bottom, r.right - pr.right, pr.top - r.top, pr.left - r.left) / scale);
              if (overPx > 4) {
                why = `文字超出所在卡片/容器约 ${overPx}px`;
                break;
              }
            }
            if (pcs.position === 'absolute' || pcs.position === 'fixed') break;
            p = p.parentElement;
          }
        }

        if (!why && parseFloat(cs.fontSize) >= 18 && !(cs.writingMode && cs.writingMode.startsWith('vertical')) && !el.querySelector('br')) {
          const trimmed = (el.textContent || '').trim().replace(/\s+/g, '');
          const cjk = (trimmed.match(/[\u4e00-\u9fff]/g) || []).length;
          if (cjk >= 4 && cjk <= 10 && trimmed.length <= 16 && el.children.length === 0) {
            const lines = linesOf(el);
            if (lines.length >= 2 && lines[lines.length - 1].length === 1) {
              why = `短标题折行掉出单字“${lines[lines.length - 1][0].c}”`;
            }
          }
        }

        if (why) {
          el.setAttribute('data-studio-overflow', '');
          issues.push({ why, text: (el.textContent || '').trim().slice(0, 48) });
        }
      }
      return issues;
    } finally {
      if (sec.style) {
        sec.style.contentVisibility = prevCv;
        if (!hadStyleAttr && typeof sec.removeAttribute === 'function' && !sec.getAttribute('style')) {
          sec.removeAttribute('style');
        }
      }
    }
  }

  let hoveredEl = null;
  let selectedEl = null;
  let editingEl = null;
  let editingStartHtml = '';
  let pointMode = false;
  let pointHoveredEl = null;
  let pointTargetEl = null;
  let pointAnchor = null;
  let pointSequence = 0;
  let anchorFrame = 0;

  function clearPointHover() {
    if (pointHoveredEl) {
      pointHoveredEl.removeAttribute('data-studio-point-hover');
      pointHoveredEl = null;
    }
  }

  function clearPointTarget() {
    pointAnchor = null;
    if (anchorFrame) cancelAnimationFrame(anchorFrame);
    anchorFrame = 0;
    if (pointTargetEl) {
      pointTargetEl.removeAttribute('data-studio-point-target');
      pointTargetEl = null;
    }
    document.querySelectorAll('[data-studio-point-target]').forEach((n) => n.removeAttribute('data-studio-point-target'));
  }

  function setPointMode(active) {
    const next = Boolean(active) && currentMode === 'edit';
    pointMode = next;
    document.documentElement.setAttribute('data-studio-point-mode', next ? '1' : '0');
    clearPointHover();
    clearPointTarget();
    if (next) {
      clearHover();
      clearSelection(true);
    }
  }

  function getIndexedChildren(parent) {
    if (!parent || !parent.children) return [];
    return Array.from(parent.children).filter((c) => {
      const t = (c.tagName || '').toLowerCase();
      return t !== 'style' && t !== 'script';
    });
  }

  function buildElementIndexPath(el, sec) {
    const path = [];
    let cur = el;
    while (cur && cur !== sec && cur.parentElement) {
      const parent = cur.parentElement;
      const kids = getIndexedChildren(parent);
      const idx = kids.indexOf(cur);
      if (idx < 0) return [];
      path.unshift(idx);
      cur = parent;
    }
    return cur === sec ? path : [];
  }

  function chartBlock(el) {
    const block = el?.closest?.('[data-chart-id]');
    return block?.parentElement?.hasAttribute('data-chart-root') ? block : null;
  }

  function showcaseBlock(el) {
    const block = el?.closest?.('[data-primitive-id]');
    return block?.parentElement?.getAttribute('data-primitive-root') === 'showcase' ? block : null;
  }

  function readTrimmedAttr(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    const value = el.getAttribute(name);
    return typeof value === 'string' ? value.trim() : '';
  }

  function isManagedAssetEl(el) {
    return Boolean(readTrimmedAttr(el, 'data-studio-icon') || readTrimmedAttr(el, 'data-asset-id'));
  }

  function findAncestorInSection(start, sec, predicate) {
    let cur = start;
    while (cur && cur !== sec) {
      if (predicate(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function resolveManagedAssetIds(el, sec) {
    let assetId = readTrimmedAttr(el, 'data-asset-id');
    let iconId = readTrimmedAttr(el, 'data-studio-icon');
    if (!iconId) {
      const iconHost = findAncestorInSection(el, sec, (node) => Boolean(readTrimmedAttr(node, 'data-studio-icon')));
      if (iconHost) {
        iconId = readTrimmedAttr(iconHost, 'data-studio-icon');
        if (!assetId) assetId = readTrimmedAttr(iconHost, 'data-asset-id');
      }
    }
    if (!assetId) {
      const assetHost = findAncestorInSection(el, sec, (node) => {
        if (!readTrimmedAttr(node, 'data-asset-id')) return false;
        const tag = (node.tagName || '').toLowerCase();
        return (
          tag === 'svg' ||
          tag === 'img' ||
          tag === 'image-slot' ||
          Boolean(readTrimmedAttr(node, 'data-studio-icon')) ||
          Boolean(
            typeof node.hasAttribute === 'function' &&
              (node.hasAttribute('data-primitive-id') || node.hasAttribute('data-primitive-part')),
          )
        );
      });
      if (assetHost) assetId = readTrimmedAttr(assetHost, 'data-asset-id');
    }
    return {
      ...(assetId ? { assetId } : {}),
      ...(iconId ? { iconId } : {}),
    };
  }

  function inferElementRole(el) {
    if (!el) return '页面元素';
    const sBlock = showcaseBlock(el);
    if (sBlock) {
      const partEl = el.closest?.('[data-primitive-part]');
      if (partEl && sBlock.contains(partEl)) {
        return partEl.getAttribute('data-label') || partEl.getAttribute('data-primitive-part') || '展示子项';
      }
      return sBlock.getAttribute('data-label') || '展示原语组件';
    }
    const block = chartBlock(el);
    if (block) {
      const part = el.getAttribute('data-chart-part');
      if (part) {
        const label = el.getAttribute('data-label') || part;
        if (block.getAttribute('data-chart-kind') !== 'column') return label;
        return label + (el.getAttribute('data-chart-row') ? ' · 柱形' : ' · 数据标签');
      }
      return block.getAttribute('data-label') || (block.getAttribute('data-chart-kind') === 'insight' ? '结论卡' : '柱状图');
    }
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'image-slot') return '配图槽位';
    if (readTrimmedAttr(el, 'data-studio-icon')) return '自定义图标';
    if (tag === 'img' && readTrimmedAttr(el, 'data-asset-id')) return '资源库图片';
    if (tag === 'table') return '数据表格';
    if (tag === 'svg') return '矢量图示';
    if (tag === 'tr') return '表格行';
    if (tag === 'th' || tag === 'td') return '单元格';
    const raw = (el.textContent || '').trim().replace(/\s+/g, ' ');
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize) || 20;
    const hasBg = cs.backgroundColor && cs.backgroundColor !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(cs.backgroundColor);
    const hasBorder = ['Top', 'Right', 'Bottom', 'Left'].some(
      (k) => parseFloat(cs['border' + k + 'Width']) > 0 && cs['border' + k + 'Style'] !== 'none',
    );
    if (cs.display.includes('grid') && getIndexedChildren(el).length >= 2) return '多栏区域';
    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => (n.textContent || '').trim())
      .join('');
    if (!directText && el.querySelector && el.querySelector('svg')) return '图示容器';
    if (!directText && el.querySelector && el.querySelector('image-slot')) return '配图容器';
    if (el.children.length > 0 && (hasBg || hasBorder)) {
      if (raw.startsWith('结论')) return '结论条';
      return '卡片区块';
    }
    if (!directText && el.children.length > 0) return '内容区块';
    if (fs >= 44) return '页面标题';
    if (raw.startsWith('结论')) return '结论条';
    if (fs >= 26 && parseInt(cs.fontWeight, 10) >= 700) return '模块小标题';
    return '文本块';
  }

  function findPointTarget(hit, sec) {
    if (!hit || !sec || !sec.contains(hit) || hit === sec) return null;
    const sBlock = showcaseBlock(hit);
    if (sBlock) return hit.closest('[data-primitive-part]') || sBlock;
    const block = chartBlock(hit);
    if (block) return hit.closest('[data-chart-part]') || block;
    const rawSlot = hit.closest && hit.closest('image-slot');
    const slot =
      (rawSlot && (rawSlot.tagName || '').toLowerCase() === 'image-slot' && sec.contains(rawSlot) ? rawSlot : null) ||
      findAncestorInSection(hit, sec, (el) => (el.tagName || '').toLowerCase() === 'image-slot');
    if (slot) return slot;
    if ((hit.tagName || '').toLowerCase() === 'img' && isManagedAssetEl(hit)) {
      return hit;
    }
    const managedSvg = findAncestorInSection(
      hit,
      sec,
      (el) => (el.tagName || '').toLowerCase() === 'svg' && isManagedAssetEl(el),
    );
    if (managedSvg) return managedSvg;
    const rawSvg = hit.closest && hit.closest('svg');
    const closestSvg = rawSvg && (rawSvg.tagName || '').toLowerCase() === 'svg' && sec.contains(rawSvg) ? rawSvg : null;
    if (closestSvg && isManagedAssetEl(closestSvg)) return closestSvg;
    const iconHost = findAncestorInSection(hit, sec, (el) => Boolean(readTrimmedAttr(el, 'data-studio-icon')));
    if (iconHost) return iconHost;

    let smallSvg = null;
    let svgCur = hit;
    while (svgCur && svgCur !== sec) {
      if ((svgCur.tagName || '').toLowerCase() === 'svg') {
        const svgRect = svgCur.getBoundingClientRect();
        // Small decorative icons belong to their parent text/card; large SVGs (charts/diagrams) are directly selectable
        if (svgRect.width >= 90 || svgRect.height >= 90) return svgCur;
        smallSvg = svgCur;
      }
      svgCur = svgCur.parentElement;
    }
    if (!smallSvg && closestSvg) {
      const svgRect = closestSvg.getBoundingClientRect();
      if (svgRect.width >= 90 || svgRect.height >= 90) return closestSvg;
      smallSvg = closestSvg;
    }

    const fallbackStart = smallSvg ? smallSvg.parentElement : hit;
    if (!fallbackStart || fallbackStart === sec) return null;
    const sem = findSemanticBlock(fallbackStart, sec);
    if (sem) return sem;
    const rawTable = fallbackStart.closest && fallbackStart.closest('table');
    const table =
      (rawTable && (rawTable.tagName || '').toLowerCase() === 'table' && sec.contains(rawTable) ? rawTable : null) ||
      findAncestorInSection(fallbackStart, sec, (el) => (el.tagName || '').toLowerCase() === 'table');
    if (table) return table;
    let cur = fallbackStart;
    while (cur && cur !== sec) {
      const tag = (cur.tagName || '').toLowerCase();
      if (tag !== 'style' && tag !== 'script') {
        const r = cur.getBoundingClientRect();
        if (r.width >= 20 && r.height >= 16) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function findExpandableParent(el, sec) {
    if (!el || !sec) return null;
    const sBlock = showcaseBlock(el);
    if (sBlock) return el === sBlock ? null : sBlock;
    const block = chartBlock(el);
    if (block) return el === block ? null : block;
    const er = el.getBoundingClientRect();
    let cur = el.parentElement;
    while (cur && cur !== sec) {
      const tag = (cur.tagName || '').toLowerCase();
      if (tag === 'header' || tag === 'footer' || cur.hasAttribute('data-chrome')) return null;
      const r = cur.getBoundingClientRect();
      const meaningfullyLarger = r.width > er.width + 24 || r.height > er.height + 24;
      const cs = getComputedStyle(cur);
      const hasBox =
        (cs.backgroundColor && cs.backgroundColor !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(cs.backgroundColor)) ||
        ['Top', 'Right', 'Bottom', 'Left'].some(
          (k) => parseFloat(cs['border' + k + 'Width']) > 0 && cs['border' + k + 'Style'] !== 'none',
        ) ||
        cs.display.includes('grid') ||
        cs.display.includes('flex') ||
        tag === 'table' ||
        tag === 'tr' ||
        tag === 'ul' ||
        tag === 'ol';
      if (meaningfullyLarger && hasBox && r.width < sec.getBoundingClientRect().width * 0.96) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  // Keep the pin relative to the original hit even when the selection expands to its parent.
  function pointGeometry() {
    const { id, hit, x, y } = pointAnchor;
    const origin = hit.getBoundingClientRect();
    const r = pointTargetEl === hit ? origin : pointTargetEl.getBoundingClientRect();
    return {
      anchorId: id,
      clickX: Math.round(origin.left + origin.width * x),
      clickY: Math.round(origin.top + origin.height * y),
      rect: {
        left: Math.round(r.left),
        top: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
    };
  }

  // Only send the position during scroll, resize or text selection. The full
  // block report also serializes HTML and runs overflow checks.
  function selectionRect(el) {
    const selection = el === editingEl && window.getSelection();
    const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
    const target = range && el.contains(range.commonAncestorContainer) ? range : el;
    const { left, top, width, height } = target.getBoundingClientRect();
    return { left, top, width, height };
  }

  function refreshAnchorGeometry() {
    if ((!pointAnchor && !selectedEl) || anchorFrame) return;
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = 0;
      if (!pointAnchor) {
        if (selectedEl?.isConnected) post({ type: 'block-geometry', rect: selectionRect(selectedEl) });
        return;
      }
      if (!pointAnchor.hit.isConnected || !pointTargetEl.isConnected) {
        clearPointTarget();
        post({ type: 'point-clear' });
        return;
      }
      post({ type: 'point-geometry', ...pointGeometry() });
    });
  }

  function reportPointPick(el, sec, slideIndex) {
    if (!el || !sec) return;
    const elementPath = buildElementIndexPath(el, sec);
    if (elementPath.length === 0) return;

    const sr = sec.getBoundingClientRect();
    const scale = sr.width ? 1920 / sr.width : 1;
    const r = el.getBoundingClientRect();
    const pr = (el.parentElement || sec).getBoundingClientRect();
    const cs = getComputedStyle(el);
    const pcs = getComputedStyle(el.parentElement || sec);
    const parentEl = findExpandableParent(el, sec);
    const parentPath = parentEl ? buildElementIndexPath(parentEl, sec) : [];

    const sBlock = showcaseBlock(el);
    const block = chartBlock(el);
    const managedRef = sBlock
      ? {
          blockId: sBlock.getAttribute('data-primitive-id'),
          partId: el.getAttribute('data-primitive-part') || undefined,
          compositionRevision: Number(sBlock.parentElement.getAttribute('data-primitive-revision')),
          compositionKey: sBlock.parentElement.getAttribute('data-primitive-key'),
        }
      : block
        ? {
            blockId: block.getAttribute('data-chart-id'),
            partId: el.getAttribute('data-chart-part') || undefined,
            compositionRevision: Number(block.parentElement.getAttribute('data-chart-revision')),
            compositionKey: block.parentElement.getAttribute('data-chart-key'),
          }
        : {};
    const assetRef = resolveManagedAssetIds(el, sec);
    post({
      type: 'point-pick',
      ...managedRef,
      ...assetRef,
      slideIndex,
      slideId: sec.getAttribute('data-slide-id') || undefined,
      ...pointGeometry(),
      elementPath,
      ...(parentPath.length > 0 ? { parentPath, parentRole: inferElementRole(parentEl) } : {}),
      tagName: (el.tagName || '').toLowerCase(),
      domPath: buildCompactDomPath(el, sec),
      inlineStyle: (el.getAttribute('style') || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      role: inferElementRole(el),
      text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 180),
      ...(el.tagName && el.tagName.toLowerCase() === 'image-slot' && el.id ? { slotId: el.id } : {}),
      outerHtmlSnippet: extractCleanOuterHtmlSnippet(el),
      boxMetrics: {
        x: Math.round((r.left - sr.left) * scale),
        y: Math.round((r.top - sr.top) * scale),
        width: Math.round(r.width * scale),
        height: Math.round(r.height * scale),
        parentWidth: Math.round(pr.width * scale),
        parentHeight: Math.round(pr.height * scale),
        display: pcs.display || '',
        ...(pcs.gridTemplateColumns && pcs.gridTemplateColumns !== 'none'
          ? { gridColumns: pcs.gridTemplateColumns }
          : {}),
        fontSize: Math.round(parseFloat(cs.fontSize) || 18),
        color: cs.color || '',
        backgroundColor: cs.backgroundColor || '',
      },
    });
  }

  function clearHover() {
    if (hoveredEl) {
      hoveredEl.removeAttribute('data-studio-hover');
      hoveredEl = null;
    }
  }

  function clearSelection(notify = true) {
    if (editingEl) finishEditing(true);
    if (selectedEl) {
      pauseSlotIfVideo(selectedEl);
      selectedEl.removeAttribute('data-studio-selected');
      selectedEl = null;
    }
    if (notify) post({ type: 'selection-cleared' });
  }

  function isEditableLeaf(el, sec) {
    if (!el || el === sec || !sec.contains(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (['svg', 'path', 'img', 'image-slot', 'script', 'style'].includes(tag)) return false;
    if (el.closest('svg, image-slot')) return false;
    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => (n.textContent || '').trim())
      .join('');
    if (!directText) return false;
    // Allow inline spans/strong/b/br inside headings or sentences, disallow nested block trees.
    return Array.from(el.children).every((c) => {
      const ct = c.tagName.toLowerCase();
      return ct === 'br' || ct === 'span' || ct === 'strong' || ct === 'b' || ct === 'em' || getComputedStyle(c).display === 'inline';
    });
  }

  function findSemanticBlock(target, sec) {
    if (!target || !sec || !sec.contains(target)) return null;
    const slot = target.closest && target.closest('image-slot');
    if (slot && sec.contains(slot)) return slot;
    let cur = target;
    while (cur && cur !== sec) {
      if (isEditableLeaf(cur, sec)) return cur;
      const cs = getComputedStyle(cur);
      const hasBg = cs.backgroundColor && cs.backgroundColor !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(cs.backgroundColor);
      const hasBorder = ['Top', 'Right', 'Bottom', 'Left'].some((k) => parseFloat(cs['border' + k + 'Width']) > 0 && cs['border' + k + 'Style'] !== 'none');
      if ((hasBg || hasBorder) && (cur.textContent || '').trim().length > 0 && (cur.textContent || '').trim().length < 280) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function detectStepGroupContainer(el, sec) {
    let cur = el;
    while (cur && cur !== sec) {
      const cs = getComputedStyle(cur);
      if (cs.display.includes('grid') || cs.display.includes('flex')) {
        const kids = Array.from(cur.children).filter((c) => {
          const k = getComputedStyle(c);
          return k.display !== 'none' && k.position !== 'absolute' && k.position !== 'fixed';
        });
        if (kids.length >= 3) {
          // Either paired step+arrow row or uniform repeat(N, 1fr) card grid
          const cols = cs.gridTemplateColumns ? cs.gridTemplateColumns.trim().split(/\s+/).length : 0;
          if (cols >= 3 || (cs.display.includes('flex') && !cs.flexDirection.startsWith('column') && kids.length >= 4)) {
            return cur;
          }
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function isSafeToDelete(el, sec) {
    if (!el || !sec || el === sec || !sec.contains(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'section' || tag === 'header' || tag === 'footer') return false;
    if (el.hasAttribute('data-chrome') || el.classList.contains('slide-header') || el.classList.contains('slide-footer')) {
      return false;
    }
    const directChildren = Array.from(sec.children).filter((c) => {
      const t = c.tagName.toLowerCase();
      return t !== 'style' && t !== 'script';
    });
    if (el.parentElement === sec && directChildren.length <= 1) return false;
    return true;
  }

  function buildCompactDomPath(el, sec) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur !== sec && cur.nodeType === 1 && depth < 8) {
      const tag = cur.tagName.toLowerCase();
      let seg = tag;
      if (cur.id) {
        seg += '#' + cur.id;
        parts.unshift(seg);
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        let sameTagCount = 0;
        let idx = 0;
        for (let i = 0; i < parent.children.length; i++) {
          const ch = parent.children[i];
          if (ch.tagName === cur.tagName) {
            sameTagCount++;
            if (ch === cur) idx = sameTagCount;
          }
        }
        if (sameTagCount > 1 && idx > 0) {
          seg += `:nth-of-type(${idx})`;
        }
      }
      parts.unshift(seg);
      cur = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function extractCleanOuterHtmlSnippet(el) {
    try {
      const clone = el.cloneNode(true);
      const scrub = (node) => {
        if (!node || node.nodeType !== 1) return;
        node.removeAttribute('contenteditable');
        node.removeAttribute('spellcheck');
        for (const attr of Array.from(node.attributes)) {
          if (
            attr.name === 'data-studio-selected' ||
            attr.name === 'data-studio-hover' ||
            attr.name === 'data-studio-overflow' ||
            attr.name === 'data-studio-point-hover' ||
            attr.name === 'data-studio-point-target'
          ) {
            node.removeAttribute(attr.name);
          }
        }
        for (let i = 0; i < node.children.length; i++) scrub(node.children[i]);
      };
      scrub(clone);
      let html = (clone.outerHTML || '').replace(/\s+/g, ' ').trim();
      if (html.length > 600) {
        html = html.slice(0, 597) + '...';
      }
      return html;
    } catch {
      return '';
    }
  }

  function summarizeBlock(el, sec) {
    const tagName = (el.tagName || '').toLowerCase();
    const domPath = buildCompactDomPath(el, sec);
    const inlineStyle = (el.getAttribute('style') || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const outerHtmlSnippet = extractCleanOuterHtmlSnippet(el);

    if (tagName === 'image-slot') {
      const placeholder = el.getAttribute('placeholder') || el.id || '配图槽位';
      const src = el.getAttribute('src') || '';
      const isVideo =
        typeof el.isVideoSlot === 'function'
          ? el.isVideoSlot()
          : (el.getAttribute('media') || '').toLowerCase() === 'video' || /\.(?:mp4|m4v|webm|mov)(?:[?#].*)?$/i.test(src);
      const parseBool = (attr, fallback) => {
        const raw = el.getAttribute(attr);
        if (raw === null) return fallback;
        const v = raw.trim().toLowerCase();
        if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
        if (v === '1' || v === 'true' || v === 'yes' || v === 'on' || v === '') return true;
        return fallback;
      };
      const rawFit = (el.getAttribute('fit') || '').toLowerCase();
      const rawDur = parseFloat(el.getAttribute('data-duration') || '');
      return {
        kind: 'image-slot',
        slotId: el.id || '',
        label: `${isVideo ? '视频' : '配图'} · ${placeholder.slice(0, 18)}`,
        text: el.getAttribute('data-prompt') || placeholder,
        tagName,
        domPath,
        inlineStyle,
        outerHtmlSnippet,
        src,
        media: isVideo ? 'video' : 'image',
        poster: el.getAttribute('poster') || '',
        autoplay: isVideo ? parseBool('autoplay', true) : undefined,
        loop: isVideo ? parseBool('loop', false) : undefined,
        muted: isVideo ? parseBool('muted', false) : undefined,
        fit: rawFit === 'cover' || rawFit === 'contain' ? rawFit : isVideo ? 'contain' : undefined,
        durationSec: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : undefined,
        playing: isVideo && typeof el.isVideoPlaying === 'function' ? el.isVideoPlaying() : false,
        userSource: el.getAttribute('data-source') === 'user',
        placeholder,
        canStepGroup: false,
        canDelete: isSafeToDelete(el, sec),
      };
    }
    const raw = (el.textContent || '').trim().replace(/\s+/g, ' ');
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize) || 24;
    let role = '文本块';
    if (fs >= 44) role = '页面标题';
    else if (raw.startsWith('结论') || (el.parentElement && (el.parentElement.textContent || '').trim().startsWith('结论'))) role = '结论条';
    else if (fs >= 26 && parseInt(cs.fontWeight, 10) >= 700) role = '模块小标题';
    const snippet = raw.slice(0, 22);
    return {
      kind: 'element',
      label: snippet ? `${role} · ${snippet}` : role,
      text: raw.slice(0, 180),
      tagName,
      domPath,
      inlineStyle,
      outerHtmlSnippet,
      canEditText: isEditableLeaf(el, sec),
      canStepGroup: Boolean(detectStepGroupContainer(el, sec)),
      canDelete: isSafeToDelete(el, sec),
      fontSize: Math.round(fs),
    };
  }

  function reportSelection(el, sec, slideIndex) {
    if (!el || !sec) return;
    const info = summarizeBlock(el, sec);
    const issues = checkLiveSlide(sec);
    const elOverflow = el.hasAttribute('data-studio-overflow') || Boolean(el.querySelector && el.querySelector('[data-studio-overflow]'));
    post(
      Object.assign({}, info, {
        type: 'block-selected',
        slideIndex,
        hasOverflow: elOverflow,
        issues,
        rect: selectionRect(el),
      }),
    );
  }

  function finishEditing(commit) {
    if (!editingEl) return;
    const el = editingEl;
    editingEl = null;
    const stage = getStage();
    const sections = getSections();
    const sec = el.closest('section');
    const slideIndex = sec ? sections.indexOf(sec) : stage ? stage.index : 0;
    el.removeAttribute('contenteditable');
    el.removeAttribute('spellcheck');
    if (!sec) return;
    const cleanHtml = serializeCleanSection(sec);
    if (!commit) {
      const tpl = document.createElement('template');
      tpl.innerHTML = editingStartHtml;
      sanitizeDomTree(tpl.content);
      if (tpl.content.firstElementChild) {
        sec.replaceWith(document.importNode(tpl.content.firstElementChild, true));
      }
      return;
    }
    const issues = checkLiveSlide(sec);
    if (cleanHtml !== editingStartHtml) {
      post({
        type: 'section-edited',
        slideIndex,
        sectionHtml: cleanHtml,
        issues,
      });
    }
    if (selectedEl && sec.contains(selectedEl)) {
      reportSelection(selectedEl, sec, slideIndex);
    }
  }

  function applyMode(nextMode) {
    currentMode = nextMode;
    ensureStyle();
    document.documentElement.setAttribute('data-studio-mode', nextMode);
    const useLightStage = nextMode !== 'present' && !isInspect;
    document.documentElement.style.background = useLightStage ? '#efede8' : '';
    const stage = getStage();
    if (stage) {
      if (useLightStage) {
        stage.setAttribute('data-studio-light', '');
        stage.setAttribute('data-studio-scroll', '');
      } else {
        stage.removeAttribute('data-studio-light');
        stage.removeAttribute('data-studio-scroll');
      }
      if (nextMode === 'present' && params.get('mode') === 'present') {
        stage.setAttribute('no-rail', '');
      }
    }
    if (nextMode !== 'edit') {
      setPointMode(false);
      clearHover();
      clearSelection(false);
      if (nextMode === 'preview') pauseAllVideos(false);
    }
    if (nextMode === 'present') {
      window.postMessage({ __omelette_presenting: true, __omelette_preview_mode: false }, '*');
    } else if (nextMode === 'preview') {
      window.postMessage({ __omelette_presenting: false, __omelette_preview_mode: true }, '*');
    } else {
      window.postMessage({ __omelette_presenting: false, __omelette_preview_mode: false }, '*');
    }
  }

  // Hover & click interactions in Edit mode (works across every visible slide in continuous scroll mode)
  document.addEventListener(
    'mousemove',
    (e) => {
      if (currentMode !== 'edit' || editingEl) return;
      const stage = getStage();
      if (!stage) return;
      const sections = getSections();
      const path = e.composedPath ? e.composedPath() : [e.target];
      const sec =
        path.find((n) => n && n.tagName === 'SECTION' && sections.includes(n)) ||
        sections[stage.index];
      if (!sec || sec.getAttribute('data-studio-generating') === '1') {
        clearHover();
        clearPointHover();
        return;
      }
      const hit = path.find((n) => n && n.nodeType === 1 && sec.contains(n));
      if (pointMode) {
        const target = hit ? findPointTarget(hit, sec) : null;
        if (target === pointHoveredEl) return;
        clearPointHover();
        if (target && target !== pointTargetEl) {
          pointHoveredEl = target;
          pointHoveredEl.setAttribute('data-studio-point-hover', '');
        }
        return;
      }
      const block = hit ? findSemanticBlock(hit, sec) : null;
      if (block === hoveredEl) return;
      clearHover();
      if (block && block !== selectedEl) {
        hoveredEl = block;
        hoveredEl.setAttribute('data-studio-hover', '');
      }
    },
    { passive: true },
  );

  document.addEventListener(
    'click',
    (e) => {
      if (currentMode !== 'edit') return;
      const stage = getStage();
      if (!stage) return;
      const sections = getSections();
      const path = e.composedPath ? e.composedPath() : [e.target];
      // Let <image-slot>'s internal Replace / Edit buttons pass through untouched.
      if (path.some((n) => n && n.getAttribute && n.getAttribute('data-dc-edit-transparent') !== null)) return;

      const sec = path.find((n) => n && n.tagName === 'SECTION' && sections.includes(n));
      if (!sec) {
        if (pointMode) {
          clearPointTarget();
          post({ type: 'point-clear' });
          return;
        }
        clearSelection(true);
        return;
      }

      const slideIndex = sections.indexOf(sec);
      if (slideIndex >= 0 && slideIndex !== stage.index) {
        if (typeof stage.selectSlideInPlace === 'function') stage.selectSlideInPlace(slideIndex);
        else stage.goTo(slideIndex);
      }
      if (sec.getAttribute('data-studio-generating') === '1') {
        if (pointMode) {
          clearPointTarget();
          post({ type: 'point-clear' });
        } else {
          clearSelection(true);
        }
        return;
      }
      const targetIndex = slideIndex >= 0 ? slideIndex : stage.index;

      const hit = path.find((n) => n && n.nodeType === 1 && sec.contains(n));
      if (!hit) {
        if (pointMode) {
          clearPointTarget();
          post({ type: 'point-clear' });
          return;
        }
        clearSelection(true);
        return;
      }

      // Dedicated Point-and-Edit Mode: isolate cleanly from normal editing, pick target & report exact mouse point
      if (pointMode) {
        e.preventDefault();
        e.stopPropagation();
        const target = findPointTarget(hit, sec);
        if (!target) {
          clearPointTarget();
          post({ type: 'point-clear' });
          return;
        }
        clearPointHover();
        clearPointTarget();
        pointTargetEl = target;
        pointTargetEl.setAttribute('data-studio-point-target', '');
        const r = target.getBoundingClientRect();
        pointAnchor = {
          id: ++pointSequence,
          hit: target,
          x: (e.clientX - r.left) / (r.width || 1),
          y: (e.clientY - r.top) / (r.height || 1),
        };
        reportPointPick(target, sec, targetIndex);
        return;
      }

      if (chartBlock(hit) || showcaseBlock(hit)) {
        // Allow clicking a video slot inside a showcase window so video playback controls still work
        const vSlot = hit.closest && hit.closest('image-slot[media="video"]');
        if (!vSlot) {
          if (editingEl) finishEditing(true);
          clearSelection(true);
          post({ type: 'chart-hint' });
          return;
        }
      }
      const slot = hit.closest && hit.closest('image-slot');
      if (slot && sec.contains(slot)) {
        const hasSrc = Boolean((slot.getAttribute('src') || '').trim() || slot.hasAttribute('data-filled'));
        if (!hasSrc) {
          e.preventDefault();
          e.stopPropagation();
        }
        if (editingEl) finishEditing(true);
        if (selectedEl && selectedEl !== slot) {
          pauseSlotIfVideo(selectedEl);
          selectedEl.removeAttribute('data-studio-selected');
        }
        selectedEl = slot;
        clearHover();
        slot.setAttribute('data-studio-selected', '');
        reportSelection(slot, sec, targetIndex);
        return;
      }

      const block = findSemanticBlock(hit, sec);
      if (!block) {
        clearSelection(true);
        return;
      }

      if (editingEl && editingEl !== block) {
        finishEditing(true);
      }

      if (selectedEl && selectedEl !== block) {
        pauseSlotIfVideo(selectedEl);
        selectedEl.removeAttribute('data-studio-selected');
      }
      selectedEl = block;
      clearHover();
      block.setAttribute('data-studio-selected', '');

      // Clicking an editable text leaf enters inline plaintext editing right away!
      if (isEditableLeaf(block, sec) && editingEl !== block) {
        editingStartHtml = serializeCleanSection(sec);
        editingEl = block;
        block.setAttribute('contenteditable', 'plaintext-only');
        block.setAttribute('spellcheck', 'false');
        block.focus({ preventScroll: true });
        const onBlur = () => {
          block.removeEventListener('blur', onBlur);
          if (editingEl === block) finishEditing(true);
        };
        block.addEventListener('blur', onBlur);
      }

      reportSelection(block, sec, targetIndex);
    },
    true,
  );

  window.addEventListener(
    'keydown',
    (e) => {
      if (currentMode !== 'present' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey &&
          !e.isComposing && e.keyCode !== 229 && !e.defaultPrevented && (e.key || '').toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) post({ type: 'open-search' });
        return;
      }
      if (editingEl) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finishEditing(false);
          clearSelection(true);
        } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          e.stopPropagation();
          editingEl.blur();
        }
        return;
      }
      if (currentMode === 'edit' && pointMode && e.key === 'Escape') {
        if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        post({ type: 'point-escape' });
        return;
      }
      if (currentMode === 'edit' && (e.metaKey || e.ctrlKey) && !e.altKey) {
        const key = (e.key || '').toLowerCase();
        if (key === 'z') {
          e.preventDefault();
          e.stopPropagation();
          const stage = getStage();
          post({ type: e.shiftKey ? 'redo-slide' : 'undo-slide', slideIndex: stage ? stage.index || 0 : 0 });
          return;
        }
        if (key === 'y' && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          const stage = getStage();
          post({ type: 'redo-slide', slideIndex: stage ? stage.index || 0 : 0 });
          return;
        }
      }
      if (currentMode === 'present') {
        if (e.key === 'Escape' || e.key === 'q' || e.key === 'Q') {
          e.preventDefault();
          post({ type: 'present-exit' });
        } else if (e.key === 'b' || e.key === 'B' || e.key === '.') {
          e.preventDefault();
          post({ type: 'present-blackout' });
        }
      }
    },
    true,
  );

  const DANGEROUS_SELECTOR =
    'script, iframe, frame, frameset, object, embed, applet, base, meta, link, portal, foreignObject, math, noscript, noembed, noframes, xmp, use, set, animate, animateTransform, animateMotion, handler, discard';
  const URL_ATTR_SET = new Set([
    'href',
    'src',
    'xlink:href',
    'action',
    'formaction',
    'poster',
    'data',
    'dynsrc',
    'lowsrc',
  ]);
  const SRCSET_ATTR_SET = new Set(['srcset', 'imagesrcset']);
  const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:[;,]|$)/i;

  function hasRelativeParentTraversal(normalizedUrl) {
    if (normalizedUrl.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(normalizedUrl)) {
      return false;
    }
    const pathOnly = normalizedUrl.split(/[?#]/, 1)[0];
    if (!pathOnly) return false;
    let decoded = pathOnly;
    for (let pass = 0; pass < 3; pass += 1) {
      const next = decoded.replace(/%[0-9a-f]{2}/gi, (hex) =>
        String.fromCharCode(parseInt(hex.slice(1), 16)),
      );
      if (next === decoded) break;
      decoded = next;
    }
    const compactDecoded = decoded.replace(/[\u0000-\u0020\u007f]+/g, '');
    if (compactDecoded.startsWith('/') || compactDecoded.startsWith('\\')) return true;
    return compactDecoded.split(/[/\\]/).some((seg) => seg === '..');
  }

  function isDangerousDomUrl(raw) {
    const normalized = String(raw || '').replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
    if (!normalized) return false;
    if (/^(?:javascript|vbscript|studio|file):/i.test(normalized)) return true;
    if (normalized.startsWith('//') || normalized.startsWith('/') || normalized.startsWith('\\')) return true;
    if (/^data:/i.test(normalized)) return !SAFE_DATA_IMAGE_RE.test(normalized);
    if (hasRelativeParentTraversal(normalized)) return true;
    return false;
  }

  function parseSrcsetCandidates(raw) {
    const s = String(raw || '');
    const out = [];
    let i = 0;
    const n = s.length;
    while (i < n) {
      while (i < n && /[\s,]/.test(s[i])) i += 1;
      if (i >= n) break;
      const urlStart = i;
      if (s.slice(i, i + 5).toLowerCase() === 'data:') {
        while (i < n && !/\s/.test(s[i])) i += 1;
        let url = s.slice(urlStart, i);
        let trailingComma = false;
        while (url.endsWith(',')) {
          url = url.slice(0, -1);
          trailingComma = true;
        }
        let descriptor = '';
        if (!trailingComma) {
          while (i < n && /\s/.test(s[i])) i += 1;
          const descStart = i;
          while (i < n && s[i] !== ',') i += 1;
          descriptor = s.slice(descStart, i).trim();
          if (i < n && s[i] === ',') i += 1;
        }
        if (url) out.push({ url, descriptor });
      } else {
        while (i < n && !/[\s,]/.test(s[i])) i += 1;
        const url = s.slice(urlStart, i);
        while (i < n && /\s/.test(s[i])) i += 1;
        let descriptor = '';
        if (i < n && s[i] === ',') {
          i += 1;
        } else {
          const descStart = i;
          while (i < n && s[i] !== ',') i += 1;
          descriptor = s.slice(descStart, i).trim();
          if (i < n && s[i] === ',') i += 1;
        }
        if (url) out.push({ url, descriptor });
      }
    }
    return out;
  }

  function sanitizeSrcsetAttr(raw) {
    const candidates = parseSrcsetCandidates(raw);
    const safe = [];
    for (const c of candidates) {
      if (!isDangerousDomUrl(c.url)) {
        safe.push(c.descriptor ? c.url + ' ' + c.descriptor : c.url);
      }
    }
    return safe.join(', ');
  }

  function isDangerousDomStyle(raw) {
    const decommented = String(raw || '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\\([0-9a-f]{1,6})\s?/gi, (_m, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      });
    const compact = decommented.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
    return /(?:javascript|vbscript|studio|file):|url\(['"]?(?:\/|\\)|expression\(|-moz-binding|behavior:url|@import|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)/i.test(compact);
  }

  // Strip dangerous executable nodes, foreign <style>, nested <template> payloads, and active attributes.
  function sanitizeDomTree(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll(DANGEROUS_SELECTOR).forEach((n) => n.remove());
    root.querySelectorAll('*').forEach((el) => {
      if (el.tagName && el.tagName.toLowerCase() === 'style' && el.namespaceURI && el.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
        el.remove();
        return;
      }
      if (el.tagName && el.tagName.toLowerCase() === 'template' && el.content) {
        sanitizeDomTree(el.content);
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (/^on[a-z]/i.test(name) || name === 'srcdoc') {
          el.removeAttribute(attr.name);
        } else if (SRCSET_ATTR_SET.has(name)) {
          const cleaned = sanitizeSrcsetAttr(attr.value);
          if (cleaned) el.setAttribute(attr.name, cleaned);
          else el.removeAttribute(attr.name);
        } else if (URL_ATTR_SET.has(name) && isDangerousDomUrl(attr.value)) {
          el.removeAttribute(attr.name);
        } else if (name === 'style' && isDangerousDomStyle(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    });
  }

  // Keep floating toolbar play/pause state in sync when a preview video plays, pauses, or ends.
  document.addEventListener('image-slot:video-state', (e) => {
    const slot = e.target && e.target.tagName && e.target.tagName.toLowerCase() === 'image-slot'
      ? e.target
      : document.getElementById(e.detail && e.detail.id);
    if (slot && selectedEl === slot && currentMode === 'edit') {
      const stage = getStage();
      const sec = slot.closest('section');
      const fallbackIdx = stage && typeof stage.index === 'number' ? stage.index : 0;
      const idx = sec ? getSections().indexOf(sec) : fallbackIdx;
      if (sec) reportSelection(slot, sec, idx >= 0 ? idx : fallbackIdx);
    }
  });

  // Pause preview video when deselecting a slot in edit mode.
  function pauseSlotIfVideo(el) {
    if (el && el.tagName && el.tagName.toLowerCase() === 'image-slot' && typeof el.pauseVideo === 'function') {
      el.pauseVideo({ reset: false });
    }
  }

  function pauseAllVideos(reset = false) {
    document.querySelectorAll('image-slot').forEach((slot) => {
      if (typeof slot.pauseVideo === 'function') slot.pauseVideo({ reset });
    });
  }

  // Forward video drops on <image-slot> to host with the dropped File so it can ingest directly without a picker.
  document.addEventListener('image-slot:drop-video', (e) => {
    const slotId = e.detail && e.detail.id;
    const file = e.detail && e.detail.file;
    if (!slotId) return;
    post({ type: 'drop-slot-video', slotId, file: file || undefined });
  });

  // Cross-frame drag & drop from host Asset Library cards directly onto <image-slot> (zero-LLM instant placement).
  // Uses capture phase so we intercept before <image-slot>'s own bubble-phase file drop listener calls stopPropagation().
  const AURO_ASSET_DRAG_MIME = 'application/x-auro-asset-id';
  const AURO_ASSET_TEXT_PREFIX = 'auro-asset:';
  const SAFE_DRAG_ASSET_ID_RE = /^ast_[a-zA-Z0-9_-]{1,60}$/;
  let activeAssetDropSlot = null;

  function clearActiveAssetDropSlot() {
    if (activeAssetDropSlot) {
      activeAssetDropSlot.removeAttribute('data-over');
      activeAssetDropSlot = null;
    }
  }

  function hasAssetDragMime(dt) {
    if (!dt || !dt.types) return false;
    try {
      return Array.from(dt.types).some((t) => String(t).toLowerCase() === AURO_ASSET_DRAG_MIME);
    } catch {
      return false;
    }
  }

  function readDraggedAssetId(dt) {
    if (!dt || typeof dt.getData !== 'function') return '';
    try {
      const direct = String(dt.getData(AURO_ASSET_DRAG_MIME) || '').trim();
      if (SAFE_DRAG_ASSET_ID_RE.test(direct)) return direct;
      const plain = String(dt.getData('text/plain') || '').trim();
      if (plain.startsWith(AURO_ASSET_TEXT_PREFIX)) {
        const fallback = plain.slice(AURO_ASSET_TEXT_PREFIX.length).trim();
        if (SAFE_DRAG_ASSET_ID_RE.test(fallback)) return fallback;
      }
    } catch {}
    return '';
  }

  function findDroppableImageSlot(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    let slot = null;
    for (let i = 0; i < path.length; i += 1) {
      const node = path[i];
      if (node && node.nodeType === 1 && (node.tagName || '').toLowerCase() === 'image-slot') {
        slot = node;
        break;
      }
    }
    if (!slot && e.target && typeof e.target.closest === 'function') {
      slot = e.target.closest('image-slot');
    }
    if (!slot || !slot.id || (typeof slot.hasAttribute === 'function' && slot.hasAttribute('data-showcase-crop'))) {
      return null;
    }
    const sec = typeof slot.closest === 'function' ? slot.closest('section') : null;
    if (sec && typeof sec.getAttribute === 'function' && sec.getAttribute('data-studio-generating') === '1') {
      return null;
    }
    return slot;
  }

  function handleAssetDragEnterOrOver(e) {
    if (!hasAssetDragMime(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const slot = currentMode === 'edit' ? findDroppableImageSlot(e) : null;
    if (slot) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      if (activeAssetDropSlot && activeAssetDropSlot !== slot) {
        activeAssetDropSlot.removeAttribute('data-over');
      }
      activeAssetDropSlot = slot;
      slot.setAttribute('data-over', '');
    } else {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
      clearActiveAssetDropSlot();
    }
  }

  document.addEventListener('dragenter', handleAssetDragEnterOrOver, true);
  document.addEventListener('dragover', handleAssetDragEnterOrOver, true);

  document.addEventListener(
    'dragleave',
    (e) => {
      if (!hasAssetDragMime(e.dataTransfer)) return;
      e.stopPropagation();
      if (!activeAssetDropSlot) return;
      const rel = e.relatedTarget;
      if (!rel || (typeof activeAssetDropSlot.contains === 'function' && !activeAssetDropSlot.contains(rel))) {
        clearActiveAssetDropSlot();
      }
    },
    true,
  );

  document.addEventListener(
    'drop',
    (e) => {
      const hasMime = hasAssetDragMime(e.dataTransfer);
      const assetId = readDraggedAssetId(e.dataTransfer);
      if (!hasMime && !assetId) return;
      e.preventDefault();
      e.stopPropagation();
      const slot = findDroppableImageSlot(e);
      clearActiveAssetDropSlot();
      if (currentMode === 'edit' && slot && assetId) {
        slot.removeAttribute('data-over');
        post({ type: 'slot-asset-drop', slotId: slot.id, assetId });
      }
    },
    true,
  );

  window.addEventListener('dragend', clearActiveAssetDropSlot, true);

  // Forward <image-slot>'s Replace button ("image-slot:pick") to Studio's AI/Local Image or Video Picker.
  document.addEventListener('image-slot:pick', (e) => {
    const stage = getStage();
    const sections = getSections();
    const slot = e.target && e.target.tagName && e.target.tagName.toLowerCase() === 'image-slot' ? e.target : document.getElementById(e.detail && e.detail.id);
    const sec = slot && slot.closest ? slot.closest('section') : null;
    const slideIndex = sec ? sections.indexOf(sec) : stage ? stage.index : 0;
    const slotSrc = (slot && slot.getAttribute('src')) || '';
    const isVideo = Boolean(
      slot &&
        (typeof slot.isVideoSlot === 'function'
          ? slot.isVideoSlot()
          : (slot.getAttribute('media') || '').toLowerCase() === 'video' ||
            /\.(?:mp4|m4v|webm|mov|ogv)(?:[?#].*)?$/i.test(slotSrc) ||
            /^data:video\//i.test(slotSrc)),
    );
    post({
      type: 'pick-slot',
      slotId: (e.detail && e.detail.id) || (slot && slot.id) || '',
      media: isVideo ? 'video' : 'image',
      slideIndex,
      prompt: (slot && slot.getAttribute('data-prompt')) || '',
      placeholder: (slot && slot.getAttribute('placeholder')) || '',
      userSource: Boolean(slot && slot.getAttribute('data-source') === 'user'),
    });
  });

  function bindDeckStage() {
    const stage = getStage();
    if (!stage || stage.__studioBound) return;
    stage.__studioBound = true;

    // The scroll container is inside deck-stage's shadow root. Its scroll events don't bubble out.
    const viewport = stage.shadowRoot?.querySelector('.stage');
    viewport?.addEventListener('scroll', refreshAnchorGeometry, { passive: true });
    window.addEventListener('resize', refreshAnchorGeometry);
    document.addEventListener('selectionchange', () => {
      if (editingEl) refreshAnchorGeometry();
    });
    if (viewport && typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(refreshAnchorGeometry).observe(viewport);
    }
    stage.addEventListener('slidechange', (e) => {
      clearHover();
      clearPointHover();
      if (pointAnchor) clearPointTarget();
      if (selectedEl) clearSelection(true);
      const sec = getSections()[e.detail.index];
      const issues = currentMode === 'edit' && sec ? checkLiveSlide(sec) : [];
      post({
        type: 'slidechange',
        index: e.detail.index,
        total: e.detail.total,
        reason: e.detail.reason,
        issues,
      });
    });

    stage.addEventListener('dc-op', (e) => {
      // Wait a microtask so <deck-stage>'s local DOM mutation (reorder / duplicate / delete / skip) finishes first.
      queueMicrotask(() => {
        const secs = getSections().map(serializeCleanSection);
        post({
          type: 'deck-mutated',
          op: e.detail,
          activeIndex: stage.index,
          sections: secs,
        });
      });
    });

    applyMode(currentMode);
    post({
      type: 'ready',
      index: stage.index || 0,
      total: getSections().length,
    });
  }

  // Host commands from StudioPage or StagePlayer
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const d = e.data;
    if (!d || typeof d.__studioCmd !== 'string') return;
    const stage = getStage();
    switch (d.__studioCmd) {
      case 'set-mode':
        applyMode(d.mode || 'edit');
        break;
      case 'set-point-mode':
        setPointMode(Boolean(d.active));
        break;
      case 'clear-point-target':
        clearPointHover();
        clearPointTarget();
        break;
      case 'expand-point-target': {
        if (!pointMode || !pointAnchor || pointAnchor.id !== d.anchorId) break;
        const sec = pointTargetEl.closest('section');
        const index = getSections().indexOf(sec);
        const nextEl = index >= 0 && findExpandableParent(pointTargetEl, sec);
        if (nextEl) {
          clearPointHover();
          pointTargetEl.removeAttribute('data-studio-point-target');
          pointTargetEl = nextEl;
          pointTargetEl.setAttribute('data-studio-point-target', '');
          reportPointPick(nextEl, sec, index);
        }
        break;
      }
      case 'goto':
        if (stage && typeof d.index === 'number') stage.goTo(d.index);
        break;
      case 'step':
        if (stage && typeof d.delta === 'number') {
          if (d.delta > 0) stage.next();
          else if (d.delta < 0) stage.prev();
        }
        break;
      case 'clear-selection':
        clearSelection(false);
        break;
      case 'adjust-font-size': {
        if (currentMode !== 'edit' || !selectedEl || selectedEl.tagName.toLowerCase() === 'image-slot') break;
        const delta = Number(d.deltaPx) || 0;
        if (!delta) break;
        if (editingEl) finishEditing(true);
        const sec = selectedEl.closest('section');
        const sections = getSections();
        const slideIndex = sec ? sections.indexOf(sec) : stage ? stage.index || 0 : 0;
        if (!sec || slideIndex < 0) break;

        const clampFs = (v) => Math.max(12, Math.min(140, Math.round(v)));
        const curFs = parseFloat(getComputedStyle(selectedEl).fontSize) || 24;
        selectedEl.style.fontSize = `${clampFs(curFs + delta)}px`;

        // If a card/container block was selected, also nudge descendant elements that carry an explicit inline font-size.
        if (!isEditableLeaf(selectedEl, sec)) {
          selectedEl.querySelectorAll('*').forEach((child) => {
            if (child.style && child.style.fontSize) {
              const cfs = parseFloat(getComputedStyle(child).fontSize) || 20;
              child.style.fontSize = `${clampFs(cfs + delta)}px`;
            }
          });
        }

        const issues = checkLiveSlide(sec);
        post({
          type: 'section-edited',
          slideIndex,
          sectionHtml: serializeCleanSection(sec),
          reason: delta > 0 ? '调大字号' : '调小字号',
          issues,
        });
        reportSelection(selectedEl, sec, slideIndex);
        break;
      }
      case 'delete-selected': {
        if (currentMode !== 'edit' || !selectedEl) break;
        const targetEl = selectedEl;
        if (editingEl) {
          editingEl.removeAttribute('contenteditable');
          editingEl.removeAttribute('spellcheck');
          editingEl = null;
        }
        const sec = targetEl.closest('section');
        const sections = getSections();
        const slideIndex = sec ? sections.indexOf(sec) : stage ? stage.index || 0 : 0;
        if (!sec || slideIndex < 0 || !isSafeToDelete(targetEl, sec)) break;
        clearHover();
        targetEl.removeAttribute('data-studio-selected');
        selectedEl = null;
        targetEl.remove();
        const issues = checkLiveSlide(sec);
        post({
          type: 'section-edited',
          slideIndex,
          sectionHtml: serializeCleanSection(sec),
          reason: '删除画布元素',
          issues,
        });
        post({ type: 'selection-cleared' });
        break;
      }
      case 'open-local-file': {
        const slot = d.slotId ? document.getElementById(d.slotId) : null;
        if (slot && typeof slot.openFilePicker === 'function') slot.openFilePicker();
        break;
      }
      case 'enter-reframe': {
        const slot = d.slotId ? document.getElementById(d.slotId) : null;
        if (slot && typeof slot._enterReframe === 'function') slot._enterReframe();
        break;
      }
      case 'toggle-slot-video': {
        const slot = d.slotId ? document.getElementById(d.slotId) : null;
        if (slot && typeof slot.toggleVideo === 'function') {
          if (currentMode === 'edit' && selectedEl !== slot) {
            if (selectedEl) {
              pauseSlotIfVideo(selectedEl);
              selectedEl.removeAttribute('data-studio-selected');
            }
            selectedEl = slot;
            slot.setAttribute('data-studio-selected', '');
          }
          slot.toggleVideo();
          if (selectedEl === slot && currentMode === 'edit') {
            const sec = slot.closest('section');
            const fallbackIdx = stage && typeof stage.index === 'number' ? stage.index : 0;
            const idx = sec ? getSections().indexOf(sec) : fallbackIdx;
            if (sec) reportSelection(slot, sec, idx >= 0 ? idx : fallbackIdx);
          }
        }
        break;
      }
      case 'pause-all-videos': {
        pauseAllVideos(Boolean(d.reset));
        break;
      }
      case 'replace-section': {
        const secs = getSections();
        const target = secs[d.index];
        if (target && typeof d.sectionHtml === 'string') {
          const selectionAffected = Boolean(
            (selectedEl && (target.contains(selectedEl) || !selectedEl.isConnected)) ||
              (editingEl && (target.contains(editingEl) || !editingEl.isConnected)),
          );
          clearHover();
          clearPointHover();
          if (pointTargetEl && target.contains(pointTargetEl)) {
            clearPointTarget();
            post({ type: 'point-clear' });
          }
          if (selectionAffected) {
            clearSelection(true);
          }
          const tpl = document.createElement('template');
          tpl.innerHTML = d.sectionHtml.trim();
          sanitizeDomTree(tpl.content);
          const nextSec = tpl.content.querySelector('section');
          if (nextSec) {
            const imported = document.importNode(nextSec, true);
            if (target.hasAttribute('data-deck-active')) imported.setAttribute('data-deck-active', '');
            target.replaceWith(imported);
            if (imported.querySelector('image-slot')) {
              document.dispatchEvent(new CustomEvent('image-slot:reload-sidecar'));
            }
            if (stage && typeof stage._collectSlides === 'function') {
              stage._collectSlides();
              if (typeof stage._fit === 'function') stage._fit();
              stage._applyIndex({ showOverlay: false, broadcast: false, reason: 'mutation' });
            }
            const issues = currentMode === 'edit' ? checkLiveSlide(imported) : [];
            post({ type: 'section-replaced', index: d.index, issues });
          }
        }
        break;
      }
      // The saved deck after a rail edit or a chrome change (page numbers, brand, logo). The canvas
      // already shows the new order, so only sections whose content differs are swapped, and the
      // canvas keeps its place instead of reloading.
      case 'sync-sections': {
        if (!Array.isArray(d.sections)) break;
        const secs = getSections();
        if (!stage || secs.length !== d.sections.length) {
          location.reload();
          break;
        }
        // Parsed inside a <template>, so images and slots in the incoming markup stay inert
        const tpl = document.createElement('template');
        let changed = 0;
        let activeChanged = false;
        secs.forEach((target, i) => {
          const html = d.sections[i];
          if (typeof html !== 'string') return;
          tpl.innerHTML = html.trim();
          sanitizeDomTree(tpl.content);
          const incoming = tpl.content.querySelector('section');
          if (!incoming || serializeCleanSection(incoming) === serializeCleanSection(target)) return;
          if (pointTargetEl && target.contains(pointTargetEl)) {
            clearPointTarget();
            post({ type: 'point-clear' });
          }
          if (!changed) {
            clearHover();
            clearSelection(true);
          }
          const nextSec = document.importNode(incoming, true);
          if (target.hasAttribute('data-deck-active')) {
            nextSec.setAttribute('data-deck-active', '');
            activeChanged = true;
          }
          target.replaceWith(nextSec);
          changed += 1;
        });
        if (changed && typeof stage._collectSlides === 'function') {
          if (document.querySelector('image-slot')) {
            document.dispatchEvent(new CustomEvent('image-slot:reload-sidecar'));
          }
          stage._collectSlides();
          stage._applyIndex({ showOverlay: false, broadcast: false, reason: 'api' });
        }
        if (activeChanged) {
          const active = getSections()[stage.index || 0];
          post({ type: 'section-replaced', index: stage.index || 0, issues: currentMode === 'edit' ? checkLiveSlide(active) : [] });
        }
        break;
      }
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      ensureStyle();
      customElements.whenDefined('deck-stage').then(bindDeckStage);
    });
  } else {
    ensureStyle();
    customElements.whenDefined('deck-stage').then(bindDeckStage);
  }
})();
