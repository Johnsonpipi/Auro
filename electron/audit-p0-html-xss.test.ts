import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { parse as parseHtml, parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import {
  isDangerousInlineCssStyle,
  sanitizeStyleSheetCss,
  SVG_CSS_SANITIZE_OPTIONS,
} from './css-sanitize';
import { sanitizeSectionHtml } from './ppt-styles';
import {
  assertValidStandaloneScripts,
  buildStandaloneDeckHtml,
} from './studio-html-export';
import {
  renderDeckHtmlFromProject,
  saveStudioProject,
  studioAssetsDir,
  writeDeckHtmlFromProject,
} from './studio-store';
import type { StudioProject } from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-p0-html-xss-test-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function walkElements(
  node:
    | DefaultTreeAdapterTypes.Document
    | DefaultTreeAdapterTypes.DocumentFragment
    | DefaultTreeAdapterTypes.Element,
  visit: (el: DefaultTreeAdapterTypes.Element, ancestors: string[]) => void,
  ancestors: string[] = [],
): void {
  for (const child of node.childNodes ?? []) {
    if (!('tagName' in child)) continue;
    const tag = child.tagName.toLowerCase();
    visit(child, ancestors);
    const nextAncestors = [...ancestors, tag];
    walkElements(child, visit, nextAncestors);
    if ('content' in child && child.content) {
      walkElements(child.content, visit, [...nextAncestors, '#template-content']);
    }
  }
}

function getAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const lower = name.toLowerCase();
  return el.attrs?.find((a) => a.name.toLowerCase() === lower)?.value;
}

function getText(el: DefaultTreeAdapterTypes.Element): string {
  return (el.childNodes ?? [])
    .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
    .join('');
}

function makeProject(id: string, slides: StudioProject['slides']): StudioProject {
  return {
    id,
    title: '安全回归测试方案',
    phase: 'ready',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    deckVersion: 1,
    brief: { background: 'test', notes: '', files: [] },
    outline: {
      projectName: '安全回归测试方案',
      brandName: 'AuroSec',
      audience: '安全审计',
      positioning: '回归测试',
      coreBase: '零 XSS',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 300,
      qaSec: 120,
      slides: slides.map((s, idx) => ({
        id: s.id,
        chapter: idx === 0 ? '封面' : '正篇',
        title: s.title,
        layoutId: s.layoutId,
        conclusion: s.conclusion,
        pointsMarkdown: '- 要点',
        visualBrief: '图示',
        speakerIntent: '测试',
        budgetSec: 60,
      })),
    },
    slides,
    messages: [],
    revisions: {},
  };
}

// ── 1. P0-1: css-sanitize fixed-point convergence & zero concatenation ────────

