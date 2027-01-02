import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import ts from 'typescript';
import { AssetLibraryService } from './asset-service';
import {
  analyzeAndNormalizeSvg,
  assetBlobAbsPath,
  assetManifestBackupPath,
  assetManifestPath,
  assetsRootDir,
  assetThumbAbsPath,
  buildNormalizedInlineSvg,
  getAssetManifestDiskParseCount,
  invalidateAssetManifestCache,
  isSafeAssetId,
  loadAssetManifest,
  resolveAssetProtocolFile,
  sniffAssetFormat,
  sweepOrphanBlobsAndTemps,
} from './asset-store';
import { clearStorageCategory, getStorageOverview, type DataManagerOptions } from './data-manager';
import {
  applyLogoAsset,
  getXmlLocalName,
  isDangerousUrlValue,
  reconcileDeckChrome,
  sanitizeSectionHtml,
  sanitizeSvgContent,
} from './ppt-styles';
import {
  clearRedactedHtmlCache,
  invalidateStudioAgentSession,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import { buildStandaloneDeckHtml } from './studio-html-export';
import {
  handleStudioRequest,
  isAllowedStudioFile,
  isAllowedStudioReferrer,
  resolveStudioUrlToFilePath,
} from './studio-protocol';
import { gcUnreferencedProjectAssets, StudioService } from './studio-service';
import {
  renderDeckHtmlFromProject,
  saveStudioProject,
  studioDeckDir,
  writeDeckHtmlFromProject,
} from './studio-store';
import type { StudioProject } from './types';
import { WikiService } from './wiki-service';

// ── Synthetic minimal valid image builders (zero external fixtures) ───────────

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeMinimalPng(
  width: number,
  height: number,
  opts?: { alpha?: boolean; seed?: number; minBytes?: number },
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opts?.alpha ? 6 : 2; // 6 = RGBA, 2 = RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // Tiny valid compressed payload (safe even for large header dimensions in bomb tests)
  const seed = opts?.seed ?? 12;
  const rawScanline = opts?.alpha
    ? Buffer.from([0, seed, 34, 56, 255])
    : Buffer.from([0, seed, 34, 56]);
  const idat = deflateSync(rawScanline);
  const chunks = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat)];
  if (opts?.minBytes && opts.minBytes > 128) {
    const pad = Buffer.alloc(opts.minBytes, (seed + 0x41) & 0x7f);
    chunks.push(pngChunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'ascii'), pad])));
  }
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

async function makeMinimalPptxWithImage(outPath: string, imageBytes: Buffer): Promise<void> {
  const zip = new JSZip();
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
  );
  zip.file(
    'ppt/slides/slide1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>原演示文稿核心页</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`,
  );
  zip.file(
    'ppt/slides/_rels/slide1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`,
  );
  zip.file('ppt/media/image1.png', imageBytes);
  await writeFile(outPath, await zip.generateAsync({ type: 'nodebuffer' }));
}

function findElementsByTag(
  html: string,
  tagName: string,
): DefaultTreeAdapterTypes.Element[] {
  const frag = parseFragment(html);
  const out: DefaultTreeAdapterTypes.Element[] = [];
  const target = tagName.toLowerCase();
  const walk = (parent: DefaultTreeAdapterTypes.ParentNode) => {
    for (const child of parent.childNodes ?? []) {
      if (!('tagName' in child)) continue;
      const el = child as DefaultTreeAdapterTypes.Element;
      if (getXmlLocalName(el.tagName.toLowerCase()) === target) out.push(el);
      walk(el);
    }
  };
  walk(frag);
  return out;
}

function getAstAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const target = name.toLowerCase();
  return el.attrs?.find((a) => a.name.toLowerCase() === target)?.value;
}

