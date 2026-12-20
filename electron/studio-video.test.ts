import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  buildGeneratingTemplateSection,
  extractSlotsFromSections,
  isVideoAssetSrc,
  sanitizeCssSolidColor,
  updateSlotInSectionHtml,
} from './ppt-styles';
import { buildInitialUserContextParts } from './studio-agent';
import { serveStudioMediaFile, studioResponseHeaders } from './studio-protocol';
import { StudioService } from './studio-service';
import { saveStudioProject, studioDeckDir, writeDeckHtmlFromProject, writeDeckSidecar } from './studio-store';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-studio-video-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

test('studio-protocol serves video MIME, CSP media-src, Range 206, and trusted-origin CORS', async () => {
  const htmlHeaders = studioResponseHeaders('.html');
  assert.match(htmlHeaders['Content-Security-Policy'] || '', /media-src 'self' data: blob:/);
  assert.equal(htmlHeaders['Access-Control-Allow-Origin'], undefined);
  assert.equal(studioResponseHeaders('.mp4')['Content-Type'], 'video/mp4');
  assert.equal(studioResponseHeaders('.webm')['Content-Type'], 'video/webm');
  assert.equal(studioResponseHeaders('.mov')['Content-Type'], 'video/quicktime');
  assert.equal(studioResponseHeaders('.bmp')['Content-Type'], 'image/bmp');
  assert.equal(studioResponseHeaders('.avif')['Content-Type'], 'image/avif');

  // Verify Prep CSP permits studio: in media-src so poster extraction works in renderer
  const prepHtml = await readFile(path.resolve(__dirname, '..', 'src', 'prep.html'), 'utf8');
  assert.match(prepHtml, /media-src[^"]*studio:/);

  const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  const videoPath = path.join(tmpRoot, 'demo.mp4');
  await writeFile(videoPath, payload);

  // Full 200 stream
  const fullRes = await serveStudioMediaFile(videoPath, {
    method: 'GET',
    headers: new Headers(),
  });
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(fullRes.headers.get('Content-Length'), String(payload.length));
  assert.equal(fullRes.headers.get('Access-Control-Allow-Origin'), null);
  assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), payload);

  // Trusted file:// renderer sends Origin: null on anonymous CORS requests
  const fileCorsRes = await serveStudioMediaFile(videoPath, {
    method: 'GET',
    headers: new Headers({ origin: 'null', range: 'bytes=0-3' }),
  });
  assert.equal(fileCorsRes.status, 206);
  assert.equal(fileCorsRes.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(fileCorsRes.headers.get('Access-Control-Expose-Headers') || '', /Content-Range/);

  // Trusted dev server origin + OPTIONS preflight
  const preflightOk = await serveStudioMediaFile(
    videoPath,
    { method: 'OPTIONS', headers: new Headers({ origin: 'http://localhost:5173' }) },
    'http://localhost:5173',
  );
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get('Access-Control-Allow-Origin'), 'http://localhost:5173');
  assert.match(preflightOk.headers.get('Access-Control-Allow-Headers') || '', /Range/);

  // Untrusted origin gets no CORS header and OPTIONS is rejected
  const evilGet = await serveStudioMediaFile(
    videoPath,
    { method: 'GET', headers: new Headers({ origin: 'https://evil.example' }) },
    'http://localhost:5173',
  );
  assert.equal(evilGet.status, 200);
  assert.equal(evilGet.headers.get('Access-Control-Allow-Origin'), null);
  const evilOptions = await serveStudioMediaFile(
    videoPath,
    { method: 'OPTIONS', headers: new Headers({ origin: 'https://evil.example' }) },
    'http://localhost:5173',
  );
  assert.equal(evilOptions.status, 403);

  // Partial 206 byte range
  const partRes = await serveStudioMediaFile(videoPath, {
    method: 'GET',
    headers: new Headers({ range: 'bytes=10-19' }),
  });
  assert.equal(partRes.status, 206);
  assert.equal(partRes.headers.get('Content-Range'), `bytes 10-19/${payload.length}`);
  assert.equal(partRes.headers.get('Content-Length'), '10');
  assert.equal(Buffer.from(await partRes.arrayBuffer()).toString('utf8'), 'abcdefghij');

  // HEAD request returns headers with empty body
  const headRes = await serveStudioMediaFile(videoPath, {
    method: 'HEAD',
    headers: new Headers({ range: 'bytes=0-3' }),
  });
  assert.equal(headRes.status, 206);
  assert.equal(headRes.headers.get('Content-Length'), '4');
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // Out-of-bounds range returns 416
  const badRes = await serveStudioMediaFile(videoPath, {
    method: 'GET',
    headers: new Headers({ range: 'bytes=999-1000' }),
  });
  assert.equal(badRes.status, 416);
  assert.equal(badRes.headers.get('Content-Range'), `bytes */${payload.length}`);
});