test('P0-1: sanitizeStyleSheetCss defeats arbitrary-depth \\5c hex nesting and <<<<</style/style/... concatenation', () => {
  // Direct concatenation payloads outside CSS strings fail closed to empty string
  for (const payload of [
    '<<<<</style/style/style/style',
    '<<<<<<<<<<</style/style/style/style/style/style/style/style/style/style',
    '</</</</style style style style',
    'body { color: red; } </style><iframe srcdoc="x"></iframe>',
    'body { color: red; } </\t\nstyle><script>alert(1)</script>',
    '</*comment*//style><iframe srcdoc="1">',
    '</\\2a comment \\2a //style><iframe srcdoc="1">',
    '</\\5c 2a comment \\5c 2a //style><iframe srcdoc="1">',
    '"unclosed string\n</style><iframe srcdoc="1"></iframe>',
  ]) {
    const out = sanitizeStyleSheetCss(payload);
    assert.doesNotMatch(out, /<\/\s*style/i, `must never leave </style for ${payload}`);
    assert.equal(sanitizeStyleSheetCss(out), out, `must be idempotent for ${payload}`);
    assert.equal(out, '', `outside-string breakout payload should fail closed: ${payload}`);
  }

  // Arbitrary-depth serial \5c CSS hex nesting (`\5c 5c ... 2f `, including the 15-layer audit PoC and 100-layer nesting)
  for (const depth of [0, 1, 2, 3, 5, 10, 11, 12, 15, 30, 100]) {
    const nested = `<<<<\\${'5c '.repeat(depth)}2f style/style/style/style><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>`;
    let cur = nested;
    for (let stage = 0; stage < 5; stage++) {
      cur = sanitizeStyleSheetCss(cur);
      assert.doesNotMatch(cur, /<\/\s*style/i, `serial depth=${depth} stage=${stage} must not emit </style`);
      assert.equal(cur, '', `serial depth=${depth} stage=${stage} must fail closed on first pass`);
    }
  }

  // Parallel repeated `\5c ` chains (`\5c \5c ... 2f `)
  for (const count of [1, 2, 4, 8, 15, 32]) {
    const nested = `<<<<${'\\5c '.repeat(count)}2f style/style/style/style><iframe srcdoc="x"></iframe>`;
    const out = sanitizeStyleSheetCss(nested);
    assert.doesNotMatch(out, /<\/\s*style/i, `parallel count=${count} must not emit </style`);
    assert.equal(sanitizeStyleSheetCss(out), out, `parallel count=${count} must be idempotent`);
  }

  // Inside CSS string literals: neutralize `<` as `\3c ` without empty-string deletion concatenation
  for (const strCss of [
    '.a { content: "</style>"; }',
    '.a { content: "<<<<</style/style/style/style"; }',
    '.a { content: "</</</style style style"; }',
    '.a { content: "\\</style><iframe srcdoc=1>"; }',
  ]) {
    const out = sanitizeStyleSheetCss(strCss);
    assert.doesNotMatch(out, /<\/\s*style/i, `string CSS must not retain literal </style: ${strCss}`);
    assert.match(out, /\\3c \/style/i, `string CSS should escape < as \\3c : ${strCss}`);
    assert.equal(sanitizeStyleSheetCss(out), out, `string CSS must converge in 1 pass: ${strCss}`);
  }

  // url(...) / image-set(...) </style> escape smuggling & CSS bad-string newline @import breakout
  const urlSmuggle = '.bg { background: url("assets/a.png?\\3c /style><iframe srcdoc=1>"); }';
  const cleanedUrlSmuggle = sanitizeStyleSheetCss(urlSmuggle);
  assert.doesNotMatch(cleanedUrlSmuggle, /<\/\s*style|iframe/i);
  assert.match(cleanedUrlSmuggle, /background:\s*none/);

  const imgSetSmuggle = '.bg { background-image: image-set("assets/a.png?\\3c /style>" 1x); }';
  const cleanedImgSet = sanitizeStyleSheetCss(imgSetSmuggle);
  assert.doesNotMatch(cleanedImgSet, /<\/\s*style/i);
  assert.match(cleanedImgSet, /background-image:\s*none/);

  const badStringImport = '.a { content: "unclosed\n@import "https://evil.example/leak.css"; } .ok { color: #1B1AB4; }';
  const cleanedBadStr = sanitizeStyleSheetCss(badStringImport);
  assert.doesNotMatch(cleanedBadStr, /@import|evil\.example/i);
  assert.match(cleanedBadStr, /color:\s*#1B1AB4/);

  // isDangerousInlineCssStyle fails closed on deep \5c nesting and </style
  assert.equal(isDangerousInlineCssStyle(`background: \\${'5c '.repeat(15)}75 rl(https://evil.example/a.png)`), true);
  assert.equal(isDangerousInlineCssStyle('content: "</style>"'), true);
  assert.equal(isDangerousInlineCssStyle('content: "\\3c /style>"'), false);
  assert.equal(isDangerousInlineCssStyle('color: #1B1AB4; background: url(assets/ok.png)'), false);
  assert.equal(isDangerousInlineCssStyle('fill: url(#grad1)', SVG_CSS_SANITIZE_OPTIONS), false);
});

// ── 2. P0-1: 3-stage full pipeline PoC (ingest -> writeDeckHtml -> standalone export) ──

test('P0-1: 3-stage pipeline blocks 15-layer \\5c + <<<<</style/style/... iframe srcdoc XSS PoC', async () => {
  for (const depth of [0, 1, 3, 6, 12, 15, 25]) {
    const payload = `<<<<\\${'5c '.repeat(depth)}2f style/style/style/style><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>`;
    const dirtySection = `<section data-layout="auto"><style>${payload}</style><h1>安全演示页 depth=${depth}</h1></section>`;

    // Stage 1: Ingest / edit sanitization
    const stage1 = sanitizeSectionHtml(dirtySection);
    assert.equal(sanitizeSectionHtml(stage1), stage1, `stage1 must be idempotent (depth=${depth})`);
    assert.doesNotMatch(stage1, /<iframe|srcdoc|alert\(1\)/i);
    assert.ok(stage1.includes(`安全演示页 depth=${depth}`));
    walkElements(parseFragment(stage1), (el) => {
      assert.notEqual(el.tagName.toLowerCase(), 'iframe');
      if (el.tagName.toLowerCase() === 'style') {
        assert.doesNotMatch(getText(el), /<\/\s*style/i);
      }
    });

    // Stage 2: writeDeckHtmlFromProject (re-sanitizes & writes deck/index.html)
    const projectId = `p0_poc_depth_${depth}`;
    const project = makeProject(projectId, [
      {
        id: `s-${depth}`,
        chapter: '安全',
        title: `安全演示页 depth=${depth}`,
        layoutId: 'auto',
        conclusion: '零 XSS 逃逸',
        status: 'done',
        budgetSec: 60,
        sectionHtml: stage1,
      },
    ]);
    await saveStudioProject(project);
    const writtenDeckHtml = await writeDeckHtmlFromProject(project);
    assert.doesNotMatch(writtenDeckHtml, /<iframe|srcdoc|alert\(1\)/i);

    // Stage 3: buildStandaloneDeckHtml -> renderDeckHtmlFromProject -> assertValidStandaloneScripts
    const built = await buildStandaloneDeckHtml(project);
    assert.doesNotThrow(() => assertValidStandaloneScripts(built.html));
    assert.doesNotMatch(built.html, /alert\(1\)/i);

    const doc = parseHtml(built.html);
    let iframes = 0;
    let srcdocAttrs = 0;
    let stageScripts = 0;
    const runtimeRoles: string[] = [];
    walkElements(doc, (el, anc) => {
      const tag = el.tagName.toLowerCase();
      if (tag === 'iframe') iframes += 1;
      if (getAttr(el, 'srcdoc') !== undefined) srcdocAttrs += 1;
      if (tag === 'style') {
        assert.doesNotMatch(getText(el), /<\/\s*style/i);
      }
      if (tag === 'script') {
        if (anc.includes('deck-stage')) stageScripts += 1;
        const role = getAttr(el, 'data-studio-runtime') ?? getAttr(el, 'id') ?? '';
        runtimeRoles.push(role);
      }
    });
    assert.equal(iframes, 0);
    assert.equal(srcdocAttrs, 0);
    assert.equal(stageScripts, 0);
    assert.deepEqual(runtimeRoles.sort(), ['deck-stage', 'image-slot', 'studio-image-slots-state']);
  }

  // Also test passing raw un-sanitized malicious section directly to buildStandaloneDeckHtml
  const directPayload = `<<<<\\${'5c '.repeat(15)}2f style/style/style/style><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>`;
  const directProject = makeProject('p0_poc_direct', [
    {
      id: 's-direct',
      chapter: '安全',
      title: '直通测试',
      layoutId: 'auto',
      conclusion: '直接导出也被拦截',
      status: 'done',
      budgetSec: 60,
      sectionHtml: `<section data-layout="auto"><style>${directPayload}</style><p>保留文本</p></section>`,
    },
  ]);
  const directBuilt = await buildStandaloneDeckHtml(directProject);
  assert.doesNotThrow(() => assertValidStandaloneScripts(directBuilt.html));
  assert.doesNotMatch(directBuilt.html, /alert\(1\)/i);
  walkElements(parseHtml(directBuilt.html), (el) => {
    assert.notEqual(el.tagName.toLowerCase(), 'iframe');
    assert.equal(getAttr(el, 'srcdoc'), undefined);
  });
  assert.ok(directBuilt.html.includes('保留文本'));
});

// ── 3. P0-1: assertValidStandaloneScripts aligns with DANGEROUS_ELEMENTS / srcdoc / URL_ATTRS ──

test('P0-1: assertValidStandaloneScripts rejects iframe, srcdoc, object, embed, meta http-equiv, javascript:, and dangerous data: URLs', () => {
  const dangerousSamples: Array<{ label: string; html: string; expected: RegExp }> = [
    {
      label: 'iframe inside deck-stage',
      html: '<html><body><deck-stage><section><iframe src="https://evil.example"></iframe></section></deck-stage></body></html>',
      expected: /禁止的危险元素 <iframe>/,
    },
    {
      label: 'iframe with srcdoc',
      html: '<html><body><deck-stage><section><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe></section></deck-stage></body></html>',
      expected: /禁止的 srcdoc 属性|禁止的危险元素 <iframe>/,
    },
    {
      label: 'srcdoc attribute on non-iframe element',
      html: '<html><body><deck-stage><section><div srcdoc="x"></div></section></deck-stage></body></html>',
      expected: /禁止的 srcdoc 属性/,
    },
    {
      label: 'iframe outside deck-stage',
      html: '<html><body><iframe src="about:blank"></iframe></body></html>',
      expected: /禁止的危险元素 <iframe>/,
    },
    {
      label: 'iframe inside template',
      html: '<html><body><deck-stage><section><template><iframe src="about:blank"></iframe></template></section></deck-stage></body></html>',
      expected: /禁止的危险元素 <iframe>/,
    },
    {
      label: 'object element',
      html: '<html><body><deck-stage><section><object data="evil.swf"></object></section></deck-stage></body></html>',
      expected: /禁止的危险元素 <object>/,
    },
    {
      label: 'embed element',
      html: '<html><body><deck-stage><section><embed src="evil.swf"></section></deck-stage></body></html>',
      expected: /禁止的危险元素 <embed>/,
    },
    {
      label: 'meta http-equiv refresh in head',
      html: '<html><head><meta http-equiv="refresh" content="0;url=javascript:alert(1)"></head><body><deck-stage></deck-stage></body></html>',
      expected: /禁止的 <meta>/,
    },
    {
      label: 'meta HTTP-EQUIV Refresh to external URL',
      html: '<html><head><meta HTTP-EQUIV="Refresh" content="0;url=https://evil.example"></head><body><deck-stage></deck-stage></body></html>',
      expected: /禁止的 <meta>/,
    },
    {
      label: 'meta inside deck-stage',
      html: '<html><body><deck-stage><section><meta name="viewport" content="width=device-width"></section></deck-stage></body></html>',
      expected: /禁止的 <meta>/,
    },
    {
      label: 'base element',
      html: '<html><head><base href="https://evil.example/"></head><body><deck-stage></deck-stage></body></html>',
      expected: /禁止的危险元素 <base>/,
    },
    {
      label: 'foreignObject inside svg',
      html: '<html><body><deck-stage><section><svg><foreignObject><div>x</div></foreignObject></svg></section></deck-stage></body></html>',
      expected: /禁止的危险元素 <foreignobject>/,
    },
    {
      label: 'svg foreign style mXSS vector',
      html: '<html><body><deck-stage><section><svg><style>.a{fill:red}</style></svg></section></deck-stage></body></html>',
      expected: /外部命名空间 <style>/,
    },
    {
      label: 'javascript: href',
      html: '<html><body><deck-stage><section><a href="javascript:alert(1)">click</a></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'entity/control-char obfuscated javascript: href',
      html: '<html><body><deck-stage><section><a href="&#106;ava&#x09;script:alert(1)">click</a></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'svg xlink:href javascript:',
      html: '<html><body><deck-stage><section><svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'form action javascript:',
      html: '<html><body><deck-stage><section><form action="javascript:alert(1)"><button>go</button></form></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'data:text/html href',
      html: '<html><body><deck-stage><section><a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'data:image/svg+xml on anchor href',
      html: '<html><body><deck-stage><section><a href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">x</a></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'malicious data:image/svg+xml base64 with onload on img',
      html: '<html><body><deck-stage><section><img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+"></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'unencoded data:image/svg+xml on img',
      html: '<html><body><deck-stage><section><img src="data:image/svg+xml,<svg onload=alert(1)>"></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'srcset with javascript:',
      html: '<html><body><deck-stage><section><img srcset="assets/a.png 1x, javascript:alert(1) 2x"></section></deck-stage></body></html>',
      expected: /危险 URL 属性/,
    },
    {
      label: 'event handler outside deck-stage (body onload)',
      html: '<html><body onload="alert(1)"><deck-stage><section><p>hi</p></section></deck-stage></body></html>',
      expected: /未授权的事件处理器/,
    },
    {
      label: 'event handler on allowlisted runtime script',
      html: '<html><body><deck-stage></deck-stage><script data-studio-runtime="deck-stage" onload="alert(1)"></script></body></html>',
      expected: /未授权的事件处理器/,
    },
    {
      label: 'dangerous inline CSS expression()',
      html: '<html><body><deck-stage><section><div style="width:expression(alert(1))">x</div></section></deck-stage></body></html>',
      expected: /禁止的 CSS 活跃指令/,
    },
    {
      label: 'dangerous CSS url(javascript:...) inside <style>',
      html: '<html><body><deck-stage><section><style>.x{background:url("javascript:alert(1)")}</style></section></deck-stage></body></html>',
      expected: /CSS/,
    },
  ];

  for (const sample of dangerousSamples) {
    assert.throws(
      () => assertValidStandaloneScripts(sample.html),
      sample.expected,
      `expected assertValidStandaloneScripts to reject: ${sample.label}`,
    );
  }

  // Legitimate standalone HTML with safe <meta>, data:image/*, clean SVG data URI, data:video/*, and 3 allowlisted scripts passes
  const cleanSvgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>').toString('base64');
  const validHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>正常演示</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="deck-style" content="cobalt-white">
<style>html,body{margin:0;background:#FFFFFF;} deck-stage:not(:defined){visibility:hidden}</style>
</head>
<body>
<deck-stage width="1920" height="1080" data-standalone-present="">
  <section data-layout="auto">
    <style>.card { background: url("data:image/png;base64,iVBORw0KGgo="); }</style>
    <img src="data:image/png;base64,iVBORw0KGgo=" alt="raster">
    <img src="data:image/svg+xml;base64,${cleanSvgB64}" alt="logo">
    <image-slot id="v1" media="video" src="data:video/mp4;base64,AAAA" poster="data:image/jpeg;base64,/9j/4AAQ"></image-slot>
    <a href="https://example.com">外链</a>
  </section>
</deck-stage>
<script type="application/json" id="studio-image-slots-state">{}</script>
<script data-studio-runtime="deck-stage">console.log('stage');</script>
<script data-studio-runtime="image-slot">console.log('slot');</script>
</body>
</html>`;
  assert.doesNotThrow(() => assertValidStandaloneScripts(validHtml));
});

// ── 4. P2-16: AST-based runtime script inlining immune to <style> literals ──

test('P2-16: <style> containing literal <script src="deck-stage.js"> does not corrupt real runtime scripts on standalone export', async () => {
  const projectId = 'p2_16_style_script_literal';
  const assetsDir = studioAssetsDir(projectId);
  await mkdir(assetsDir, { recursive: true });
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x43]);
  await writeFile(path.join(assetsDir, 'banner.png'), pngBytes);

  const literalCss =
    `.code-hint::after { content: '<script src="deck-stage.js"></script><script src="image-slot.js"></script><script src="studio-guest.js"></script>'; color: #1B1AB4; }`;
  const project = makeProject(projectId, [
    {
      id: 's-literal',
      chapter: '演示',
      title: '样式字面量与运行期脚本隔离',
      layoutId: 'auto',
      conclusion: '独立 HTML 正常播放不白屏',
      status: 'done',
      budgetSec: 60,
      sectionHtml: `<section data-layout="auto" data-note='<script src="deck-stage.js"></script>'>
        <style>${literalCss}</style>
        <h1>P2-16 运行期脚本完整性测试</h1>
        <p>示例标签：&lt;script src="deck-stage.js"&gt;&lt;/script&gt;</p>
        <img src="assets/banner.png" alt="banner">
      </section>`,
    },
  ]);

  // Verify normal renderDeckHtmlFromProject still includes the literal CSS intact
  const rendered = renderDeckHtmlFromProject(project);
  assert.ok(rendered.fullHtml.includes(literalCss));

  const built = await buildStandaloneDeckHtml(project);
  assert.doesNotThrow(() => assertValidStandaloneScripts(built.html));
  assert.equal(built.slides, 1);
  assert.equal(built.inlinedAssets, 1);

  const doc = parseHtml(built.html);
  const scripts: DefaultTreeAdapterTypes.Element[] = [];
  const styles: DefaultTreeAdapterTypes.Element[] = [];
  walkElements(doc, (el, anc) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'script') {
      assert.equal(anc.includes('deck-stage'), false, 'no <script> may exist inside <deck-stage>');
      scripts.push(el);
    }
    if (tag === 'style' && anc.includes('section')) {
      styles.push(el);
    }
  });

  // 1. Section <style> preserves the literal string verbatim (runtime JS was NOT injected into <style>)
  assert.equal(styles.length, 1);
  const sectionStyleText = getText(styles[0]);
  assert.ok(
    sectionStyleText.includes(`<script src="deck-stage.js"></script>`),
    `section <style> literal must remain intact, got: ${sectionStyleText}`,
  );
  assert.doesNotMatch(sectionStyleText, /data-studio-runtime|studio-image-slots-state|customElements\.define/);

  // 2. All 3 real runtime scripts exist intact outside <deck-stage>, with zero external src attrs
  assert.equal(scripts.length, 3);
  for (const s of scripts) {
    assert.equal(getAttr(s, 'src'), undefined, 'no external script src may remain');
  }
  const stateScript = scripts.find((s) => getAttr(s, 'id') === 'studio-image-slots-state');
  const deckStageScript = scripts.find((s) => getAttr(s, 'data-studio-runtime') === 'deck-stage');
  const imageSlotScript = scripts.find((s) => getAttr(s, 'data-studio-runtime') === 'image-slot');
  assert.ok(stateScript, 'missing #studio-image-slots-state');
  assert.ok(deckStageScript, 'missing real deck-stage runtime script');
  assert.ok(imageSlotScript, 'missing real image-slot runtime script');

  assert.deepEqual(JSON.parse(getText(stateScript)), {});
  const deckStageJs = getText(deckStageScript);
  const imageSlotJs = getText(imageSlotScript);
  assert.match(deckStageJs, /customElements\.define/);
  assert.match(imageSlotJs, /customElements\.define/);
  assert.doesNotThrow(() => new Function(deckStageJs));
  assert.doesNotThrow(() => new Function(imageSlotJs));

  // 3. Local asset was still inlined cleanly
  assert.ok(built.html.includes(`data:image/png;base64,${pngBytes.toString('base64')}`));
});

// ── 5. Legitimate CSS / HTML / media standalone export stays regression-free ──

test('Legitimate CSS, data:image/*, local assets, escaped CSS strings, and multi-slide standalone export remain intact', async () => {
  const projectId = 'p0_p2_legit_regression';
  const assetsDir = studioAssetsDir(projectId);
  await mkdir(assetsDir, { recursive: true });
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x99, 0x88]);
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" fill="#1B1AB4"/></svg>');
  await Promise.all([
    writeFile(path.join(assetsDir, 'chart.png'), pngBytes),
    writeFile(path.join(assetsDir, 'icon.svg'), svgBytes),
  ]);

  const safeStringCss = sanitizeStyleSheetCss('.tag::before { content: "</style>"; color: #1B1AB4; }');
  assert.equal(safeStringCss, '.tag::before { content: "\\3c /style>"; color: #1B1AB4; }');

  const project = makeProject(projectId, [
    {
      id: 'legit-1',
      chapter: '概览',
      title: '合法样式与媒体回归测试',
      layoutId: 'auto',
      conclusion: '正常功能零影响',
      status: 'done',
      budgetSec: 60,
      sectionHtml: `<section data-layout="auto">
        <style>
          ${safeStringCss}
          .hero { background: linear-gradient(135deg, #1B1AB4 0%, #040A68 100%); font-family: 'Noto Sans SC', sans-serif; }
          .thumb { background-image: url("assets/chart.png"); }
          .inline-raster { background-image: url("data:image/png;base64,iVBORw0KGgo="); }
        </style>
        <div class="hero" style="display:flex;padding:48px;color:#FFFFFF;">
          <h1 class="tag">合法演示标题</h1>
          <img src="assets/chart.png" alt="chart">
          <img src="assets/icon.svg" alt="icon">
          <img src="data:image/png;base64,iVBORw0KGgo=" alt="raster-data">
          <svg viewBox="0 0 24 24"><defs><linearGradient id="g1"><stop offset="0%" stop-color="#1B1AB4"/></linearGradient></defs><rect width="24" height="24" fill="url(#g1)"/></svg>
        </div>
      </section>`,
    },
  ]);

  const built = await buildStandaloneDeckHtml(project);
  assert.doesNotThrow(() => assertValidStandaloneScripts(built.html));
  assert.equal(built.slides, 1);
  assert.equal(built.inlinedAssets, 2);
  assert.ok(built.html.includes('linear-gradient(135deg, #1B1AB4 0%, #040A68 100%)'));
  assert.ok(built.html.includes('\\3c /style>'));
  assert.ok(built.html.includes(`data:image/png;base64,${pngBytes.toString('base64')}`));
  assert.ok(built.html.includes(`data:image/svg+xml;base64,${svgBytes.toString('base64')}`));
  assert.ok(built.html.includes('data:image/png;base64,iVBORw0KGgo='));
  assert.ok(built.html.includes('url(#g1)'));
});