function makeMinimalJpeg(width: number, height: number, seed = 1): Buffer {
  // Spec-valid SOI + 3-component SOF0 (length 17) + EOI (23 bytes total)
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0; // SOF0
  sof.writeUInt16BE(17, 2); // segment length including these 2 bytes
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3; // 3 components (Y, Cb, Cr)
  sof[10] = 1; sof[11] = 0x11; sof[12] = seed & 0xff;
  sof[13] = 2; sof[14] = 0x11; sof[15] = 1;
  sof[16] = 3; sof[17] = 0x11; sof[18] = 1;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

function makeMinimalGif(width: number, height: number, transparent = true): Buffer {
  const header = Buffer.from('GIF89a', 'ascii');
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0x00;
  const gce = Buffer.from([0x21, 0xf9, 0x04, transparent ? 0x01 : 0x00, 0x00, 0x00, 0x00, 0x00]);
  return Buffer.concat([header, lsd, gce, Buffer.from([0x3b])]);
}

function makeMinimalWebp(width: number, height: number, alpha = true): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[20] = alpha ? 0x10 : 0x00;
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

function makeMinimalAvif(width: number, height: number): Buffer {
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('avif', 8, 'ascii');
  ftyp.writeUInt32BE(0, 12);
  ftyp.write('mif1', 16, 'ascii');

  const ispe = Buffer.alloc(20);
  ispe.writeUInt32BE(20, 0);
  ispe.write('ispe', 4, 'ascii');
  ispe.writeUInt32BE(0, 8);
  ispe.writeUInt32BE(width, 12);
  ispe.writeUInt32BE(height, 16);

  return Buffer.concat([ftyp, ispe]);
}

let tmpRoot = '';
let testSeq = 0;

async function withFreshEnv<T>(fn: (dirs: { assets: string; studio: string; wikis: string; root: string }) => Promise<T>): Promise<T> {
  testSeq += 1;
  const sub = path.join(tmpRoot, `case-${testSeq}`);
  const dirs = {
    root: sub,
    assets: path.join(sub, 'assets'),
    studio: path.join(sub, 'studio'),
    wikis: path.join(sub, 'wikis'),
  };
  await mkdir(dirs.root, { recursive: true });
  const prevAssets = process.env.ASSET_LIB_TEST_ROOT;
  const prevStudio = process.env.STUDIO_TEST_ROOT;
  const prevWiki = process.env.WIKI_TEST_ROOT;
  process.env.ASSET_LIB_TEST_ROOT = dirs.assets;
  process.env.STUDIO_TEST_ROOT = dirs.studio;
  process.env.WIKI_TEST_ROOT = dirs.wikis;
  invalidateAssetManifestCache();
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  try {
    return await fn(dirs);
  } finally {
    invalidateAssetManifestCache();
    invalidateStudioAgentSession();
    clearRedactedHtmlCache();
    if (prevAssets === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
    else process.env.ASSET_LIB_TEST_ROOT = prevAssets;
    if (prevStudio === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudio;
    if (prevWiki === undefined) delete process.env.WIKI_TEST_ROOT;
    else process.env.WIKI_TEST_ROOT = prevWiki;
  }
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-asset-lib-test-'));
});

after(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── 1. Magic-byte sniffing, extension spoofing & 64MP pixel bomb guard ───────

test('magic-byte sniffing validates 6 formats, overrides spoofed extensions, and blocks HTML/64MP bombs', async () => {
  assert.deepEqual(sniffAssetFormat(makeMinimalPng(64, 64)), { ext: 'png', mime: 'image/png' });
  assert.deepEqual(sniffAssetFormat(makeMinimalJpeg(64, 64)), { ext: 'jpg', mime: 'image/jpeg' });
  assert.deepEqual(sniffAssetFormat(makeMinimalWebp(64, 64)), { ext: 'webp', mime: 'image/webp' });
  assert.deepEqual(sniffAssetFormat(makeMinimalGif(64, 64)), { ext: 'gif', mime: 'image/gif' });
  assert.deepEqual(sniffAssetFormat(makeMinimalAvif(64, 64)), { ext: 'avif', mime: 'image/avif' });
  assert.deepEqual(
    sniffAssetFormat(Buffer.from('<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>')),
    { ext: 'svg', mime: 'image/svg+xml' },
  );
  assert.equal(sniffAssetFormat(Buffer.from('<!DOCTYPE html><html><body><svg></svg></body></html>')), null);
  assert.equal(sniffAssetFormat(Buffer.from('MZ\x90\x00\x03\x00\x00\x00')), null);

  await withFreshEnv(async ({ root }) => {
    const svc = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svc.init();

    // Spoofed .jpg actually containing PNG RGBA bytes -> stored as ext:'png', mime:'image/png', hasAlpha:true
    const spoofedFile = path.join(root, 'fake.jpg');
    await writeFile(spoofedFile, makeMinimalPng(128, 64, { alpha: true }));
    const res = await svc.ingestPaths([spoofedFile], { scope: 'global' });
    assert.equal(res.added.length, 1);
    assert.equal(res.added[0].ext, 'png');
    assert.equal(res.added[0].mime, 'image/png');
    assert.equal(res.added[0].hasAlpha, true);
    assert.equal(res.added[0].pixelMeta?.orientation, 'landscape');
    assert.ok(isSafeAssetId(res.added[0].id));

    // Spoofed .png containing HTML -> rejected
    const htmlAsPng = path.join(root, 'xss.png');
    await writeFile(htmlAsPng, '<html><script>alert(1)</script></html>', 'utf8');
    const badRes = await svc.ingestPaths([htmlAsPng], { scope: 'global' });
    assert.equal(badRes.added.length, 0);
    assert.equal(badRes.skipped.length, 1);
    assert.match(badRes.skipped[0].reason, /不支持/);

    // 64MP decompression bomb (10000x10000 = 100MP) -> rejected
    await assert.rejects(
      () => svc.ingestBytes({ name: 'bomb-100mp.png', bytes: makeMinimalPng(10_000, 10_000) }),
      /64MP/,
    );

    // Dimension > 12000px (12500x100) -> rejected
    await assert.rejects(
      () => svc.ingestBytes({ name: 'wide-bomb.png', bytes: makeMinimalPng(12_500, 100) }),
      /12000|64MP/,
    );

    // Malformed zero-dimension PNG cannot bypass 64MP guard
    await assert.rejects(
      () => svc.ingestBytes({ name: 'zero.png', bytes: makeMinimalPng(0, 0) }),
      /尺寸/,
    );

    // Valid AVIF dimensions parsed cleanly
    const avifRes = await svc.ingestBytes({ name: 'hero.avif', bytes: makeMinimalAvif(800, 600) });
    assert.equal(avifRes.asset.ext, 'avif');
    assert.equal(avifRes.asset.width, 800);
    assert.equal(avifRes.asset.height, 600);
  });
});

// ── 2. SVG XSS hardening, namespace prefixes, <!ENTITY>, <use>, <style> expansion, monochrome vs dual-color ──

test('SVG sanitizer blocks namespace XSS, <!ENTITY>, <use>, node/depth bombs, and asset: URLs', () => {
  // Namespace-prefixed script, use, feImage external href, ev:* handler
  const hostileSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" xmlns:ev="http://www.w3.org/2001/xml-events" viewBox="0 0 24 24">',
    '<svg:script>alert(1)</svg:script>',
    '<svg:use href="#foo"></svg:use>',
    '<use xlink:href="https://evil.example/sprite.svg#a"/>',
    '<feImage href="https://evil.example/leak.png"/>',
    '<rect width="10" height="10" fill="#1A56C2" ev:event="load" svg:onclick="alert(2)" xml:base="https://evil.example/"/>',
    '</svg>',
  ].join('');
  const clean = sanitizeSvgContent(hostileSvg);
  assert.doesNotMatch(clean, /script|<use|svg:use|evil\.example|onclick|ev:event|xml:base/i);
  assert.match(clean, /<rect\b/);

  // Strict <!ENTITY> rejection
  const entitySvg = '<!DOCTYPE svg [<!ENTITY lol "lol">]><svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>';
  assert.throws(() => sanitizeSvgContent(entitySvg, { rejectEntity: true }), /ENTITY/);
  // Default mode strips <!ENTITY> cleanly (preserves style-archive backward compat)
  const strippedEntity = sanitizeSvgContent(entitySvg);
  assert.doesNotMatch(strippedEntity, /<!ENTITY|<!DOCTYPE/i);

  // > 2MB SVG rejected
  const oversizedSvg = `<svg viewBox="0 0 24 24"><path d="M0 0h10"/><!-- ${'a'.repeat(2 * 1024 * 1024 + 64)} --></svg>`;
  assert.throws(() => sanitizeSvgContent(oversizedSvg), /2 MB/);

  // > 4000 nodes rejected
  const manyNodes = `<svg viewBox="0 0 24 24">${'<rect width="1" height="1"/>'.repeat(4005)}</svg>`;
  assert.throws(() => sanitizeSvgContent(manyNodes), /4000/);

  // > 32 depth rejected
  const deepSvg = `<svg viewBox="0 0 24 24">${'<g>'.repeat(36)}<path d="M0 0h1"/>${'</g>'.repeat(36)}</svg>`;
  assert.throws(() => sanitizeSvgContent(deepSvg), /32/);

  // asset: URL scheme blocked in isDangerousUrlValue and sanitizeSectionHtml
  assert.equal(isDangerousUrlValue('asset://ast_0123456789ab'), true);
  assert.equal(isDangerousUrlValue('asset:ast_0123456789ab'), true);
  const sec = sanitizeSectionHtml('<section><img src="asset://ast_0123456789ab"><img src="assets/ok.png"></section>');
  assert.doesNotMatch(sec, /asset:\/\//i);
  assert.match(sec, /assets\/ok\.png/);
});

test('SVG Tier 0 analysis expands simple <style>, completes viewBox, guards evenodd/complex features, and prevents dual-color false tinting', async () => {
  // 1. Missing viewBox + simple <style>.cls-1{fill:#1A56C2}</style> -> viewBox completed, <style> stripped, monochrome tintable!
  const figmaSvg = '<svg width="48" height="48"><style>.cls-1{fill:#1A56C2;}</style><path class="cls-1" d="M4 4h40v40H4z"/></svg>';
  const analyzed = analyzeAndNormalizeSvg(figmaSvg);
  assert.equal(analyzed.svgMeta.viewBox, '0 0 48 48');
  assert.equal(analyzed.svgMeta.isSimpleVector, true);
  assert.equal(analyzed.svgMeta.isMonochrome, true);
  assert.doesNotMatch(analyzed.normalizedSvg, /<style/i);
  assert.match(analyzed.normalizedSvg, /fill="#1A56C2"/i);
  const inlineTint = buildNormalizedInlineSvg(analyzed.normalizedSvg, { colorMode: 'monochrome', stripDimensions: true });
  assert.equal(inlineTint.svgTintable, true);
  assert.match(inlineTint.svg, /fill="currentColor"/);
  assert.doesNotMatch(inlineTint.svg, /\bwidth="/);

  // 2. Full-canvas white bg rect + single foreground color -> still monochrome
  const whiteBgSvg =
    '<svg viewBox="0 0 24 24"><rect width="24" height="24" fill="#FFFFFF"/><path fill="#111111" d="M2 2h20v20H2z"/></svg>';
  const whiteBgRes = analyzeAndNormalizeSvg(whiteBgSvg);
  assert.equal(whiteBgRes.svgMeta.isMonochrome, true);
  assert.equal(whiteBgRes.pixelMeta.recommendedBg, 'light');

  // 3. Dual-color badge (blue circle + inner white checkmark) -> NOT monochrome (anti-false-tinting!)
  const dualColorSvg =
    '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#1A56C2"/><path fill="#FFFFFF" d="M8 12l3 3 5-6"/></svg>';
  const dualRes = analyzeAndNormalizeSvg(dualColorSvg);
  assert.equal(dualRes.svgMeta.isSimpleVector, true);
  assert.equal(dualRes.svgMeta.isMonochrome, false);
  const dualInline = buildNormalizedInlineSvg(dualRes.normalizedSvg, { colorMode: 'monochrome' });
  assert.equal(dualInline.svgTintable, false);
  assert.doesNotMatch(dualInline.svg, /currentColor/);

  // 4. Complex features: evenodd multi-subpath, gradient, text, image, filter, mask, clipPath, complex <style>
  const evenOddSvg =
    '<svg viewBox="0 0 24 24"><path fill="#111111" fill-rule="evenodd" d="M2 2h20v20H2z M6 6h12v12H6z"/></svg>';
  const evenOddRes = analyzeAndNormalizeSvg(evenOddSvg);
  assert.equal(evenOddRes.svgMeta.hasEvenOddMultiPath, true);
  assert.equal(evenOddRes.svgMeta.isSimpleVector, false);

  const gradSvg =
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g1"><stop offset="0" stop-color="#1A56C2"/></linearGradient></defs><rect width="24" height="24" fill="url(#g1)"/></svg>';
  assert.equal(analyzeAndNormalizeSvg(gradSvg).svgMeta.isSimpleVector, false);

  const textSvg = '<svg viewBox="0 0 100 40"><text x="4" y="20" fill="#111">Brand</text></svg>';
  const textRes = analyzeAndNormalizeSvg(textSvg);
  assert.equal(textRes.svgMeta.isSimpleVector, false);
  assert.equal(textRes.svgMeta.hasText, true);

  const complexStyleSvg = '<svg viewBox="0 0 24 24"><style>g > path { fill: #111; }</style><g><path d="M0 0h24v24H0z"/></g></svg>';
  assert.equal(analyzeAndNormalizeSvg(complexStyleSvg).svgMeta.isSimpleVector, false);

  // 5. Reject SVG containing <!ENTITY> via AssetLibraryService
  await withFreshEnv(async () => {
    const svc = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svc.init();
    await assert.rejects(
      () =>
        svc.ingestBytes({
          name: 'xxe.svg',
          svgText: '<!DOCTYPE svg [<!ENTITY x "y">]><svg viewBox="0 0 24 24"><path d="M0 0h10"/></svg>',
        }),
      /ENTITY/,
    );
  });
});

// ── 3. CAS dedup, ref-counted deletion, manifest .bak rollback & blobs/ recovery ──

test('CAS deduplicates physical blobs across scopes, trashes only on refcount 0, and recovers manifest from .bak and blobs/', async () => {
  await withFreshEnv(async () => {
    const trashed: string[] = [];
    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      trashItem: async (fp) => {
        trashed.push(fp);
        await rm(fp, { force: true });
      },
    });
    await svc.init();

    const pngBytes = makeMinimalPng(200, 120, { alpha: true, seed: 7 });
    const g1 = await svc.ingestBytes({ name: 'acme-logo.png', bytes: pngBytes, scope: 'global', kind: 'logo' });
    assert.equal(g1.duplicated, false);

    // Same scope + same sha256 -> logical dedup
    const g1Dup = await svc.ingestBytes({ name: 'acme-copy.png', bytes: pngBytes, scope: 'global', kind: 'logo' });
    assert.equal(g1Dup.duplicated, true);
    assert.equal(g1Dup.asset.id, g1.asset.id);

    // Different scope (project) + same sha256 -> independent metadata sharing 1 physical blob
    const p1 = await svc.ingestBytes({
      name: 'project-logo.png',
      bytes: pngBytes,
      scope: 'project',
      wikiId: 'wiki-alpha01',
      kind: 'logo',
    });
    assert.equal(p1.duplicated, false);
    assert.notEqual(p1.asset.id, g1.asset.id);
    assert.equal(p1.asset.sha256, g1.asset.sha256);

    const blobPath = assetBlobAbsPath(g1.asset.sha256, 'png');
    assert.equal(existsSync(blobPath), true);

    // Deleting g1 must NOT delete shared physical blob because p1 still references it
    const del1 = await svc.delete([g1.asset.id]);
    assert.deepEqual(del1.deleted, [g1.asset.id]);
    assert.equal(existsSync(blobPath), true);
    assert.equal(trashed.length, 0);

    // Deleting p1 drops refcount to 0 -> blob moved to Trash!
    const del2 = await svc.delete([p1.asset.id]);
    assert.deepEqual(del2.deleted, [p1.asset.id]);
    assert.equal(existsSync(blobPath), false);
    assert.equal(trashed.length, 1);

    // Test manifest.json.bak rollback
    const a1 = await svc.ingestBytes({ name: 'first.png', bytes: makeMinimalPng(80, 80, { seed: 11 }) });
    const a2 = await svc.ingestBytes({ name: 'second.png', bytes: makeMinimalPng(90, 90, { seed: 22 }) });
    assert.equal(existsSync(assetManifestBackupPath()), true);

    // Corrupt primary manifest.json -> recovers from .bak (which has at least a1)
    await writeFile(assetManifestPath(), '{corrupt json', 'utf8');
    const recoveredFromBak = await loadAssetManifest();
    assert.ok(recoveredFromBak.items.some((i) => i.id === a1.asset.id));

    // Corrupt BOTH manifest.json and manifest.json.bak -> scans blobs/ and recovers both blobs!
    await writeFile(assetManifestPath(), 'broken-1', 'utf8');
    await writeFile(assetManifestBackupPath(), 'broken-2', 'utf8');
    const rebuiltFromBlobs = await loadAssetManifest();
    const shas = new Set(rebuiltFromBlobs.items.map((i) => i.sha256));
    assert.equal(shas.has(a1.asset.sha256), true);
    assert.equal(shas.has(a2.asset.sha256), true);

    // Orphan .tmp and unreferenced blob sweep
    const staleTmp = path.join(assetsRootDir(), 'manifest.json.orphan.tmp');
    await writeFile(staleTmp, 'tmp', 'utf8');
    const swept = await sweepOrphanBlobsAndTemps({ minAgeMs: 0 });
    assert.ok(swept.removedTemps >= 1);
    assert.equal(existsSync(staleTmp), false);
  });
});

// ── 4. Brand default exclusivity & studio://assets protocol 403 isolation ────

test('brand defaults are exclusive per (scope, wikiId, variantSlot) and studio://assets enforces strict Referrer 403 & SVG sandbox', async () => {
  await withFreshEnv(async () => {
    const svc = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svc.init();

    const light1 = await svc.ingestBytes({
      name: 'brand-light-1.svg',
      svgText: '<svg viewBox="0 0 120 40"><path fill="#1A56C2" d="M0 0h120v40H0z"/></svg>',
      kind: 'logo',
      logoVariant: 'light-bg',
      scope: 'global',
    });
    const light2 = await svc.ingestBytes({
      name: 'brand-mark.svg',
      svgText: '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="16" fill="#0F172A"/></svg>',
      kind: 'logo',
      logoVariant: 'mark',
      scope: 'global',
    });
    const dark1 = await svc.ingestBytes({
      name: 'brand-dark.svg',
      svgText: '<svg viewBox="0 0 120 40"><path fill="#FFFFFF" d="M0 0h120v40H0z"/></svg>',
      kind: 'logo',
      logoVariant: 'dark-bg',
      scope: 'global',
    });

    await svc.setBrandDefault(light1.asset.id, true);
    await svc.setBrandDefault(dark1.asset.id, true);
    // Light and dark slots coexist!
    assert.equal(svc.getSummary(light1.asset.id)?.isBrandDefault, true);
    assert.equal(svc.getSummary(dark1.asset.id)?.isBrandDefault, true);

    // Setting mark (light slot) as default replaces light1 while keeping dark1!
    await svc.setBrandDefault(light2.asset.id, true);
    assert.equal(svc.getSummary(light1.asset.id)?.isBrandDefault, undefined);
    assert.equal(svc.getSummary(light2.asset.id)?.isBrandDefault, true);
    assert.equal(svc.getSummary(dark1.asset.id)?.isBrandDefault, true);

    // Protocol Referrer isolation
    const assetUrl = light2.asset.rawUrl; // studio://assets/<id>/file?v=<sha8>
    assert.equal(
      isAllowedStudioReferrer(new URL(assetUrl), 'studio://project/st_abc123/deck/index.html'),
      false,
    );
    assert.equal(
      isAllowedStudioReferrer(new URL(assetUrl), 'studio://styles/cobalt-white/layouts.html'),
      false,
    );
    assert.equal(isAllowedStudioReferrer(new URL(assetUrl), 'http://localhost:5173/prep.html'), true);
    assert.equal(isAllowedStudioReferrer(new URL(assetUrl), ''), true);

    // handleStudioRequest returns 403 for studio:// referrer
    const forbiddenResp = await handleStudioRequest({
      url: assetUrl,
      referrer: 'studio://project/st_abc123/deck/index.html',
      headers: new Headers(),
    });
    assert.equal(forbiddenResp.status, 403);

    // handleStudioRequest returns 200 + sandbox CSP + immutable cache for PrepWindow
    const okResp = await handleStudioRequest({
      url: assetUrl,
      referrer: 'http://localhost:5173/prep.html',
      headers: new Headers(),
    });
    assert.equal(okResp.status, 200);
    assert.equal(okResp.headers.get('content-security-policy'), 'sandbox');
    assert.equal(okResp.headers.get('x-content-type-options'), 'nosniff');
    assert.match(okResp.headers.get('cache-control') || '', /immutable/);

    // Invalid ID -> 404
    const badIdResp = await handleStudioRequest({
      url: 'studio://assets/..%2Fmanifest.json/file',
      headers: new Headers(),
    });
    assert.equal(badIdResp.status, 404);

    // resolveStudioUrlToFilePath NEVER resolves assets host
    assert.equal(resolveStudioUrlToFilePath(assetUrl), null);
    assert.equal(resolveStudioUrlToFilePath(light2.asset.thumbUrl), null);

    // isAllowedStudioFile NEVER allows .js or .html inside assetsRootDir
    const evilJs = path.join(assetsRootDir(), 'evil.js');
    const evilHtml = path.join(assetsRootDir(), 'evil.html');
    await writeFile(evilJs, 'alert(1)', 'utf8');
    await writeFile(evilHtml, '<script>alert(1)</script>', 'utf8');
    assert.equal(isAllowedStudioFile(evilJs), false);
    assert.equal(isAllowedStudioFile(evilHtml), false);
    assert.equal(isAllowedStudioFile(assetBlobAbsPath(light2.asset.sha256, 'svg')), true);

    // getInlineSvg returns sanitized currentColor SVG for monochrome simple vector
    const inline = await svc.getInlineSvg(light2.asset.id);
    assert.ok(inline);
    assert.equal(inline.isMonochrome, true);
    assert.equal(inline.svgTintable, true);
    assert.match(inline.svg, /currentColor/);
  });
});

// ── 5. Copy-on-Use materialization, delete safety, logoAssetDark GC protection & dual-state logo chrome ──

test('Studio Copy-on-Use survives library deletion, protects logoAssetDark in GC, and renders dual-state logos', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const lightLogo = await assets.ingestBytes({
      name: 'acme-light.png',
      bytes: makeMinimalPng(240, 80, { alpha: true, seed: 31 }),
      kind: 'logo',
      logoVariant: 'light-bg',
      scope: 'global',
    });
    const darkLogo = await assets.ingestBytes({
      name: 'acme-dark.png',
      bytes: makeMinimalPng(240, 80, { alpha: true, seed: 32 }),
      kind: 'logo',
      logoVariant: 'dark-bg',
      scope: 'global',
    });
    const productShot = await assets.ingestBytes({
      name: 'dashboard-alpha.png',
      bytes: makeMinimalPng(800, 500, { alpha: true, seed: 33 }),
      kind: 'product',
      scope: 'global',
      description: '主控制台界面截图',
      tags: ['控制台'],
    });
    const opaquePhoto = await assets.ingestBytes({
      name: 'team-photo.jpg',
      bytes: makeMinimalJpeg(600, 400, 34),
      kind: 'photo',
      scope: 'global',
    });

    await assets.setBrandDefault(lightLogo.asset.id, true);
    await assets.setBrandDefault(darkLogo.asset.id, true);

    const studio = new StudioService({ assets });
    const proj = await studio.createProject('资源库联调测试', 'cobalt-white');
    proj.slides = [
      {
        id: 's-light',
        layoutId: 'cover',
        chapter: '封面',
        title: '浅底封面',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml:
          '<section data-layout="cover" style="background:#FFFFFF;color:#111111;"><div data-studio-role="brand-logo" style="width:40px;height:40px;"></div><image-slot id="slot-hero" data-prompt="产品图"></image-slot></section>',
      },
      {
        id: 's-dark',
        layoutId: 'chapter',
        chapter: '深色章节',
        title: '深底页',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml:
          '<section data-layout="chapter" style="background:#0F172A;color:#FFFFFF;"><div data-studio-role="brand-logo" style="width:40px;height:40px;"></div><image-slot id="slot-photo" data-prompt="团队实拍"></image-slot></section>',
      },
    ];
    await saveStudioProject(proj);

    // Apply light logo (auto-pairs dark logo!)
    await studio.applyAssetAsLogo(lightLogo.asset.id, proj.id);
    assert.ok(proj.outline?.logoAsset?.startsWith(`assets/lib-${lightLogo.asset.id.slice(4)}-`));
    assert.ok(proj.outline?.logoAssetDark?.startsWith(`assets/lib-${darkLogo.asset.id.slice(4)}-`));

    // Verify dual-state logo chrome rendering via renderDeckHtmlFromProject
    const rendered = renderDeckHtmlFromProject(proj);
    assert.ok(rendered.sections[0].includes(proj.outline!.logoAsset!), 'light slide uses logoAsset');
    assert.ok(rendered.sections[1].includes(proj.outline!.logoAssetDark!), 'dark slide uses logoAssetDark');

    // Verify monochrome SVG fallback inversion in applyLogoAsset when no logoAssetDark is set
    const monoDarkHtml = applyLogoAsset(
      '<section style="background:#0F172A;"><div data-studio-role="brand-logo" style="width:36px;height:36px;"></div></section>',
      'assets/mono.svg',
      {
        isDarkSlide: true,
        monochromeLogoSvg: '<svg viewBox="0 0 24 24"><path fill="#111111" d="M0 0h24v24H0z"/></svg>',
      },
    );
    assert.match(monoDarkHtml, /#FFFFFF/i);
    assert.match(monoDarkHtml, /data-studio-logo="1"/);

    // Apply transparent PNG to slot -> adds transparent, data-asset-id, data-source="user"
    await studio.applyAssetToSlot('slot-hero', productShot.asset.id, proj.id);
    assert.match(proj.slides[0].sectionHtml, /\btransparent\b/);
    assert.match(proj.slides[0].sectionHtml, new RegExp(`data-asset-id="${productShot.asset.id}"`));
    assert.match(proj.slides[0].sectionHtml, /data-source="user"/);

    // Apply opaque JPEG to slot -> does NOT add transparent attribute
    await studio.applyAssetToSlot('slot-photo', opaquePhoto.asset.id, proj.id);
    assert.doesNotMatch(proj.slides[1].sectionHtml, /\btransparent\b/);
    assert.match(proj.slides[1].sectionHtml, new RegExp(`data-asset-id="${opaquePhoto.asset.id}"`));

    // Verify expectedStudioId race guard rejects mismatched project ID
    await assert.rejects(
      () => studio.applyAssetToSlot('slot-hero', productShot.asset.id, 'wrong-studio-id'),
      /方案已切换/,
    );

    // Verify GC protects logoAssetDark even when NO slide references it (e.g. slides cleared)
    const darkLogoDiskPath = path.join(studioDeckDir(proj.id), proj.outline!.logoAssetDark!);
    assert.equal(existsSync(darkLogoDiskPath), true);
    const savedSlides = proj.slides;
    proj.slides = [];
    // Also remove darkLogo from uploadedImages to ensure GC specifically protects outline.logoAssetDark!
    proj.uploadedImages = (proj.uploadedImages ?? []).filter(
      (u) => u.assetRelPath !== proj.outline!.logoAssetDark,
    );
    const removedByGc = await gcUnreferencedProjectAssets(proj);
    assert.equal(removedByGc.includes(proj.outline!.logoAssetDark!), false, 'GC must never delete logoAssetDark');
    assert.equal(existsSync(darkLogoDiskPath), true);
    proj.slides = savedSlides;
    await saveStudioProject(proj);

    // Verify getUsages detects both slide usage and logo usage
    const shotUsages = await assets.getUsages(productShot.asset.id);
    assert.equal(shotUsages.length, 1);
    assert.equal(shotUsages[0].studioId, proj.id);
    assert.deepEqual(shotUsages[0].slideNumbers, [1]);

    const darkLogoUsages = await assets.getUsages(darkLogo.asset.id);
    assert.equal(darkLogoUsages.length, 1);
    assert.equal(darkLogoUsages[0].asLogoDark, true);

    // Delete asset from library -> historical PPT materialized snapshot remains 100% intact!
    const shotRel = proj.uploadedImages!.find((u) => u.sourceAssetId === productShot.asset.id)!.assetRelPath;
    const shotDiskInProject = path.join(studioDeckDir(proj.id), shotRel);
    assert.equal(existsSync(shotDiskInProject), true);
    await assets.delete([productShot.asset.id]);
    assert.equal(assets.getRecord(productShot.asset.id), null);
    assert.equal(existsSync(shotDiskInProject), true, 'deleting from Asset Library must NOT break existing PPT');
    const deckHtml = await readFile(path.join(studioDeckDir(proj.id), 'index.html'), 'utf8');
    assert.ok(deckHtml.includes(shotRel));

    // Verify saveUploadedImageToAssets promotes session image into library
    const sessionFile = path.join(studioDeckDir(proj.id), 'assets', 'session-only.png');
    await writeFile(sessionFile, makeMinimalPng(300, 200, { alpha: true, seed: 99 }));
    proj.uploadedImages = [
      ...(proj.uploadedImages ?? []),
      {
        id: 'img-session-1',
        name: '临时架构图.png',
        assetRelPath: 'assets/session-only.png',
        origin: 'session',
      },
    ];
    await saveStudioProject(proj);
    const savedToLib = await studio.saveUploadedImageToAssets(
      'img-session-1',
      { scope: 'global', kind: 'product', tags: ['架构'] },
      proj.id,
    );
    assert.equal(savedToLib.duplicated, false);
    assert.equal(proj.uploadedImages.find((u) => u.id === 'img-session-1')?.sourceAssetId, savedToLib.asset.id);
    assert.equal(proj.uploadedImages.find((u) => u.id === 'img-session-1')?.origin, 'library');
  });
});