test('slot extraction handles missing boolean video attrs and preserves source & fit across image/video switches', () => {
  assert.equal(isVideoAssetSrc('assets/video-abc.mp4'), true);
  assert.equal(isVideoAssetSrc('assets/video-abc.mov?v=1'), true);
  assert.equal(isVideoAssetSrc('assets/photo.webp'), false);

  // Video detected only by .mp4 suffix with NO loop/muted attributes (even if words appear inside placeholder!)
  const suffixOnlySection = `<section data-label="P02 视频"><image-slot id="p02-vid" src="assets/demo.mp4" placeholder="click loop muted preview"></image-slot></section>`;
  const suffixSlot = extractSlotsFromSections([suffixOnlySection])[0];
  assert.equal(suffixSlot.media, 'video');
  assert.equal(suffixSlot.autoplay, true);
  assert.equal(suffixSlot.loop, false);
  assert.equal(suffixSlot.muted, false);

  // Valueless HTML boolean attrs (loop muted) parse as true
  const boolSection = `<section data-label="P03 视频"><image-slot id="p03-vid" src="assets/demo.mp4" loop muted></image-slot></section>`;
  const boolSlot = extractSlotsFromSections([boolSection])[0];
  assert.equal(boolSlot.loop, true);
  assert.equal(boolSlot.muted, true);

  // AI illustration slot with fit="cover" keeps userSource=false and restores fit="cover" after video -> image switch
  const aiSlotSection = `<section data-label="P04 产品演示"><image-slot id="p04-demo" fit="cover" placeholder="产品演示位" data-prompt="demo"></image-slot></section>`;
  const withVideo = updateSlotInSectionHtml(aiSlotSection, 'p04-demo', {
    src: 'assets/video-1234.mp4',
    media: 'video',
    autoplay: true,
    loop: false,
    muted: false,
    fit: 'contain',
    poster: 'assets/video-1234-poster.jpg',
    durationSec: 24.4,
  });

  const videoSlot = extractSlotsFromSections([withVideo])[0];
  assert.equal(videoSlot.media, 'video');
  assert.equal(videoSlot.userSource, false);
  assert.equal(videoSlot.fit, 'contain');
  assert.equal(videoSlot.poster, 'assets/video-1234-poster.jpg');
  assert.equal(videoSlot.durationSec, 24.4);

  // Replacing video with another video does NOT overwrite data-prev-fit with contain
  const replacedVideo = updateSlotInSectionHtml(withVideo, 'p04-demo', {
    src: 'assets/video-5678.mp4',
    media: 'video',
    fit: 'contain',
  });
  const backToImage = updateSlotInSectionHtml(replacedVideo, 'p04-demo', {
    src: 'assets/p04-demo.jpg',
    media: null,
    poster: null,
    autoplay: null,
    loop: null,
    muted: null,
    durationSec: null,
  });
  const restoredAi = extractSlotsFromSections([backToImage])[0];
  assert.equal(restoredAi.media, 'image');
  assert.equal(restoredAi.userSource, false);
  assert.equal(restoredAi.fit, 'cover');
  assert.doesNotMatch(backToImage, /data-prev-fit/);

  // Slot without explicit fit restores to no explicit fit (image default cover)
  const noFitSection = `<section data-label="P05"><image-slot id="p05-img" placeholder="图"></image-slot></section>`;
  const noFitVideo = updateSlotInSectionHtml(noFitSection, 'p05-img', {
    src: 'assets/video-1.mp4',
    media: 'video',
    fit: 'contain',
  });
  const noFitBack = updateSlotInSectionHtml(noFitVideo, 'p05-img', {
    src: 'assets/p05.jpg',
    media: null,
    poster: null,
    autoplay: null,
    loop: null,
    muted: null,
    durationSec: null,
  });
  assert.equal(extractSlotsFromSections([noFitBack])[0].fit, undefined);
  assert.doesNotMatch(noFitBack, /\bfit=/);
});