// ── 6. Review-r1-sec regression: CSS \22/\27 quote forging, quote parity, SVG script/XML prefix ──

test('P0-1 (review hardening): defeats \\22/\\27/\\" forged quotes in CSS and quote-parity behavior: bypasses', async () => {
  const maliciousSvgB64 = Buffer.from('<svg onload=alert(1)></svg>').toString('base64');

  const forgedInlinePayloads = [
    '\\22 ; background: url(https://evil.example/leak.png);',
    'color: red; \\27 ; background: url(https://evil.example/leak.png);',
    'x\\" ; background: url(https://evil.example/leak.png);',
    "x\\' ; background: url(https://evil.example/leak.png);",
    'x\\\\\\" ; background: url(https://evil.example/leak.png);',
    'x\\\\"a"; background: url(https://evil.example/leak.png);',
    '\\5c 22 ; background: url(https://evil.example/leak.png);',
    '\\22 ; background: url(\\5c 6a avascript:alert(1));',
    '\\22 ; background: url("\\5c 6a avascript:alert(1)");',
    '\\22 ; \\5c 65 xpression(alert(1));',
    '\\22 ; \\5c 40 import "https://evil.example/x.css";',
    `\\22 ; background: url(data:image/svg+xml;base64,${maliciousSvgB64});`,
    'content: " behavior:a"; background: url(https://evil.example/a.png);',
  ];

  for (const rawStyle of forgedInlinePayloads) {
    assert.equal(
      isDangerousInlineCssStyle(rawStyle),
      true,
      `isDangerousInlineCssStyle must reject forged/parity CSS: ${rawStyle}`,
    );

    const cleanedCss = sanitizeStyleSheetCss(rawStyle);
    assert.doesNotMatch(
      cleanedCss,
      /evil\.example|javascript:|expression\s*\(|@import|data:image\/svg\+xml/i,
      `sanitizeStyleSheetCss must neutralize payload: ${rawStyle} -> ${cleanedCss}`,
    );
    assert.equal(sanitizeStyleSheetCss(cleanedCss), cleanedCss, `idempotent for: ${rawStyle}`);

    const attrEsc = rawStyle.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const dirtySection = `<section data-layout="auto"><div style="${attrEsc}">ok</div></section>`;
    const cleanSection = sanitizeSectionHtml(dirtySection);
    assert.doesNotMatch(
      cleanSection,
      /evil\.example|javascript:|expression\s*\(|@import|data:image\/svg\+xml/i,
      `sanitizeSectionHtml must neutralize inline style: ${rawStyle}`,
    );
    assert.equal(sanitizeSectionHtml(cleanSection), cleanSection);

    const rawStandalone = `<html><body><deck-stage><section><div style="${attrEsc}">ok</div></section></deck-stage></body></html>`;
    assert.throws(
      () => assertValidStandaloneScripts(rawStandalone),
      /CSS/,
      `assertValidStandaloneScripts must reject inline style: ${rawStyle}`,
    );
  }

  // Same payloads inside <style> blocks
  const styleBlockPayloads = [
    '\\22 ; .x { background: url(https://evil.example/a.png); }',
    "\\27 ; .x { background: url(\\5c 6a avascript:alert(1)); }",
    'x\\" ; .x { background: url(https://evil.example/a.png); }',
    '.a { content: " behavior:a"; background: url(https://evil.example/a.png); }',
  ];
  for (const rawCss of styleBlockPayloads) {
    const cleaned = sanitizeStyleSheetCss(rawCss);
    assert.doesNotMatch(cleaned, /evil\.example|javascript:/i, `<style> payload must be neutralized: ${rawCss}`);
    assert.equal(sanitizeStyleSheetCss(cleaned), cleaned);

    const rawStandalone = `<html><body><deck-stage><section><style>${rawCss}</style></section></deck-stage></body></html>`;
    assert.throws(
      () => assertValidStandaloneScripts(rawStandalone),
      /CSS/,
      `assertValidStandaloneScripts must reject <style> payload: ${rawCss}`,
    );
  }

  // Sanitized quote-parity CSS (`content: " behavior:a"; background: none;`) survives standalone export cleanly
  const parityProject = makeProject('p0_quote_parity_clean', [
    {
      id: 's-parity',
      chapter: '安全',
      title: '引号奇偶校验',
      layoutId: 'auto',
      conclusion: '安全保留合法文案并清除外部 URL',
      status: 'done',
      budgetSec: 60,
      sectionHtml: `<section data-layout="auto"><style>.a { content: " behavior:a"; background: url(https://evil.example/a.png); }</style><p>保留</p></section>`,
    },
  ]);
  const parityBuilt = await buildStandaloneDeckHtml(parityProject);
  assert.doesNotThrow(() => assertValidStandaloneScripts(parityBuilt.html));
  assert.doesNotMatch(parityBuilt.html, /evil\.example/i);
  assert.ok(parityBuilt.html.includes('content: " behavior:a"'));
});

test('P0-1 (review hardening): rejects SVG-namespace <script> and XML namespace-prefixed SVG tags (<svg:script>, <svg:foreignObject>, <svg:style>)', () => {
  // SVG-namespace <script> carrying allowlisted runtime attributes must be rejected
  assert.throws(
    () =>
      assertValidStandaloneScripts(
        '<html><body><svg><script data-studio-runtime="deck-stage">alert(1)</script></svg><deck-stage></deck-stage></body></html>',
      ),
    /未授权的 <script>/,
  );
  assert.throws(
    () =>
      assertValidStandaloneScripts(
        '<html><body><svg><script type="application/json" id="studio-image-slots-state">{}</script></svg><deck-stage></deck-stage></body></html>',
      ),
    /未授权的 <script>/,
  );

  // XML namespace-prefixed dangerous tags inside data:image/svg+xml;base64 payloads
  const prefixedSvgPayloads = [
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:foreignObject><div>x</div></svg:foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:style>@import "https://evil.example/x.css";</svg:style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:style><![CDATA[@import "https://evil.example/x.css";]]></svg:style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:use href="https://evil.example/x.svg#a"/></svg>',
  ];
  for (const svg of prefixedSvgPayloads) {
    const b64 = Buffer.from(svg, 'utf8').toString('base64');
    const html = `<html><body><deck-stage><section><img src="data:image/svg+xml;base64,${b64}"></section></deck-stage></body></html>`;
    assert.throws(
      () => assertValidStandaloneScripts(html),
      /危险 URL 属性/,
      `must reject prefixed SVG payload: ${svg}`,
    );
  }

  // Clean XML-prefixed SVG without dangerous tags/styles still passes
  const cleanPrefixedSvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:rect width="10" height="10" fill="#1B1AB4"/></svg>',
    'utf8',
  ).toString('base64');
  assert.doesNotThrow(() =>
    assertValidStandaloneScripts(
      `<html><body><deck-stage><section><img src="data:image/svg+xml;base64,${cleanPrefixedSvg}"></section></deck-stage></body></html>`,
    ),
  );
});