// ── 6. startFromHub & sendChat assetRefs + useBrandDefaults prompt injection ──

test('startFromHub and sendChat materialize assetRefs + useBrandDefaults and inject clear instructions', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const lightLogo = await assets.ingestBytes({
      name: 'corp-logo.png',
      bytes: makeMinimalPng(200, 60, { alpha: true, seed: 41 }),
      kind: 'logo',
      logoVariant: 'light-bg',
      scope: 'global',
    });
    const darkLogo = await assets.ingestBytes({
      name: 'corp-logo-dark.png',
      bytes: makeMinimalPng(200, 60, { alpha: true, seed: 42 }),
      kind: 'logo',
      logoVariant: 'dark-bg',
      scope: 'global',
    });
    await assets.setBrandDefault(lightLogo.asset.id, true);
    await assets.setBrandDefault(darkLogo.asset.id, true);

    const refAsset = await assets.ingestBytes({
      name: '控制台总览.png',
      bytes: makeMinimalPng(960, 540, { alpha: false, seed: 43 }),
      kind: 'product',
      scope: 'global',
      description: '核心工作台产品图',
    });

    const capturedPrompts: string[] = [];
    const studio = new StudioService({
      assets,
      agentRunner: (async (opts: { userPrompt: string }) => {
        capturedPrompts.push(opts.userPrompt);
        return { reply: '已收到素材', mutated: false };
      }) as unknown as NonNullable<ConstructorParameters<typeof StudioService>[0]>['agentRunner'],
    });

    const created = await studio.startFromHub({
      prompt: '请制作产品发布方案，放入核心工作台截图',
      styleId: 'cobalt-white',
      attachments: [],
      assetRefs: [
        {
          assetId: refAsset.asset.id,
          name: refAsset.asset.name,
          kind: refAsset.asset.kind,
          scope: refAsset.asset.scope,
          roleHint: 'mandatory',
        },
      ],
      useBrandDefaults: true,
    });
    assert.ok(created?.projectId);

    // Wait for background hub chat turn to settle
    await studio.waitForIdle();

    assert.ok(studio.project?.outline?.logoAsset?.includes(lightLogo.asset.id.slice(4)));
    assert.ok(studio.project?.outline?.logoAssetDark?.includes(darkLogo.asset.id.slice(4)));
    assert.ok(studio.project?.uploadedImages?.some((u) => u.sourceAssetId === refAsset.asset.id && u.origin === 'library'));
    assert.equal(capturedPrompts.length, 1);
    assert.match(capturedPrompts[0], /本轮引用的资源库素材/);
    assert.match(capturedPrompts[0], new RegExp(refAsset.asset.id));
    assert.match(capturedPrompts[0], /必用素材/);
    assert.match(capturedPrompts[0], /已自动注入品牌默认资产/);
    assert.match(capturedPrompts[0], /corp-logo/);
    assert.match(capturedPrompts[0], /corp-logo-dark/);

    // Verify usageCount is incremented exactly ONCE (never double-counted by startFromHub -> sendChat)
    assert.equal(assets.getSummary(refAsset.asset.id)?.usageCount, 1);
    assert.equal(assets.getSummary(lightLogo.asset.id)?.usageCount, 1);
    assert.equal(assets.getSummary(darkLogo.asset.id)?.usageCount, 1);
  });
});