test('StudioService preserves sidecar on undo/redo, rejects stale posters & template videos, and cleans up discarded stages', async () => {
  const svc = new StudioService();
  const project = await svc.createProject('视频回归测试', 'azure-white');
  project.slides = [
    {
      id: 'slide-1',
      title: '演示页',
      layoutId: 'visual-split',
      chapter: '演示',
      conclusion: '',
      budgetSec: 60,
      status: 'done',
      sectionHtml:
        '<section data-label="P01 演示页"><image-slot id="p01-slot" fit="cover" placeholder="演示位" data-prompt="demo"></image-slot></section>',
    },
  ];
  await writeDeckHtmlFromProject(project);

  // Seed a dropped image + crop in .image-slots.state.json sidecar
  const droppedSidecar = { 'p01-slot': { u: 'data:image/webp;base64,AAAA', s: 1.5, x: 12, y: -8 } };
  await writeDeckSidecar(project.id, '.image-slots.state.json', JSON.stringify(droppedSidecar));

  // Create two tiny dummy video files
  const vidA = path.join(tmpRoot, 'a.mp4');
  const vidB = path.join(tmpRoot, 'b.mp4');
  await writeFile(vidA, Buffer.from('fake-mp4-video-a'));
  await writeFile(vidB, Buffer.from('fake-mp4-video-b'));

  // 1) Stage + discard (simulates undecodable/corrupt video): slot & sidecar untouched, staged file removed
  const badStage = await svc.stageSlotVideo('p01-slot', vidA);
  assert.ok(badStage);
  assert.equal(badStage.copiedFresh, true);
  assert.equal(existsSync(path.join(studioDeckDir(project.id), badStage.src)), true);
  await svc.discardStagedSlotVideo(badStage.projectId, badStage.src, badStage.copiedFresh);
  assert.equal(existsSync(path.join(studioDeckDir(project.id), badStage.src)), false);
  const sidecarAfterDiscard = JSON.parse(
    await readFile(path.join(studioDeckDir(project.id), '.image-slots.state.json'), 'utf8'),
  );
  assert.deepEqual(sidecarAfterDiscard, droppedSidecar);

  // 2) Stage via bytes (Finder drop fallback) + commit with poster
  const stagedA = await svc.stageSlotVideoBytes('p01-slot', 'clip-a.mp4', Buffer.from('fake-mp4-video-a'));
  assert.ok(stagedA);
  const posterA = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
  const committed = await svc.commitSlotVideo('p01-slot', stagedA.projectId, stagedA.src, posterA, 15.2);
  assert.equal(committed, true);

  // Sidecar entry was cleared when video committed
  const sidecarAfterVideo = JSON.parse(
    await readFile(path.join(studioDeckDir(project.id), '.image-slots.state.json'), 'utf8'),
  );
  assert.equal('p01-slot' in sidecarAfterVideo, false);

  // Stale poster writeback with wrong projectId or wrong src is ignored
  assert.equal(await svc.saveSlotVideoPoster('p01-slot', posterA, 99, 'other-project', stagedA.src), false);
  assert.equal(await svc.saveSlotVideoPoster('p01-slot', posterA, 99, project.id, 'assets/video-other.mp4'), false);

  // 3) Undo restores the dropped image & exact crop in .image-slots.state.json
  assert.equal(await svc.undoSlide(0), true);
  const sidecarAfterUndo = JSON.parse(
    await readFile(path.join(studioDeckDir(project.id), '.image-slots.state.json'), 'utf8'),
  );
  assert.deepEqual(sidecarAfterUndo['p01-slot'], droppedSidecar['p01-slot']);
  assert.equal(extractSlotsFromSections([project.slides[0].sectionHtml])[0].media, 'image');

  // 4) Redo restores video and clears sidecar again
  assert.equal(await svc.redoSlide(0), true);
  const sidecarAfterRedo = JSON.parse(
    await readFile(path.join(studioDeckDir(project.id), '.image-slots.state.json'), 'utf8'),
  );
  assert.equal('p01-slot' in sidecarAfterRedo, false);
  assert.equal(extractSlotsFromSections([project.slides[0].sectionHtml])[0].media, 'video');

  // 5) Template design projects reject video insertion so template ZIP exports stay valid
  project.kind = 'template';
  await saveStudioProject(project);
  await assert.rejects(() => svc.stageSlotVideo('p01-slot', vidB), /模板设计项目暂不支持置入视频/);
});

