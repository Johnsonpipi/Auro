import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as vm from 'node:vm';
import ts from 'typescript';

const noop = () => {};

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ComputedStyleStub {
  display: string;
  fontSize: string;
  fontWeight: string;
  color: string;
  backgroundColor: string;
  backgroundImage: string;
  borderTopWidth: string;
  borderRightWidth: string;
  borderBottomWidth: string;
  borderLeftWidth: string;
  borderTopStyle: string;
  borderRightStyle: string;
  borderBottomStyle: string;
  borderLeftStyle: string;
  gridTemplateColumns: string;
  position: string;
  flexDirection: string;
  visibility: string;
  overflowX: string;
  overflowY: string;
}

const DEFAULT_STYLE: ComputedStyleStub = {
  display: 'block',
  fontSize: '18px',
  fontWeight: '400',
  color: 'rgb(15, 23, 42)',
  backgroundColor: 'transparent',
  backgroundImage: 'none',
  borderTopWidth: '0px',
  borderRightWidth: '0px',
  borderBottomWidth: '0px',
  borderLeftWidth: '0px',
  borderTopStyle: 'none',
  borderRightStyle: 'none',
  borderBottomStyle: 'none',
  borderLeftStyle: 'none',
  gridTemplateColumns: 'none',
  position: 'static',
  flexDirection: 'row',
  visibility: 'visible',
  overflowX: 'visible',
  overflowY: 'visible',
};

interface TextNodeStub {
  nodeType: 3;
  textContent: string;
  nodeValue: string;
}

class ElementStub {
  readonly nodeType = 1;
  readonly tagName: string;
  isConnected = true;
  parentElement: ElementStub | null = null;
  children: ElementStub[] = [];
  childNodes: Array<ElementStub | TextNodeStub> = [];
  rect: Rect;
  computedStyle: ComputedStyleStub;
  private attrs = new Map<string, string>();