// ── 7. WikiService.delete triggers soft-downgrade to global with wiki name tag ──

test('WikiService.delete soft-downgrades project assets to global and appends original wiki name tag', async () => {
  await withFreshEnv(async () => {
    const wiki = new WikiService();
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();
    wiki.onWikiDeleted((wikiId, wikiName) => assets.handleWikiDeleted(wikiId, wikiName));

    const space = await wiki.create({ name: '智慧医疗项目' });
    const globalLogo = await assets.ingestBytes({
      name: 'global-logo.png',
      bytes: makeMinimalPng(120, 40, { alpha: true, seed: 51 }),
      kind: 'logo',
      logoVariant: 'light-bg',
      scope: 'global',
    });
    await assets.setBrandDefault(globalLogo.asset.id, true);

    const projAsset = await assets.ingestBytes({
      name: '院区架构图.png',
      bytes: makeMinimalPng(640, 360, { alpha: true, seed: 52 }),
      kind: 'product',
      scope: 'project',
      wikiId: space.id,
      tags: ['架构'],
    });
    const projLogo = await assets.ingestBytes({
      name: '客户联名logo.png',
      bytes: makeMinimalPng(160, 48, { alpha: true, seed: 53 }),
      kind: 'logo',
      logoVariant: 'light-bg',
      scope: 'project',
      wikiId: space.id,
    });
    await assets.setBrandDefault(projLogo.asset.id, true);

    const deleted = await wiki.delete(space.id);
    assert.equal(deleted, true);

    const migrated = assets.getSummary(projAsset.asset.id);
    assert.ok(migrated);
    assert.equal(migrated.scope, 'global');
    assert.equal(migrated.wikiId, null);
    assert.ok(migrated.tags.includes('智慧医疗项目'));
    assert.ok(migrated.tags.includes('架构'));

    // Global default logo must NOT be clobbered by downgraded project default logo
    assert.equal(assets.getSummary(globalLogo.asset.id)?.isBrandDefault, true);
    assert.equal(assets.getSummary(projLogo.asset.id)?.isBrandDefault, undefined);
  });
});

// ── 8. data-manager.ts cache (thumbs) vs data (assetLibrary) layering ────────

test('data-manager separates assets/thumbs into appCache and assetLibrary into data without double-counting', async () => {
  await withFreshEnv(async ({ root, assets: assetsDir }) => {
    const svc = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svc.init();

    const imported = await svc.ingestBytes({
      name: 'banner.png',
      bytes: makeMinimalPng(800, 400, { alpha: true, seed: 61 }),
      kind: 'product',
      scope: 'global',
    });

    // Ensure a derived thumbnail file exists inside assets/thumbs/
    const thumbPath = assetThumbAbsPath(imported.asset.sha256, 'png');
    await mkdir(path.dirname(thumbPath), { recursive: true });
    await writeFile(thumbPath, Buffer.alloc(1234, 7));

    let assetsBusy = true;
    let reloaded = 0;
    const trashed: string[] = [];

    const opts: DataManagerOptions = {
      roots: {
        userData: root,
        ttsCache: path.join(root, 'tts-cache'),
        exportDir: path.join(root, 'export'),
        decks: path.join(root, 'decks'),
        studio: path.join(root, 'studio'),
        meetings: path.join(root, 'meetings'),
        wikis: path.join(root, 'wikis'),
        customStyles: path.join(root, 'ppt-styles'),
        assets: assetsDir,
        assetThumbs: path.join(assetsDir, 'thumbs'),
      },
      guards: { assetsBusy: () => assetsBusy },
      hooks: {
        onAssetsChanged: async () => {
          reloaded += 1;
          await svc.reloadFromDisk();
        },
      },
      trashItem: async (p) => {
        trashed.push(p);
        await rm(p, { recursive: true, force: true });
      },
      getHttpCacheSize: async () => 0,
      clearHttpCache: async () => {},
    };

    const ov1 = await getStorageOverview(opts);
    const byId = new Map(ov1.categories.map((c) => [c.id, c]));
    const appCache = byId.get('appCache')!;
    const assetLib = byId.get('assetLibrary')!;

    assert.equal(appCache.group, 'cache');
    assert.equal(appCache.bytes, 1234);
    assert.equal(assetLib.group, 'data');
    assert.equal(assetLib.usesTrash, true);
    assert.equal(assetLib.itemCount, 1);
    assert.ok(assetLib.bytes > 0);
    assert.ok(assetLib.blockedReason);
    // Total bytes equals appCache + assetLibrary (no double-counting of thumbs!)
    assert.equal(ov1.totalBytes, appCache.bytes + assetLib.bytes);

    // Busy guard blocks clearing assetLibrary
    await assert.rejects(() => clearStorageCategory('assetLibrary', opts), /资源库正在导入/);

    // Idle: allCaches clears thumbs ONLY and leaves assetLibrary blobs & manifest intact!
    assetsBusy = false;
    const cacheRes = await clearStorageCategory('allCaches', opts);
    assert.equal(cacheRes.freedBytes, 1234);
    assert.equal(existsSync(thumbPath), false);
    assert.equal(existsSync(assetManifestPath()), true);
    assert.equal(existsSync(assetBlobAbsPath(imported.asset.sha256, 'png')), true);

    // Protocol thumb route gracefully serves blob/regenerates even after thumbs/ was cleared
    const thumbResp = await handleStudioRequest({
      url: imported.asset.thumbUrl,
      headers: new Headers(),
    });
    assert.equal(thumbResp.status, 200);

    // Explicit clearStorageCategory('assetLibrary') moves main asset library to Trash & triggers hook
    const libRes = await clearStorageCategory('assetLibrary', opts);
    assert.ok(libRes.freedBytes > 0);
    assert.ok(trashed.length >= 2); // manifest.json + blobs
    assert.equal(reloaded, 1);
    assert.equal(svc.getAssetsState().assets.length, 0);
  });
});

test('reconcileDeckChrome switches between logoAsset and logoAssetDark on light vs dark slides', () => {
  const lightSlide =
    '<section data-layout="cover" style="background:#FFFFFF;color:#111111;"><div data-studio-role="brand-logo" style="width:44px;height:44px;"></div></section>';
  const darkSlide =
    '<section data-layout="chapter" style="background:#0B192C;color:#FFFFFF;"><div data-studio-role="brand-logo" style="width:44px;height:44px;"></div></section>';

  const out = reconcileDeckChrome([lightSlide, darkSlide], 'cobalt-white', {
    logoAsset: 'assets/logo-light.png',
    logoAssetDark: 'assets/logo-dark.png',
  });
  assert.match(out[0], /src="assets\/logo-light\.png"/);
  assert.match(out[1], /src="assets\/logo-dark\.png"/);
});