test('chat bar multi-file attachments support videos, expanded docs, Agent context, and automatic poster backfill', async () => {
  const svc = new StudioService({
    agentRunner: async () => ({
      id: 'm1',
      role: 'assistant',
      createdAt: new Date().toISOString(),
      text: 'ok',
    }),
  });
  const demoMp4 = path.join(tmpRoot, 'product-demo.mp4');
  const specYaml = path.join(tmpRoot, 'metrics.yaml');
  await writeFile(demoMp4, Buffer.from('fake-chat-bar-mp4-video'));
  await writeFile(specYaml, 'kpi:\n  conversion: 38%\n', 'utf8');

  // 1) inspectHubPaths recognizes video & expanded doc types (yaml)
  const inspected = await svc.inspectHubPaths([demoMp4, specYaml]);
  assert.equal(inspected.length, 2);
  assert.equal(inspected[0].kind, 'video');
  assert.equal(inspected[0].name, 'product-demo.mp4');
  assert.equal(inspected[1].kind, 'doc');
  assert.equal(inspected[1].name, 'metrics.yaml');

  // 2) startFromHub saves video into deck/assets/ + project.uploadedVideos and exposes it to Agent
  const started = await svc.startFromHub({
    prompt: '请在第 3 页嵌入我的产品演示视频',
    styleId: 'azure-white',
    attachments: inspected,
  });
  assert.ok(started?.projectId);
  await svc.waitForIdle();
  const project = svc.project!;
  assert.equal(project.brief.files.some((f) => f.name === 'metrics.yaml'), true);
  assert.equal(project.uploadedVideos?.length, 1);
  const uploaded = project.uploadedVideos![0];
  assert.match(uploaded.assetRelPath, /^assets\/video-[a-f0-9]{16}\.mp4$/);
  assert.equal(existsSync(path.join(studioDeckDir(project.id), uploaded.assetRelPath)), true);

  const ctx = buildInitialUserContextParts({
    host: { project } as never,
    userPrompt: '嵌入演示视频',
    mode: 'chat',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.match(ctx.staticPrefix, /用户已上传视频资源/);
  assert.match(ctx.staticPrefix, new RegExp(uploaded.assetRelPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // 3) saveUploadedVideoPoster persists poster & backfills slide slot referencing that video
  project.slides = [
    {
      id: 's-vid',
      title: '产品演示',
      layoutId: 'visual-split',
      chapter: '演示',
      conclusion: '',
      budgetSec: 60,
      status: 'done',
      sectionHtml: `<section data-label="P01 产品演示"><image-slot id="p01-vid" media="video" src="${uploaded.assetRelPath}" autoplay="1" muted="0" loop="0" fit="contain"></image-slot></section>`,
    },
  ];
  await writeDeckHtmlFromProject(project);

  const tinyJpeg =
    'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
  const saved = await svc.saveUploadedVideoPoster(uploaded.id, tinyJpeg, 18.6, project.id);
  assert.equal(saved, true);
  assert.ok(project.uploadedVideos![0].posterRelPath?.startsWith('assets/video-'));
  assert.equal(project.uploadedVideos![0].durationSec, 18.6);
  const slotAfterBackfill = extractSlotsFromSections([project.slides[0].sectionHtml])[0];
  assert.equal(slotAfterBackfill.poster, project.uploadedVideos![0].posterRelPath);
  assert.equal(slotAfterBackfill.durationSec, 18.6);

  // 4) attachBriefFiles inside project routes a second video into uploadedVideos, and removeUploadedVideo removes it
  const demoMov = path.join(tmpRoot, 'walkthrough.mov');
  await writeFile(demoMov, Buffer.from('fake-chat-bar-mov-video'));
  await svc.attachBriefFiles([demoMov]);
  assert.equal(project.uploadedVideos?.length, 2);
  await svc.removeUploadedVideo(project.uploadedVideos![1].id);
  assert.equal(project.uploadedVideos?.length, 1);

  // 5) DataURL images with bmp / avif preserve their actual extensions
  const tinyBmpDataUrl = 'data:image/bmp;base64,Qk0eAAAAAAAAABoAAAAMAAAAAQABAAEAGAAAAP8A';
  const tinyAvifDataUrl = 'data:image/avif;base64,AAAAIGZ0eXBhdmlmAAAAAG1pZjFhdmlm';
  const addedImgs = await svc.attachUploadedImages([
    { name: 'screen.bmp', dataUrl: tinyBmpDataUrl },
    { name: 'hero.avif', dataUrl: tinyAvifDataUrl },
  ]);
  assert.equal(addedImgs.length, 2);
  assert.match(addedImgs[0].assetRelPath, /\.bmp$/);
  assert.match(addedImgs[1].assetRelPath, /\.avif$/);

  // 6) Generating aura slide sanitizes accent to a safe CSS solid color (rejects injection & gradients)
  assert.equal(sanitizeCssSolidColor('#1A56C2'), '#1A56C2');
  assert.equal(sanitizeCssSolidColor('red; background:url(https://evil.test/x)'), '#2563EB');
  assert.equal(sanitizeCssSolidColor('linear-gradient(90deg,#000,#fff)'), '#2563EB');
  const injectedSection = buildGeneratingTemplateSection(
    0,
    4,
    { id: 'hero', name: '封面' },
    { accentColor: 'red; background-image:url(https://evil.test/a)', pageBg: '#FFFFFF' },
  );
  assert.doesNotMatch(injectedSection, /evil\.test|background-image/i);
  assert.match(injectedSection, /radial-gradient\(circle at 50% 50%,#2563EB 0%,transparent 65%\)/);
});

test('runtime scripts (image-slot.js, deck-stage.js, studio-guest.js) remain syntactically valid JS', async () => {
  const root = path.resolve(__dirname, '..', 'resources', 'ppt-studio', 'runtime');
  for (const name of ['image-slot.js', 'deck-stage.js', 'studio-guest.js']) {
    const code = await readFile(path.join(root, name), 'utf8');
    assert.doesNotThrow(() => new Function(code), `${name} should parse cleanly`);
  }
});