  constructor(
    tagName: string,
    rect: Rect,
    attrs: Record<string, string> = {},
    style: Partial<ComputedStyleStub> = {},
    text?: string,
  ) {
    this.tagName = tagName.toUpperCase();
    this.rect = { ...rect };
    this.computedStyle = { ...DEFAULT_STYLE, ...style };
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v);
    }
    if (text) {
      this.childNodes.push({ nodeType: 3, textContent: text, nodeValue: text });
    }
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attrs.entries()).map(([name, value]) => ({ name, value }));
  }

  get textContent(): string {
    return this.childNodes.map((n) => n.textContent || '').join('');
  }

  get outerHTML(): string {
    const tag = this.tagName.toLowerCase();
    const attrStr = Array.from(this.attrs.entries())
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('');
    if (tag === 'img') return `<${tag}${attrStr}>`;
    const inner = this.childNodes
      .map((n) => (n.nodeType === 3 ? n.textContent : n.outerHTML))
      .join('');
    return `<${tag}${attrStr}>${inner}</${tag}>`;
  }

  append(...nodes: ElementStub[]): this {
    for (const child of nodes) {
      child.parentElement = this;
      this.children.push(child);
      this.childNodes.push(child);
    }
    return this;
  }

  getBoundingClientRect(): Rect {
    return this.rect;
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  contains(target: unknown): boolean {
    let cur = target as ElementStub | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(selector: string): boolean {
    const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, attrName, attrVal] = attrMatch;
      if (!this.attrs.has(attrName)) return false;
      return attrVal === undefined ? true : this.attrs.get(attrName) === attrVal;
    }
    return selector
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .some((part) => part === this.tagName.toLowerCase());
  }

  closest(selector: string): ElementStub | null {
    let cur: ElementStub | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): ElementStub | null {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector: string): ElementStub[] {
    const out: ElementStub[] = [];
    for (const child of this.children) {
      if (selector === '*' || child.matches(selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }

  cloneNode(deep = false): ElementStub {
    const copy = new ElementStub(
      this.tagName,
      this.rect,
      Object.fromEntries(this.attrs.entries()),
      this.computedStyle,
    );
    if (deep) {
      for (const n of this.childNodes) {
        if (n.nodeType === 3) {
          copy.childNodes.push({ ...n });
        } else {
          copy.append(n.cloneNode(true));
        }
      }
    }
    return copy;
  }
}

function composedPathOf(target: ElementStub): ElementStub[] {
  const path: ElementStub[] = [];
  let cur: ElementStub | null = target;
  while (cur) {
    path.push(cur);
    cur = cur.parentElement;
  }
  return path;
}

async function bootGuestSandbox(sections: ElementStub[]) {
  const guestSrc = readFileSync('resources/ppt-studio/runtime/studio-guest.js', 'utf8');
  const protocolSrc = readFileSync('src/prep/studio/protocol.ts', 'utf8');
  const protocol = { exports: {} as { readGuestMessage: (msg: unknown) => any } };
  vm.runInNewContext(
    ts.transpileModule(protocolSrc, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText,
    protocol,
  );
  const { readGuestMessage } = protocol.exports;

  const rawPosted: any[] = [];
  const parent = {
    postMessage: (msg: unknown) => {
      rawPosted.push(structuredClone(msg));
    },
  };
  const listeners: Record<string, Array<(event?: any) => void>> = {};
  const listen = (name: string, fn: (event?: any) => void) => {
    (listeners[name] ||= []).push(fn);
  };
  const emit = (name: string, event: any) => {
    for (const fn of listeners[name] ?? []) fn(event);
  };

  const stage = {
    children: sections,
    index: 0,
    addEventListener: listen,
    setAttribute: noop,
    removeAttribute: noop,
    goTo(idx: number) {
      this.index = idx;
    },
    selectSlideInPlace(idx: number) {
      this.index = idx;
    },
    shadowRoot: { querySelector: () => null },
  };

  vm.runInNewContext(guestSrc, {
    URLSearchParams,
    location: { search: '' },
    customElements: { whenDefined: () => Promise.resolve() },
    window: { parent, addEventListener: listen, postMessage: noop },
    document: {
      readyState: 'complete',
      documentElement: { style: {}, setAttribute: noop },
      createElement: () => ({ setAttribute: noop }),
      getElementById: () => true,
      querySelector: (selector: string) => (selector === 'deck-stage' ? stage : null),
      querySelectorAll: (selector: string) => sections.flatMap((s) => s.querySelectorAll(selector)),
      addEventListener: listen,
    },
    getComputedStyle: (el: ElementStub) => el.computedStyle ?? DEFAULT_STYLE,
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: noop,
  });
  await Promise.resolve();

  const sendCommand = (data: object) => emit('message', { source: parent, data });
  sendCommand({ __studioCmd: 'set-point-mode', active: true });

  const clickTarget = (target: ElementStub, clientX?: number, clientY?: number) => {
    const r = target.getBoundingClientRect();
    emit('click', {
      composedPath: () => composedPathOf(target),
      target,
      clientX: clientX ?? r.left + r.width / 2,
      clientY: clientY ?? r.top + r.height / 2,
      preventDefault: noop,
      stopPropagation: noop,
    });
    return rawPosted.at(-1);
  };

  const hoverTarget = (target: ElementStub) => {
    emit('mousemove', {
      composedPath: () => composedPathOf(target),
      target,
    });
  };

  return { rawPosted, readGuestMessage, sendCommand, clickTarget, hoverTarget };
}

test('managed small <svg> with data-studio-icon & data-asset-id bubbles from inner <path>/<circle>/<rect> and reports iconId & assetId', async () => {
  const section = new ElementStub('section', { left: 0, top: 0, width: 960, height: 540 }, { 'data-slide-id': 's-1' });
  const card = new ElementStub(
    'div',
    { left: 60, top: 80, width: 320, height: 180 },
    {},
    { backgroundColor: 'rgb(255, 255, 255)', borderTopWidth: '1px', borderTopStyle: 'solid' },
  );
  const title = new ElementStub('h3', { left: 100, top: 90, width: 200, height: 28 }, {}, { fontSize: '26px', fontWeight: '700' }, '安全防护');

  // 28x28 managed custom vector icon (< 90px threshold)
  const iconSvg = new ElementStub(
    'svg',
    { left: 72, top: 92, width: 28, height: 28 },
    {
      'data-studio-icon': 'ast_ico123456789',
      'data-studio-icon-applied': 'ast_ico123456789',
      'data-asset-id': 'ast_ico123456789',
      viewBox: '0 0 24 24',
      style: 'width:28px;height:28px;color:var(--accent);',
    },
  );
  const group = new ElementStub('g', { left: 74, top: 94, width: 24, height: 24 });
  const path = new ElementStub('path', { left: 74, top: 94, width: 24, height: 24 }, { d: 'M12 2L4 5v6c0 5.5 3.8 10.7 8 12' });
  const circle = new ElementStub('circle', { left: 82, top: 102, width: 8, height: 8 }, { cx: '12', cy: '12', r: '4' });
  group.append(path, circle);
  iconSvg.append(group);

  // 24x24 managed icon carrying ONLY data-studio-icon (e.g., builtin icon)
  const builtinIconSvg = new ElementStub(
    'svg',
    { left: 72, top: 132, width: 24, height: 24 },
    { 'data-studio-icon': 'builtin:ri-shield-check-line', viewBox: '0 0 24 24' },
  );
  const builtinRect = new ElementStub('rect', { left: 74, top: 134, width: 20, height: 20 });
  builtinIconSvg.append(builtinRect);

  // 32x32 managed SVG carrying ONLY data-asset-id (no data-studio-icon)
  const managedSvgOnlyAsset = new ElementStub(
    'svg',
    { left: 112, top: 132, width: 32, height: 32 },
    { 'data-asset-id': 'ast_svg987654321', viewBox: '0 0 32 32' },
  );
  const assetPath = new ElementStub('path', { left: 114, top: 134, width: 28, height: 28 }, { d: 'M2 2h28v28H2z' });
  managedSvgOnlyAsset.append(assetPath);

  // 28x28 bitmap/complex icon rendered as <img> with both data-studio-icon and data-asset-id
  const bitmapIconImg = new ElementStub(
    'img',
    { left: 160, top: 132, width: 28, height: 28 },
    { 'data-studio-icon': 'ast_ico_png_01', 'data-asset-id': 'ast_ico_png_01', src: 'assets/lib-ico.png' },
  );

  card.append(iconSvg, title, builtinIconSvg, managedSvgOnlyAsset, bitmapIconImg);
  section.append(card);

  const { rawPosted, clickTarget, hoverTarget, sendCommand, readGuestMessage } = await bootGuestSandbox([section]);

  // Hovering inner <path> highlights the <svg> host
  hoverTarget(path);
  assert.equal(iconSvg.hasAttribute('data-studio-point-hover'), true);
  assert.equal(path.hasAttribute('data-studio-point-hover'), false);

  // Clicking inner <path> selects the 28x28 <svg> host
  const pickPath = clickTarget(path);
  assert.equal(pickPath.type, 'point-pick');
  assert.equal(pickPath.tagName, 'svg');
  assert.deepEqual(pickPath.elementPath, [0, 0]);
  assert.equal(pickPath.role, '自定义图标');
  assert.equal(pickPath.iconId, 'ast_ico123456789');
  assert.equal(pickPath.assetId, 'ast_ico123456789');
  assert.match(pickPath.outerHtmlSnippet, /data-studio-icon="ast_ico123456789"/);
  assert.match(pickPath.outerHtmlSnippet, /data-asset-id="ast_ico123456789"/);
  assert.ok(readGuestMessage(pickPath), 'host protocol must accept enhanced point-pick payload');

  // Clicking inner <circle> also bubbles to the same <svg> host
  const pickCircle = clickTarget(circle);
  assert.equal(pickCircle.tagName, 'svg');
  assert.deepEqual(pickCircle.elementPath, [0, 0]);
  assert.equal(pickCircle.role, '自定义图标');
  assert.equal(pickCircle.iconId, 'ast_ico123456789');
  assert.equal(pickCircle.assetId, 'ast_ico123456789');

  // Expanding to parent card strips child icon's iconId/assetId from card payload
  sendCommand({ __studioCmd: 'expand-point-target', anchorId: pickCircle.anchorId });
  const expandedCard = rawPosted.at(-1);
  assert.equal(expandedCard.type, 'point-pick');
  assert.equal(expandedCard.anchorId, pickCircle.anchorId);
  assert.equal(expandedCard.tagName, 'div');
  assert.deepEqual(expandedCard.elementPath, [0]);
  assert.equal('iconId' in expandedCard, false);
  assert.equal('assetId' in expandedCard, false);
  assert.equal(card.hasAttribute('data-studio-point-target'), true);
  assert.equal(iconSvg.hasAttribute('data-studio-point-target'), false);

  // Clicking ordinary heading text omits iconId & assetId
  const pickTitle = clickTarget(title);
  assert.equal(pickTitle.tagName, 'h3');
  assert.equal('iconId' in pickTitle, false);
  assert.equal('assetId' in pickTitle, false);

  // Builtin icon (data-studio-icon only): reports iconId, omits assetId
  const pickBuiltin = clickTarget(builtinRect);
  assert.equal(pickBuiltin.tagName, 'svg');
  assert.deepEqual(pickBuiltin.elementPath, [0, 2]);
  assert.equal(pickBuiltin.role, '自定义图标');
  assert.equal(pickBuiltin.iconId, 'builtin:ri-shield-check-line');
  assert.equal('assetId' in pickBuiltin, false);

  // Small SVG with data-asset-id only: bypasses 90px threshold, role = 矢量图示, omits iconId
  const pickAssetSvg = clickTarget(assetPath);
  assert.equal(pickAssetSvg.tagName, 'svg');
  assert.deepEqual(pickAssetSvg.elementPath, [0, 3]);
  assert.equal(pickAssetSvg.role, '矢量图示');
  assert.equal(pickAssetSvg.assetId, 'ast_svg987654321');
  assert.equal('iconId' in pickAssetSvg, false);

  // Bitmap icon <img> with data-studio-icon + data-asset-id: selects <img> directly as 自定义图标
  const pickBitmapIcon = clickTarget(bitmapIconImg);
  assert.equal(pickBitmapIcon.tagName, 'img');
  assert.deepEqual(pickBitmapIcon.elementPath, [0, 4]);
  assert.equal(pickBitmapIcon.role, '自定义图标');
  assert.equal(pickBitmapIcon.iconId, 'ast_ico_png_01');
  assert.equal(pickBitmapIcon.assetId, 'ast_ico_png_01');
});

test('ordinary decorative small 28x28 <svg> without data-studio-icon or data-asset-id remains filtered by 90px threshold', async () => {
  const section = new ElementStub('section', { left: 0, top: 0, width: 960, height: 540 }, { 'data-slide-id': 's-2' });

  // Case 1: 28x28 decorative <svg> inside a styled card -> falls back to parent card, NOT the <svg>
  const card = new ElementStub(
    'div',
    { left: 40, top: 40, width: 320, height: 160 },
    {},
    { backgroundColor: 'rgb(255, 255, 255)', borderTopWidth: '1px', borderTopStyle: 'solid' },
  );
  const cardDecorSvg = new ElementStub('svg', { left: 56, top: 56, width: 28, height: 28 });
  const cardDecorPath = new ElementStub('path', { left: 58, top: 58, width: 24, height: 24 });
  cardDecorSvg.append(cardDecorPath);
  const cardCopy = new ElementStub('p', { left: 96, top: 56, width: 220, height: 24 }, {}, {}, '常规特性说明');
  card.append(cardDecorSvg, cardCopy);

  // Case 2: 28x28 decorative <svg> inside a plain flex container (no bg/border) -> falls back to parent flex container
  const plainRow = new ElementStub('div', { left: 40, top: 230, width: 300, height: 40 }, {}, { display: 'flex' });
  const rowDecorSvg = new ElementStub('svg', { left: 44, top: 236, width: 28, height: 28 });
  const rowDecorPath = new ElementStub('path', { left: 46, top: 238, width: 24, height: 24 });
  rowDecorSvg.append(rowDecorPath);
  const rowText = new ElementStub('span', { left: 84, top: 240, width: 160, height: 20 }, {}, {}, '辅助标签');
  plainRow.append(rowDecorSvg, rowText);

  // Case 3: standalone 28x28 decorative <svg> directly under <section> -> ignored completely (point-clear)
  const standaloneDecorSvg = new ElementStub('svg', { left: 420, top: 60, width: 28, height: 28 });
  const standaloneDecorPath = new ElementStub('path', { left: 422, top: 62, width: 24, height: 24 });
  standaloneDecorSvg.append(standaloneDecorPath);

  // Case 4: whitespace-only data-studio-icon/data-asset-id must NOT bypass the 90px filter
  const blankAttrSvg = new ElementStub(
    'svg',
    { left: 480, top: 60, width: 28, height: 28 },
    { 'data-studio-icon': '   ', 'data-asset-id': '' },
  );
  const blankAttrPath = new ElementStub('path', { left: 482, top: 62, width: 24, height: 24 });
  blankAttrSvg.append(blankAttrPath);

  section.append(card, plainRow, standaloneDecorSvg, blankAttrSvg);

  const { clickTarget, hoverTarget } = await bootGuestSandbox([section]);

  // Case 1: falls back to card container, never selects <svg> or <path>
  const pickCard = clickTarget(cardDecorPath);
  assert.equal(pickCard.type, 'point-pick');
  assert.equal(pickCard.tagName, 'div');
  assert.deepEqual(pickCard.elementPath, [0]);
  assert.equal(pickCard.role, '图示容器');
  assert.equal('assetId' in pickCard, false);
  assert.equal('iconId' in pickCard, false);

  // Case 2: falls back to plainRow container, never selects <svg> or <path>
  const pickRow = clickTarget(rowDecorPath);
  assert.equal(pickRow.type, 'point-pick');
  assert.equal(pickRow.tagName, 'div');
  assert.deepEqual(pickRow.elementPath, [1]);
  assert.equal('assetId' in pickRow, false);
  assert.equal('iconId' in pickRow, false);

  // Case 3: standalone decorative small SVG directly under <section> is ignored
  hoverTarget(standaloneDecorPath);
  assert.equal(standaloneDecorSvg.hasAttribute('data-studio-point-hover'), false);
  const pickStandalone = clickTarget(standaloneDecorPath);
  assert.equal(pickStandalone.type, 'point-clear');
  assert.equal(standaloneDecorSvg.hasAttribute('data-studio-point-target'), false);

  // Case 4: empty/whitespace attributes do not bypass the 90px filter
  const pickBlankAttr = clickTarget(blankAttrPath);
  assert.equal(pickBlankAttr.type, 'point-clear');
  assert.equal(blankAttrSvg.hasAttribute('data-studio-point-target'), false);
});

test('<img> with data-asset-id reports assetId and role 资源库图片 even inside a styled card', async () => {
  const section = new ElementStub('section', { left: 0, top: 0, width: 960, height: 540 }, { 'data-slide-id': 's-3' });
  const card = new ElementStub(
    'div',
    { left: 60, top: 60, width: 420, height: 280 },
    {},
    { backgroundColor: 'rgb(255, 255, 255)', borderTopWidth: '1px', borderTopStyle: 'solid' },
  );
  const libImg = new ElementStub(
    'img',
    { left: 80, top: 80, width: 360, height: 180 },
    { 'data-asset-id': 'ast_img123456789', src: 'assets/lib-product.png', alt: '产品主界面' },
  );
  const caption = new ElementStub('p', { left: 80, top: 276, width: 360, height: 24 }, {}, {}, '控制台实时视图');
  card.append(libImg, caption);

  // Brand logo <img> with data-asset-id inside <header>
  const header = new ElementStub('header', { left: 0, top: 0, width: 960, height: 48 });
  const logoImg = new ElementStub(
    'img',
    { left: 24, top: 10, width: 120, height: 28 },
    { 'data-asset-id': 'ast_logo_light', src: 'assets/lib-logo.png' },
  );
  header.append(logoImg);

  section.append(card, header);

  const { clickTarget, readGuestMessage } = await bootGuestSandbox([section]);

  const pickImg = clickTarget(libImg);
  assert.equal(pickImg.type, 'point-pick');
  assert.equal(pickImg.tagName, 'img');
  assert.deepEqual(pickImg.elementPath, [0, 0]);
  assert.equal(pickImg.role, '资源库图片');
  assert.equal(pickImg.assetId, 'ast_img123456789');
  assert.equal('iconId' in pickImg, false);
  assert.deepEqual(pickImg.parentPath, [0]);
  assert.equal(pickImg.parentRole, '卡片区块');
  assert.ok(readGuestMessage(pickImg));

  const pickLogo = clickTarget(logoImg);
  assert.equal(pickLogo.type, 'point-pick');
  assert.equal(pickLogo.tagName, 'img');
  assert.equal(pickLogo.role, '资源库图片');
  assert.equal(pickLogo.assetId, 'ast_logo_light');
  assert.equal('iconId' in pickLogo, false);
  assert.equal('parentPath' in pickLogo, false, 'logo inside chrome <header> does not expand to header');
});

test('existing <image-slot>, large <svg> (>= 90px), showcase block, and chart block keep 100% backward compatibility', async () => {
  const section = new ElementStub('section', { left: 0, top: 0, width: 960, height: 540 }, { 'data-slide-id': 's-4' });

  // 1. <image-slot> with data-asset-id -> role stays 配图槽位, includes slotId & assetId
  const managedSlot = new ElementStub(
    'image-slot',
    { left: 40, top: 40, width: 320, height: 180 },
    { id: 'p04-hero', 'data-asset-id': 'ast_slot123456789', src: 'assets/lib-hero.png', 'data-source': 'user' },
  );

  // 2. Ordinary <image-slot> without data-asset-id -> omits assetId & iconId
  const plainSlot = new ElementStub(
    'image-slot',
    { left: 40, top: 240, width: 320, height: 180 },
    { id: 'p04-plain', src: 'assets/local.png' },
  );

  // 3. Large unmanaged <svg> (>= 90px) -> directly selectable as 矢量图示, omits assetId & iconId
  const largeSvg = new ElementStub('svg', { left: 400, top: 40, width: 200, height: 100 });
  const largeSvgPath = new ElementStub('path', { left: 410, top: 50, width: 180, height: 80 });
  largeSvg.append(largeSvgPath);

  // 4. Showcase primitive block
  const showcaseRoot = new ElementStub(
    'div',
    { left: 400, top: 180, width: 480, height: 220 },
    {
      'data-primitive-root': 'showcase',
      'data-primitive-revision': '2',
      'data-primitive-key': 'abcdef0123456789abcdef01',
    },
  );
  const showcaseBlock = new ElementStub(
    'div',
    { left: 400, top: 180, width: 480, height: 220 },
    { 'data-primitive-id': 'window-main', 'data-label': '主界面窗口' },
  );
  const showcasePart = new ElementStub(
    'div',
    { left: 416, top: 220, width: 200, height: 120 },
    { 'data-primitive-part': 'marker-1', 'data-label': '序号标注 #1' },
  );
  showcaseBlock.append(showcasePart);
  showcaseRoot.append(showcaseBlock);

  // 5. Chart primitive block
  const chartRoot = new ElementStub(
    'div',
    { left: 400, top: 410, width: 480, height: 110 },
    {
      'data-chart-root': '',
      'data-chart-revision': '4',
      'data-chart-key': '0123456789abcdef01234567',
    },
  );
  const chartBlock = new ElementStub(
    'div',
    { left: 400, top: 410, width: 480, height: 110 },
    { 'data-chart-id': 'rev-chart', 'data-chart-kind': 'column', 'data-label': '季度营收' },
  );
  const chartPart = new ElementStub(
    'svg',
    { left: 420, top: 420, width: 40, height: 80 },
    { 'data-chart-part': 'q4', 'data-chart-row': 'q4', 'data-label': 'Q4' },
  );
  chartBlock.append(chartPart);
  chartRoot.append(chartBlock);

  section.append(managedSlot, plainSlot, largeSvg, showcaseRoot, chartRoot);

  const { clickTarget, readGuestMessage } = await bootGuestSandbox([section]);

  const pickManagedSlot = clickTarget(managedSlot);
  assert.equal(pickManagedSlot.type, 'point-pick');
  assert.equal(pickManagedSlot.tagName, 'image-slot');
  assert.equal(pickManagedSlot.slotId, 'p04-hero');
  assert.equal(pickManagedSlot.role, '配图槽位');
  assert.equal(pickManagedSlot.assetId, 'ast_slot123456789');
  assert.equal('iconId' in pickManagedSlot, false);
  assert.ok(readGuestMessage(pickManagedSlot));

  const pickPlainSlot = clickTarget(plainSlot);
  assert.equal(pickPlainSlot.type, 'point-pick');
  assert.equal(pickPlainSlot.tagName, 'image-slot');
  assert.equal(pickPlainSlot.slotId, 'p04-plain');
  assert.equal(pickPlainSlot.role, '配图槽位');
  assert.equal('assetId' in pickPlainSlot, false);
  assert.equal('iconId' in pickPlainSlot, false);

  const pickLargeSvg = clickTarget(largeSvgPath);
  assert.equal(pickLargeSvg.type, 'point-pick');
  assert.equal(pickLargeSvg.tagName, 'svg');
  assert.deepEqual(pickLargeSvg.elementPath, [2]);
  assert.equal(pickLargeSvg.role, '矢量图示');
  assert.equal('assetId' in pickLargeSvg, false);
  assert.equal('iconId' in pickLargeSvg, false);

  const pickShowcase = clickTarget(showcasePart);
  assert.equal(pickShowcase.type, 'point-pick');
  assert.equal(pickShowcase.blockId, 'window-main');
  assert.equal(pickShowcase.partId, 'marker-1');
  assert.equal(pickShowcase.compositionRevision, 2);
  assert.equal(pickShowcase.compositionKey, 'abcdef0123456789abcdef01');
  assert.equal(pickShowcase.role, '序号标注 #1');
  assert.equal('assetId' in pickShowcase, false);
  assert.equal('iconId' in pickShowcase, false);
  assert.ok(readGuestMessage(pickShowcase));

  const pickChart = clickTarget(chartPart);
  assert.equal(pickChart.type, 'point-pick');
  assert.equal(pickChart.blockId, 'rev-chart');
  assert.equal(pickChart.partId, 'q4');
  assert.equal(pickChart.compositionRevision, 4);
  assert.equal(pickChart.compositionKey, '0123456789abcdef01234567');
  assert.equal(pickChart.role, 'Q4 · 柱形');
  assert.equal('assetId' in pickChart, false);
  assert.equal('iconId' in pickChart, false);
  assert.ok(readGuestMessage(pickChart));
});