// ── 9. Reviewer regression fixes (manifest cache, stale logoAssetDark, <line>, wiki init null, empty assetLibrary) ──

test('manifest lookup cache coalesces concurrent studio://assets requests with O(1) lookup and zero redundant disk parses', async () => {
  await withFreshEnv(async () => {
    const svc = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svc.init();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await svc.ingestBytes({
        name: `icon-${i}.svg`,
        svgText: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="${i + 2}" fill="#1A56C2"/></svg>`,
      });
      ids.push(r.asset.id);
    }

    // Cold cache: 30 concurrent protocol file lookups must coalesce into a single manifest disk parse
    invalidateAssetManifestCache();
    const beforeCold = getAssetManifestDiskParseCount();
    const coldResults = await Promise.all(
      Array.from({ length: 30 }, (_, idx) => resolveAssetProtocolFile(ids[idx % ids.length], 'thumb')),
    );
    assert.equal(coldResults.every(Boolean), true);
    assert.equal(getAssetManifestDiskParseCount() - beforeCold, 1, 'cold concurrent burst should parse manifest once');

    // Warm cache: 30 more concurrent lookups must trigger ZERO disk parses
    const beforeWarm = getAssetManifestDiskParseCount();
    const warmResults = await Promise.all(
      Array.from({ length: 30 }, (_, idx) => resolveAssetProtocolFile(ids[idx % ids.length], 'file')),
    );
    assert.equal(warmResults.every(Boolean), true);
    assert.equal(getAssetManifestDiskParseCount() - beforeWarm, 0, 'warm cache should avoid re-reading manifest.json');
  });
});

test('SVG <line> elements without fill attribute do not inject implicit #000000 and preserve monochrome tintability', () => {
  const lineIconSvg =
    '<svg viewBox="0 0 24 24"><line x1="3" y1="6" x2="21" y2="6" stroke="#1A56C2" stroke-width="2"/><line x1="3" y1="18" x2="21" y2="18" stroke="#1A56C2" stroke-width="2"/></svg>';
  const analyzed = analyzeAndNormalizeSvg(lineIconSvg);
  assert.equal(analyzed.svgMeta.isSimpleVector, true);
  assert.equal(analyzed.svgMeta.isMonochrome, true);
  assert.deepEqual(analyzed.svgMeta.detectedColors, ['#1a56c2']);

  const inline = buildNormalizedInlineSvg(analyzed.normalizedSvg, { colorMode: 'monochrome' });
  assert.equal(inline.svgTintable, true);
  assert.match(inline.svg, /stroke="currentColor"/);
  assert.doesNotMatch(inline.svg, /#1A56C2|#000000/i);
});

test('applyAssetAsLogo and uploadBrandLogo clear stale logoAssetDark when switching brands, and syncToPrep snapshots logoAssetDark', async () => {
  await withFreshEnv(async ({ root }) => {
    const prevDecks = process.env.DECK_TEST_ROOT;
    process.env.DECK_TEST_ROOT = path.join(root, 'decks');
    try {
      const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
      await assets.init();

      const brandALight = await assets.ingestBytes({
        name: 'brand-a-light.png',
        bytes: makeMinimalPng(180, 60, { alpha: true, seed: 71 }),
        kind: 'logo',
        logoVariant: 'light-bg',
        scope: 'global',
      });
      const brandADark = await assets.ingestBytes({
        name: 'brand-a-dark.png',
        bytes: makeMinimalPng(180, 60, { alpha: true, seed: 72 }),
        kind: 'logo',
        logoVariant: 'dark-bg',
        scope: 'global',
      });
      await assets.setBrandDefault(brandALight.asset.id, true);
      await assets.setBrandDefault(brandADark.asset.id, true);

      const brandBStandalone = await assets.ingestBytes({
        name: 'brand-b-only.png',
        bytes: makeMinimalPng(180, 60, { alpha: true, seed: 73 }),
        kind: 'logo',
        logoVariant: 'default',
        scope: 'project',
        wikiId: 'wiki-brandb1',
      });
      const brandCMonoSvg = await assets.ingestBytes({
        name: 'brand-c-mono.svg',
        svgText: '<svg viewBox="0 0 120 40"><path fill="#1E293B" d="M0 0h120v40H0z"/></svg>',
        kind: 'logo',
        logoVariant: 'light-bg',
        scope: 'project',
        wikiId: 'wiki-brandc1',
      });

      const studio = new StudioService({
        assets,
        pdfExporter: async (_studioId, outPdfPath) => {
          await mkdir(path.dirname(outPdfPath), { recursive: true });
          await writeFile(outPdfPath, '%PDF-1.4\n%%EOF\n', 'utf8');
        },
      });
      const proj = await studio.createProject('双态 Logo 切换测试', 'cobalt-white');
      proj.slides = [
        {
          id: 's1',
          layoutId: 'cover',
          chapter: '封面',
          title: '浅底封面',
          conclusion: '',
          status: 'done',
          budgetSec: 60,
          sectionHtml:
            '<section data-layout="cover" style="background:#FFFFFF;"><div data-studio-role="brand-logo" style="width:40px;height:40px;"></div></section>',
        },
      ];
      await saveStudioProject(proj);

      // 1. Apply Brand A light (auto-pairs Brand A dark)
      await studio.applyAssetAsLogo(brandALight.asset.id, proj.id);
      assert.ok(proj.outline?.logoAssetDark?.includes(brandADark.asset.id.slice(4)));

      // Verify syncToPrep snapshots logoAssetDark into synced-stage even when all current slides are light
      const syncedDeckId = await studio.syncToPrep(true, proj.id);
      assert.ok(syncedDeckId);
      const syncedDarkLogo = path.join(root, 'decks', syncedDeckId, 'synced-stage', proj.outline!.logoAssetDark!);
      assert.equal(existsSync(syncedDarkLogo), true, 'syncToPrep must snapshot outline.logoAssetDark');

      // 2. Switch to Brand B standalone PNG (no paired dark logo) -> MUST clear Brand A's stale logoAssetDark!
      await studio.applyAssetAsLogo(brandBStandalone.asset.id, proj.id);
      assert.ok(proj.outline?.logoAsset?.includes(brandBStandalone.asset.id.slice(4)));
      assert.equal(proj.outline?.logoAssetDark, undefined, 'switching to standalone logo must clear old logoAssetDark');

      // 3. Switch to Brand C monochrome SVG -> generates fresh Brand C -dark.svg
      await studio.applyAssetAsLogo(brandCMonoSvg.asset.id, proj.id);
      const darkLogoAfterC = studio.project?.outline?.logoAssetDark;
      assert.equal(typeof darkLogoAfterC, 'string');
      assert.ok(darkLogoAfterC!.endsWith('-dark.svg'));
      assert.ok(darkLogoAfterC!.includes(brandCMonoSvg.asset.id.slice(4)));

      // 4. Local uploadBrandLogo MUST also clear old logoAssetDark
      const localLogoPath = path.join(root, 'local-brand.png');
      await writeFile(localLogoPath, makeMinimalPng(120, 40, { alpha: true, seed: 74 }));
      await studio.uploadBrandLogo(localLogoPath);
      assert.equal(studio.project?.outline?.logoAssetDark, undefined, 'uploadBrandLogo must clear old logoAssetDark');
    } finally {
      if (prevDecks === undefined) delete process.env.DECK_TEST_ROOT;
      else process.env.DECK_TEST_ROOT = prevDecks;
    }
  });
});

test('AssetLibraryService.init skips orphan wiki migration when listValidWikiIds returns null, and data-manager reports 0 for empty manifest', async () => {
  await withFreshEnv(async ({ root, assets: assetsDir }) => {
    const svc1 = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svc1.init();
    const projItem = await svc1.ingestBytes({
      name: 'keep-project-scope.png',
      bytes: makeMinimalPng(100, 100, { alpha: true, seed: 81 }),
      scope: 'project',
      wikiId: 'wiki-keep01',
    });

    // Simulate wiki.init() transient failure -> listValidWikiIds returns null -> project scope MUST be preserved!
    const svc2 = new AssetLibraryService({
      idleSweepDelayMs: 0,
      listValidWikiIds: async () => null,
    });
    await svc2.init();
    assert.equal(svc2.getSummary(projItem.asset.id)?.scope, 'project');
    assert.equal(svc2.getSummary(projItem.asset.id)?.wikiId, 'wiki-keep01');

    // Empty assetLibrary cleanup reports removedCount === 0 (never claims 1 item for empty manifest.json)
    await svc2.delete([projItem.asset.id]);
    assert.equal(svc2.getAssetsState().assets.length, 0);
    assert.equal(existsSync(assetManifestPath()), true);

    const clearRes = await clearStorageCategory('assetLibrary', {
      roots: {
        userData: root,
        ttsCache: path.join(root, 'tts-cache'),
        exportDir: path.join(root, 'export'),
        decks: path.join(root, 'decks'),
        studio: path.join(root, 'studio'),
        meetings: path.join(root, 'meetings'),
        wikis: path.join(root, 'wikis'),
        customStyles: path.join(root, 'ppt-styles'),
        assets: assetsDir,
        assetThumbs: path.join(assetsDir, 'thumbs'),
      },
      trashItem: async (p) => rm(p, { recursive: true, force: true }),
      getHttpCacheSize: async () => 0,
      clearHttpCache: async () => {},
    });
    assert.equal(clearRes.removedCount, 0);
    assert.doesNotMatch(clearRes.detail, /1 项/);
  });
});

test('write_outline preserves outline.logoAssetDark injected from Hub useBrandDefaults', async () => {
  await withFreshEnv(async () => {
    const project: StudioProject = {
      id: 'st_outline_dark_logo',
      title: '初始方案',
      phase: 'intake',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deckVersion: 0,
      brief: { background: '', notes: '', files: [] },
      outline: {
        projectName: '初始方案',
        brandName: 'Auro',
        audience: '',
        positioning: '',
        coreBase: '',
        boundaries: [],
        styleId: 'cobalt-white',
        logoAsset: 'assets/lib-aaaa1111bbbb-11223344.png',
        logoAssetDark: 'assets/lib-cccc2222dddd-55667788.png',
        talkSec: 600,
        qaSec: 300,
        slides: [],
      },
      slides: [],
      messages: [],
      revisions: {},
    };

    const mockHost: StudioAgentHost = {
      project,
      saveProject: async () => {
        await saveStudioProject(project);
      },
      writeDeckAndSyncCanvas: async () => {},
      pushRevision: () => {},
      focusSlide: () => {},
      setProgress: () => {},
      emitStateChanged: async () => {},
      inspectDeck: async () => ({
        ok: true,
        report: { checkedAt: new Date().toISOString(), total: 0, ok: true, problems: [], residue: [], warnings: [] },
        slotSizes: {},
        perSlideIssues: {},
      }),
      captureSlideScreenshot: async () => ({
        mimeType: 'image/jpeg',
        base64Jpeg: '',
        width: 1920,
        height: 1080,
        slideLabel: '01',
      }),
      generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
      generateSingleSlideFromSpec: async () => ({ sectionHtml: '<section></section>' }),
    };

    let turn = 0;
    await runStudioAgent({
      engine: 'builtin',
      host: mockHost,
      mode: 'chat',
      userPrompt: '规划一份 2 页方案大纲',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'call-wo-dark',
                name: 'write_outline',
                args: {
                  projectName: '品牌双态 Logo 方案',
                  brandName: 'Auro',
                  styleId: 'cobalt-white',
                  slides: [
                    { chapter: '封面', title: '开篇总览', layoutId: 'cover', pointsMarkdown: '- 核心主题' },
                    { chapter: '架构', title: '核心能力', layoutId: 'auto', conclusion: '全链路可控。', pointsMarkdown: '- 能力一' },
                  ],
                },
              },
            ],
          };
        }
        return { text: '大纲已写入', thinking: '', toolCalls: [] };
      },
    });

    assert.equal(project.outline?.logoAsset, 'assets/lib-aaaa1111bbbb-11223344.png');
    assert.equal(
      project.outline?.logoAssetDark,
      'assets/lib-cccc2222dddd-55667788.png',
      'write_outline must preserve outline.logoAssetDark',
    );
  });
});

test('buildStandaloneDeckHtml inlines both logoAsset and logoAssetDark cleanly without dangling relative paths', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const lightBytes = makeMinimalPng(160, 48, { alpha: true, seed: 91 });
    const darkBytes = makeMinimalPng(160, 48, { alpha: true, seed: 92 });
    const lightLogo = await assets.ingestBytes({
      name: 'export-light.png',
      bytes: lightBytes,
      kind: 'logo',
      logoVariant: 'light-bg',
      scope: 'global',
    });
    const darkLogo = await assets.ingestBytes({
      name: 'export-dark.png',
      bytes: darkBytes,
      kind: 'logo',
      logoVariant: 'dark-bg',
      scope: 'global',
    });
    await assets.setBrandDefault(lightLogo.asset.id, true);
    await assets.setBrandDefault(darkLogo.asset.id, true);

    const studio = new StudioService({ assets });
    const proj = await studio.createProject('独立HTML双态Logo导出', 'cobalt-white');
    proj.slides = [
      {
        id: 'exp-light',
        layoutId: 'cover',
        chapter: '封面',
        title: '浅底页',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml:
          '<section data-layout="cover" style="background:#FFFFFF;color:#111111;"><div data-studio-role="brand-logo" style="width:40px;height:40px;"></div></section>',
      },
      {
        id: 'exp-dark',
        layoutId: 'chapter',
        chapter: '章节',
        title: '深底页',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml:
          '<section data-layout="chapter" style="background:#0F172A;color:#FFFFFF;"><div data-studio-role="brand-logo" style="width:40px;height:40px;"></div></section>',
      },
    ];
    await saveStudioProject(proj);
    await studio.applyAssetAsLogo(lightLogo.asset.id, proj.id);

    const lightRel = proj.outline!.logoAsset!;
    const darkRel = proj.outline!.logoAssetDark!;
    const built = await buildStandaloneDeckHtml(proj);

    const lightB64 = `data:image/png;base64,${lightBytes.toString('base64')}`;
    const darkB64 = `data:image/png;base64,${darkBytes.toString('base64')}`;
    assert.ok(built.html.includes(lightB64), 'standalone HTML must inline logoAsset as data URI');
    assert.ok(built.html.includes(darkB64), 'standalone HTML must inline logoAssetDark as data URI');
    assert.equal(built.html.includes(lightRel), false, 'standalone HTML must not leave relative logoAsset path');
    assert.equal(built.html.includes(darkRel), false, 'standalone HTML must not leave relative logoAssetDark path');
    assert.ok(built.inlinedAssets >= 2);
  });
});

// ── AssetSelect pure navigation, z-index stacking & M1 zero-native-select contract ──

test('AssetSelect helpers skip disabled options, wrap cleanly, and compute safe stacked z-index >= 1200', async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const source = await readFile(path.join(repoRoot, 'src/prep/assets/AssetSelect.tsx'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(
    exportsObj,
    rendererRequire((id: string) => {
      if (id === 'react') return { Fragment: 'fragment' };
      if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'fragment' };
      if (id === 'react-dom') return { createPortal: (node: unknown) => node };
      if (id === '@floating-ui/react-dom') return {};
      if (id === '@remixicon/react') return {};
      if (id === '../studio/studioTheme') return { useStudioTheme: () => ({ appearance: 'light', themeId: 'default', contrastStyle: {} }) };
      if (id === './assets.css') return {};
      return require(id);
    }),
    modObj,
  );

  const helpers = modObj.exports as {
    findNextEnabledOptionIndex: (
      opts: Array<{ value: string; label: string; disabled?: boolean }>,
      cur: number,
      dir: 1 | -1,
    ) => number;
    findEdgeEnabledOptionIndex: (
      opts: Array<{ value: string; label: string; disabled?: boolean }>,
      edge: 'first' | 'last',
    ) => number;
    resolveInitialActiveOptionIndex: (
      opts: Array<{ value: string; label: string; disabled?: boolean }>,
      val: string,
    ) => number;
    resolveSelectMenuZIndex: (el: Element | null, explicit?: number) => number;
  };

  const opts = [
    { value: 'a', label: 'A', disabled: true },
    { value: 'b', label: 'B' },
    { value: 'c', label: 'C', disabled: true },
    { value: 'd', label: 'D' },
  ];

  assert.equal(helpers.findEdgeEnabledOptionIndex(opts, 'first'), 1);
  assert.equal(helpers.findEdgeEnabledOptionIndex(opts, 'last'), 3);
  assert.equal(helpers.findNextEnabledOptionIndex(opts, 1, 1), 3, 'ArrowDown skips disabled option C');
  assert.equal(helpers.findNextEnabledOptionIndex(opts, 3, 1), 1, 'ArrowDown wraps past disabled option A');
  assert.equal(helpers.findNextEnabledOptionIndex(opts, 1, -1), 3, 'ArrowUp wraps past disabled option A to D');
  assert.equal(helpers.findNextEnabledOptionIndex(opts, 3, -1), 1, 'ArrowUp skips disabled option C');
  assert.equal(helpers.resolveInitialActiveOptionIndex(opts, 'd'), 3);
  assert.equal(helpers.resolveInitialActiveOptionIndex(opts, 'a'), 1, 'falls back to first enabled when selected is disabled');
  assert.equal(helpers.resolveInitialActiveOptionIndex([], 'x'), -1);

  // z-index floor & ancestor layer elevation
  assert.equal(helpers.resolveSelectMenuZIndex(null), 1200);
  assert.equal(helpers.resolveSelectMenuZIndex(null, 500), 1200, 'explicit zIndex obeys 1200 floor');
  assert.equal(helpers.resolveSelectMenuZIndex(null, 1450), 1450);

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  try {
    const fakeBody = { parentElement: null };
    const fakePopover = {
      parentElement: fakeBody,
      matches: (sel: string) => sel.includes('.ant-popover'),
      __z: '1030',
    };
    const fakeHighModal = {
      parentElement: fakeBody,
      matches: (sel: string) => sel.includes('.ast-modal-backdrop'),
      __z: '1250',
    };
    const fakeTriggerInPopover = { parentElement: fakePopover, matches: () => false, __z: 'auto' };
    const fakeTriggerInHighModal = { parentElement: fakeHighModal, matches: () => false, __z: 'auto' };

    (globalThis as { document?: unknown }).document = { body: fakeBody, documentElement: null };
    (globalThis as { window?: unknown }).window = {
      getComputedStyle: (el: { __z?: string }) => ({ zIndex: el.__z ?? 'auto' }),
    };

    assert.equal(
      helpers.resolveSelectMenuZIndex(fakeTriggerInPopover as unknown as Element),
      1200,
      '1030 + 20 stays >= 1200 floor above AntD Popover',
    );
    assert.equal(
      helpers.resolveSelectMenuZIndex(fakeTriggerInHighModal as unknown as Element),
      1270,
      'ancestor z=1250 elevates select menu to 1270',
    );
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDocument;
  }
});

test('AssetBrowser resolveAssetEmptyStateScenario distinguishes all 5 scenarios and hides controls on first-run/project empty', async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const browserSrc = await readFile(path.join(repoRoot, 'src/prep/assets/AssetBrowser.tsx'), 'utf8');
  const compiled = ts.transpileModule(browserSrc, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

  const stubMod = { exports: {} as Record<string, unknown> };
  const stubRequire = (id: string) => {
    if (id === 'react') {
      return {
        memo: <T>(c: T) => c,
        useCallback: <T>(fn: T) => fn,
        useEffect: () => {},
        useMemo: <T>(fn: () => T) => fn(),
        useState: <T>(init: T | (() => T)) => [typeof init === 'function' ? (init as () => T)() : init, () => {}],
      };
    }
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'fragment' };
    if (id === '@remixicon/react') return new Proxy({}, { get: () => () => null });
    if (id === 'antd') return { App: { useApp: () => ({ message: {}, modal: {} }) }, Tooltip: () => null };
    if (id === '../statePersist') {
      return {
        isNonEmptyString: (v: unknown) => typeof v === 'string' && v.length > 0,
        oneOf: () => () => true,
        PERSIST_KEYS: {},
        SESSION_KEYS: {},
        usePersistedState: <T>(_k: string, init: T) => [init, () => {}],
        useSessionState: <T>(_k: string, init: T) => [init, () => {}],
      };
    }
    return {};
  };
  new Function('exports', 'require', 'module', compiled)(stubMod.exports, rendererRequire(stubRequire), stubMod);

  const resolve = stubMod.exports.resolveAssetEmptyStateScenario as (params: {
    loaded: boolean;
    compact: boolean;
    mode: 'manage' | 'pick-single' | 'pick-multi';
    lockScope?: { scope: 'global' | 'project'; wikiId?: string | null };
    totalAssetCount: number;
    scopedAssetCount: number;
    kindTab: 'all' | 'logo' | 'icon' | 'product' | 'media';
    scopeFilter: 'all' | 'global' | 'project' | 'context' | `wiki:${string}`;
    selectedTag: string | null;
    searchQuery: string;
  }) => { scenario: string; hideControls: boolean };

  // Loading state
  assert.deepEqual(
    resolve({
      loaded: false,
      compact: false,
      mode: 'manage',
      totalAssetCount: 0,
      scopedAssetCount: 0,
      kindTab: 'all',
      scopeFilter: 'all',
      selectedTag: null,
      searchQuery: '',
    }),
    { scenario: 'loading', hideControls: false },
  );

  // Scenario 1: First-run library empty (even with persisted kindTab='media') hides toolbar & renders onboarding hero
  assert.deepEqual(
    resolve({
      loaded: true,
      compact: false,
      mode: 'manage',
      totalAssetCount: 0,
      scopedAssetCount: 0,
      kindTab: 'media',
      scopeFilter: 'all',
      selectedTag: null,
      searchQuery: '',
    }),
    { scenario: 'first-run', hideControls: true },
  );

  // Scenario 2: Library has assets, switched to empty category tab (no search/tag)
  assert.deepEqual(
    resolve({
      loaded: true,
      compact: false,
      mode: 'manage',
      totalAssetCount: 4,
      scopedAssetCount: 4,
      kindTab: 'media',
      scopeFilter: 'all',
      selectedTag: null,
      searchQuery: '',
    }),
    { scenario: 'category-empty', hideControls: false },
  );

  // Scenario 3a: Search query yields zero matches
  assert.deepEqual(
    resolve({
      loaded: true,
      compact: false,
      mode: 'manage',
      totalAssetCount: 4,
      scopedAssetCount: 4,
      kindTab: 'media',
      scopeFilter: 'all',
      selectedTag: null,
      searchQuery: '不存在',
    }),
    { scenario: 'filter-empty', hideControls: false },
  );

  // Scenario 3b: Scope filter selects an empty project when library has assets elsewhere
  assert.deepEqual(
    resolve({
      loaded: true,
      compact: false,
      mode: 'manage',
      totalAssetCount: 4,
      scopedAssetCount: 0,
      kindTab: 'all',
      scopeFilter: 'wiki:empty-proj',
      selectedTag: null,
      searchQuery: '',
    }),
    { scenario: 'filter-empty', hideControls: false },
  );

  // Scenario 4: Locked project scope empty hides dead toolbar and shows project empty panel
  assert.deepEqual(
    resolve({
      loaded: true,
      compact: false,
      mode: 'manage',
      lockScope: { scope: 'project', wikiId: 'proj-1' },
      totalAssetCount: 4,
      scopedAssetCount: 0,
      kindTab: 'all',
      scopeFilter: 'all',
      selectedTag: null,
      searchQuery: '',
    }),
    { scenario: 'project-empty', hideControls: true },
  );

  // Scenario 5a & 5b: Compact drawer / picker empty vs filtered
  assert.deepEqual(
    resolve({
      loaded: true,
      compact: true,
      mode: 'pick-single',
      totalAssetCount: 0,
      scopedAssetCount: 0,
      kindTab: 'all',
      scopeFilter: 'all',
      selectedTag: null,
      searchQuery: '',
    }),
    { scenario: 'compact-empty', hideControls: false },
  );
  assert.deepEqual(
    resolve({
      loaded: true,
      compact: true,
      mode: 'pick-single',
      totalAssetCount: 3,
      scopedAssetCount: 3,
      kindTab: 'all',
      scopeFilter: 'all',
      selectedTag: null,
      searchQuery: 'missing',
    }),
    { scenario: 'compact-filtered', hideControls: false },
  );
});

test('Hub-to-Chat E2E: selected library assets (SVG/PNG, asset-only & mixed) land on first Chat message and serve cleanly via studio://', async () => {
  await withFreshEnv(async ({ root }) => {
    const wiki = new WikiService();
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const space = await wiki.create({ name: '解决方案' });
    const svgLogo = await assets.ingestBytes({
      name: '品牌标识.svg',
      bytes: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="12" fill="#1B1AB4"/></svg>',
        'utf8',
      ),
      kind: 'logo',
      logoVariant: 'light-bg',
      scope: 'project',
      wikiId: space.id,
    });
    const pngShot = await assets.ingestBytes({
      name: '产品架构图.png',
      bytes: makeMinimalPng(800, 450, { alpha: true, seed: 88 }),
      kind: 'product',
      scope: 'global',
    });

    const localDocPath = path.join(root, '汇报大纲.md');
    const localImgPath = path.join(root, '现场实拍.png');
    await writeFile(localDocPath, '# 季度方案\n\n重点展示系统架构与落地成效。', 'utf8');
    await writeFile(localImgPath, makeMinimalPng(640, 360, { alpha: false, seed: 89 }));

    const noopRunner = (async () => ({
      id: `m-ast-${Date.now().toString(36)}`,
      role: 'assistant' as const,
      text: '已收到您的素材，正在为您梳理方案。',
      createdAt: new Date().toISOString(),
      streaming: false,
    })) as unknown as NonNullable<ConstructorParameters<typeof StudioService>[0]>['agentRunner'];

    const studio = new StudioService({ assets, agentRunner: noopRunner });

    // Case 1: Hub submission with library assets ONLY (empty prompt) -> first Chat user message retains both SVG & PNG chips
    const onlyAssetsRes = await studio.startFromHub({
      prompt: '   ',
      styleId: 'cobalt-white',
      wikiId: space.id,
      attachments: [
        {
          id: `asset:${svgLogo.asset.id}`,
          kind: 'image',
          name: svgLogo.asset.name,
          sizeBytes: svgLogo.asset.sizeBytes,
          dataUrl: svgLogo.asset.thumbUrl,
          assetId: svgLogo.asset.id,
          assetKind: svgLogo.asset.kind,
          assetScope: svgLogo.asset.scope,
        },
        {
          id: `asset:${pngShot.asset.id}`,
          kind: 'image',
          name: pngShot.asset.name,
          sizeBytes: pngShot.asset.sizeBytes,
          dataUrl: pngShot.asset.thumbUrl,
          assetId: pngShot.asset.id,
          assetKind: pngShot.asset.kind,
          assetScope: pngShot.asset.scope,
        },
      ],
      assetRefs: [
        {
          assetId: svgLogo.asset.id,
          name: svgLogo.asset.name,
          kind: svgLogo.asset.kind,
          scope: svgLogo.asset.scope,
          wikiId: space.id,
        },
        {
          assetId: pngShot.asset.id,
          name: pngShot.asset.name,
          kind: pngShot.asset.kind,
          scope: pngShot.asset.scope,
          wikiId: null,
        },
      ],
    });
    assert.ok(onlyAssetsRes?.projectId);
    await studio.waitForIdle();

    const firstUserMsg = studio.project?.messages[0];
    assert.equal(firstUserMsg?.role, 'user');
    assert.equal(firstUserMsg?.attachments?.length, 2, 'first Chat message must retain both selected library assets');
    const [attSvg, attPng] = firstUserMsg!.attachments!;
    assert.equal(attSvg.assetId, svgLogo.asset.id);
    assert.equal(attSvg.assetKind, 'logo');
    assert.equal(attSvg.assetScope, 'project');
    assert.match(attSvg.assetRelPath ?? '', /^assets\/lib-.*\.svg$/);
    assert.equal(attPng.assetId, pngShot.asset.id);
    assert.equal(attPng.assetKind, 'product');
    assert.match(attPng.assetRelPath ?? '', /^assets\/lib-.*\.png$/);

    // Both project-deck URLs and library thumb URLs must resolve & serve cleanly over studio:// (including SVG)
    for (const att of [attSvg, attPng]) {
      assert.equal(
        existsSync(path.join(studioDeckDir(onlyAssetsRes.projectId), att.assetRelPath!)),
        true,
        `materialized file must exist: ${att.assetRelPath}`,
      );
      const projResp = await handleStudioRequest({
        url: `studio://project/${encodeURIComponent(onlyAssetsRes.projectId)}/deck/${att.assetRelPath}`,
        headers: new Headers(),
      });
      assert.equal(projResp.status, 200, `project deck URL must serve 200 for ${att.assetRelPath}`);
      if (att.assetRelPath!.endsWith('.svg')) {
        assert.equal(projResp.headers.get('content-type'), 'image/svg+xml');
        assert.equal(projResp.headers.get('content-security-policy'), 'sandbox');
      }
      const libResp = await handleStudioRequest({
        url: `studio://assets/${att.assetId}/thumb`,
        headers: new Headers(),
      });
      assert.equal(libResp.status, 200, `library thumb URL must serve 200 for ${att.assetId}`);
    }

    // Usage count must increment exactly once per selected asset
    assert.equal(assets.getSummary(svgLogo.asset.id)?.usageCount, 1);
    assert.equal(assets.getSummary(pngShot.asset.id)?.usageCount, 1);

    // Case 2: Mixed Hub submission (local doc + library SVG + local image) preserves all 3 in Chat message without duplicates
    const mixedRes = await studio.startFromHub({
      prompt: '结合文档和素材做汇报',
      styleId: 'cobalt-white',
      wikiId: space.id,
      attachments: [
        { id: 'doc-1', kind: 'doc', name: '汇报大纲.md', filePath: localDocPath },
        {
          id: `asset:${svgLogo.asset.id}`,
          kind: 'image',
          name: svgLogo.asset.name,
          sizeBytes: svgLogo.asset.sizeBytes,
          dataUrl: svgLogo.asset.thumbUrl,
          assetId: svgLogo.asset.id,
          assetKind: svgLogo.asset.kind,
          assetScope: svgLogo.asset.scope,
        },
        { id: 'img-1', kind: 'image', name: '现场实拍.png', filePath: localImgPath },
      ],
      assetRefs: [
        {
          assetId: svgLogo.asset.id,
          name: svgLogo.asset.name,
          kind: svgLogo.asset.kind,
          scope: svgLogo.asset.scope,
          wikiId: space.id,
        },
      ],
    });
    assert.ok(mixedRes?.projectId);
    await studio.waitForIdle();

    const mixedMsg = studio.project?.messages[0];
    assert.equal(mixedMsg?.role, 'user');
    assert.equal(mixedMsg?.attachments?.length, 3, 'mixed Hub submission must preserve doc + library SVG + local image');
    assert.equal(mixedMsg?.attachments?.[0].kind, 'doc');
    assert.equal(mixedMsg?.attachments?.[1].assetId, svgLogo.asset.id);
    assert.equal(mixedMsg?.attachments?.[2].kind, 'image');
    assert.equal(mixedMsg?.attachments?.[2].assetId, undefined);

    assets.shutdown();
  });
});

test('ChatMessageRow resolveMessageAttachmentThumbUrls encodes paths and falls back on traversal', async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const [chatRowSrc, assetUrlSrc] = await Promise.all([
    readFile(path.join(repoRoot, 'src/prep/studio/ChatMessageRow.tsx'), 'utf8'),
    readFile(path.join(repoRoot, 'src/prep/assets/assetUrl.ts'), 'utf8'),
  ]);
  const assetUrlMod = { exports: {} as { resolveSafeAssetUrl: (u?: string | null) => string } };
  new Function('exports', 'require', ts.transpileModule(assetUrlSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(assetUrlMod.exports, rendererRequire(() => ({})));

  const chatRowMod = {
    exports: {} as {
      resolveMessageAttachmentThumbUrls: (
        att: { kind: 'doc' | 'image' | 'video'; assetRelPath?: string; assetId?: string },
        projectId?: string,
      ) => { primarySrc: string | null; fallbackSrc: string | null };
    },
  };
  new Function('exports', 'require', ts.transpileModule(chatRowSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText)(chatRowMod.exports, rendererRequire((id: string) => {
    if (id === 'react') return { memo: <T>(c: T) => c, useCallback: <T>(f: T) => f, useEffect: () => {}, useMemo: <T>(f: () => T) => f(), useState: <T>(v: T) => [v, () => {}] };
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'fragment' };
    if (id === '../assets' || id === '../assets/assetUrl') return { ASSET_KIND_META: {}, resolveSafeAssetUrl: assetUrlMod.exports.resolveSafeAssetUrl };
    return {};
  }));

  const resolveThumb = chatRowMod.exports.resolveMessageAttachmentThumbUrls;
  assert.deepEqual(
    resolveThumb({ kind: 'image', assetRelPath: 'assets/lib-a1b2c3d4e5f6-11223344.svg', assetId: 'ast_a1b2c3d4e5f6' }, 'proj_1'),
    {
      primarySrc: 'studio://project/proj_1/deck/assets/lib-a1b2c3d4e5f6-11223344.svg',
      fallbackSrc: 'studio://assets/ast_a1b2c3d4e5f6/thumb',
    },
  );
  assert.deepEqual(
    resolveThumb({ kind: 'image', assetRelPath: 'assets/屏幕 截图#1.png' }, 'proj_1'),
    {
      primarySrc: 'studio://project/proj_1/deck/assets/%E5%B1%8F%E5%B9%95%20%E6%88%AA%E5%9B%BE%231.png',
      fallbackSrc: null,
    },
  );
  assert.deepEqual(
    resolveThumb({ kind: 'image', assetRelPath: '../escape.png', assetId: 'ast_a1b2c3d4e5f6' }, 'proj_1'),
    {
      primarySrc: 'studio://assets/ast_a1b2c3d4e5f6/thumb',
      fallbackSrc: null,
    },
  );
  assert.deepEqual(
    resolveThumb({ kind: 'doc', assetRelPath: undefined }, 'proj_1'),
    { primarySrc: null, fallbackSrc: null },
  );
});

// ── 10. Core Studio/Asset slot video & mixed attachment ingestion regressions ──

test('commitSlotVideo clears data-asset-id/transparent and outdated sync skips both clean and legacy-dirty video slots', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const prodV1 = await assets.ingestBytes({
      name: '透明产品图.png',
      bytes: makeMinimalPng(800, 600, { alpha: true, seed: 41 }),
      kind: 'product',
    });

    const studio = new StudioService({ assets });
    const proj = await studio.createProject('视频槽位同步防护测试', 'cobalt-white');
    proj.outline = {
      projectName: '视频槽位同步防护测试',
      audience: '产品',
      positioning: '演示',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      brandName: 'Auro',
      talkSec: 180,
      qaSec: 60,
      slides: [
        { id: 's1', layoutId: 'auto', chapter: '一', title: '视频演示页', conclusion: '', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
        { id: 's2', layoutId: 'auto', chapter: '二', title: '旧脏数据视频页', conclusion: '', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      ],
    };
    proj.slides = [
      {
        id: 's1',
        layoutId: 'auto',
        chapter: '一',
        title: '视频演示页',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml: '<section class="slide"><image-slot id="slot-hero" placeholder="核心画面"></image-slot></section>',
      },
      {
        id: 's2',
        layoutId: 'auto',
        chapter: '二',
        title: '旧脏数据视频页',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `<section class="slide"><image-slot id="slot-dirty-media" media="video" src="assets/video-1122334455667788.mp4" data-asset-id="${prodV1.asset.id}" transparent=""></image-slot><image-slot id="slot-dirty-ext" src="assets/demo-clip.webm" data-asset-id="${prodV1.asset.id}"></image-slot></section>`,
      },
    ];
    await saveStudioProject(proj);
    await writeDeckHtmlFromProject(proj);
    studio.project = proj;

    await studio.applyAssetToSlot('slot-hero', prodV1.asset.id, proj.id);
    const slotAfterImage = findElementsByTag(studio.project!.slides[0].sectionHtml, 'image-slot')[0];
    assert.equal(getAstAttr(slotAfterImage, 'data-asset-id'), prodV1.asset.id);
    assert.notEqual(getAstAttr(slotAfterImage, 'transparent'), undefined);

    const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
    const staged = await studio.stageSlotVideoBytes('slot-hero', 'demo.mp4', fakeMp4);
    assert.ok(staged);
    const committed = await studio.commitSlotVideo('slot-hero', proj.id, staged.src, undefined, 12.5);
    assert.equal(committed, true);

    const slotAfterVideo = findElementsByTag(studio.project!.slides[0].sectionHtml, 'image-slot')[0];
    assert.equal(getAstAttr(slotAfterVideo, 'media'), 'video');
    assert.equal(getAstAttr(slotAfterVideo, 'src'), staged.src);
    assert.equal(getAstAttr(slotAfterVideo, 'data-asset-id'), undefined, 'commitSlotVideo must clear data-asset-id');
    assert.equal(getAstAttr(slotAfterVideo, 'transparent'), undefined, 'commitSlotVideo must clear transparent');

    const prodV2 = await assets.replaceAssetFile(prodV1.asset.id, {
      bytes: makeMinimalPng(1024, 768, { alpha: false, seed: 42 }),
      name: '透明产品图-v2.png',
    });
    assert.ok(prodV2);

    const outdated = await studio.checkOutdatedLibraryAssets(proj.id);
    for (const item of outdated) {
      assert.deepEqual(
        item.slideNumbers,
        [],
        'video slots (both clean and dirty legacy HTML) must never be reported in outdated slideNumbers',
      );
    }

    const syncRes = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(syncRes.updatedSlides, [], 'sync must not modify any slide whose only matching slots are videos');

    const s1SlotFinal = findElementsByTag(studio.project!.slides[0].sectionHtml, 'image-slot')[0];
    assert.equal(getAstAttr(s1SlotFinal, 'media'), 'video');
    assert.equal(getAstAttr(s1SlotFinal, 'src'), staged.src);
    assert.equal(getAstAttr(s1SlotFinal, 'data-asset-id'), undefined);

    const s2SlotsFinal = findElementsByTag(studio.project!.slides[1].sectionHtml, 'image-slot');
    assert.equal(s2SlotsFinal.length, 2);
    assert.equal(getAstAttr(s2SlotsFinal[0], 'media'), 'video');
    assert.equal(getAstAttr(s2SlotsFinal[0], 'src'), 'assets/video-1122334455667788.mp4');
    assert.equal(getAstAttr(s2SlotsFinal[1], 'src'), 'assets/demo-clip.webm');

    assets.shutdown();
  });
});

test('mixed attachment ingestion retains prior local images and PPTX extracted images before/after library assets and survives GC', async () => {
  await withFreshEnv(async ({ root }) => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const libA = await assets.ingestBytes({
      name: '资源库产品图A.png',
      bytes: makeMinimalPng(640, 480, { seed: 51 }),
      kind: 'product',
    });
    const libB = await assets.ingestBytes({
      name: '资源库产品图B.png',
      bytes: makeMinimalPng(800, 450, { seed: 52 }),
      kind: 'product',
    });

    const localImg1Path = path.join(root, 'local-before.png');
    const localImg2Path = path.join(root, 'local-after.png');
    await writeFile(localImg1Path, makeMinimalPng(500, 320, { seed: 53 }));
    await writeFile(localImg2Path, makeMinimalPng(520, 340, { seed: 54 }));

    const pptxPath = path.join(root, 'deck-with-img.pptx');
    await makeMinimalPptxWithImage(
      pptxPath,
      makeMinimalPng(900, 500, { seed: 55, minBytes: 4096 }),
    );

    const noopAgentRunner = (async () => ({
      id: 'm-noop',
      role: 'assistant' as const,
      text: 'ok',
      createdAt: new Date().toISOString(),
      streaming: false,
    })) as unknown as NonNullable<ConstructorParameters<typeof StudioService>[0]>['agentRunner'];

    const studio = new StudioService({ assets, agentRunner: noopAgentRunner });

    const projA = await studio.createProject('混合上传-本地在前', 'cobalt-white');
    await studio.sendChat({
      prompt: '结合这两张图规划方案',
      attachments: [
        { id: 'att-loc-1', kind: 'image', name: 'local-before.png', filePath: localImg1Path },
        { id: 'att-lib-a', kind: 'image', name: libA.asset.name, assetId: libA.asset.id },
      ],
    });
    const imgsA = studio.project!.uploadedImages ?? [];
    assert.equal(imgsA.length, 2, 'both prior local image and subsequent library asset must be preserved');
    assert.ok(imgsA.some((u) => u.name === 'local-before.png' && !u.sourceAssetId));
    assert.ok(imgsA.some((u) => u.sourceAssetId === libA.asset.id));
    for (const img of imgsA) {
      assert.ok(existsSync(path.join(studioDeckDir(projA.id), img.assetRelPath)), `file must exist: ${img.assetRelPath}`);
    }
    assert.deepEqual(await gcUnreferencedProjectAssets(studio.project!), [], 'GC must not delete preserved local or library images');
    for (const img of imgsA) {
      assert.ok(existsSync(path.join(studioDeckDir(projA.id), img.assetRelPath)));
    }

    const projB = await studio.createProject('混合上传-PPTX在前', 'cobalt-white');
    await studio.sendChat({
      prompt: '参考旧 PPT 并融合资源库图',
      attachments: [
        { id: 'att-pptx', kind: 'doc', name: 'deck-with-img.pptx', filePath: pptxPath },
        { id: 'att-lib-a2', kind: 'image', name: libA.asset.name, assetId: libA.asset.id },
      ],
    });
    const imgsB = studio.project!.uploadedImages ?? [];
    assert.equal(imgsB.length, 2, 'both PPTX extracted image and subsequent library asset must be preserved');
    assert.ok(imgsB.some((u) => u.id.startsWith('pptx-img-') && u.name.includes('原PPT-P01-图1')));
    assert.ok(imgsB.some((u) => u.sourceAssetId === libA.asset.id));
    assert.deepEqual(await gcUnreferencedProjectAssets(studio.project!), [], 'GC must not delete PPTX extracted image');
    for (const img of imgsB) {
      assert.ok(existsSync(path.join(studioDeckDir(projB.id), img.assetRelPath)));
    }

    const projC = await studio.createProject('混合上传-交错顺序', 'cobalt-white');
    await studio.sendChat({
      prompt: '融合所有素材制作演示文稿',
      attachments: [
        { id: 'c-lib-a', kind: 'image', name: libA.asset.name, assetId: libA.asset.id },
        { id: 'c-loc-2', kind: 'image', name: 'local-after.png', filePath: localImg2Path },
        { id: 'c-pptx', kind: 'doc', name: 'deck-with-img.pptx', filePath: pptxPath },
        { id: 'c-lib-b', kind: 'image', name: libB.asset.name, assetId: libB.asset.id },
      ],
    });
    const imgsC = studio.project!.uploadedImages ?? [];
    assert.equal(imgsC.length, 4, 'all 4 images across interleaved library/local/pptx attachments must be retained');
    assert.ok(imgsC.some((u) => u.sourceAssetId === libA.asset.id));
    assert.ok(imgsC.some((u) => u.name === 'local-after.png'));
    assert.ok(imgsC.some((u) => u.id.startsWith('pptx-img-')));
    assert.ok(imgsC.some((u) => u.sourceAssetId === libB.asset.id));
    assert.deepEqual(await gcUnreferencedProjectAssets(studio.project!), []);
    for (const img of imgsC) {
      assert.ok(existsSync(path.join(studioDeckDir(projC.id), img.assetRelPath)));
    }

    assets.shutdown();
  });
});
