import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import { deckDir, saveDeck } from './deck-store';
import { ensureDeckSlideIds } from './deck-sync';
import {
  MEETING_SAMPLE_RATE,
  mixRawPcmFilesToWav,
} from './meeting-audio';
import {
  computePausedMsBefore,
  deduplicateStereoBatchSegments,
  MeetingService,
} from './meeting-service';
import {
  clearMeetingDeleted,
  createMeeting,
  isMeetingDeleted,
  listMeetings,
  loadMeeting,
  meetingAudioPath,
  meetingDir,
  meetingJsonPath,
  meetingRawPcmPath,
  removeMeeting,
  saveMeeting,
} from './meeting-store';
import {
  type PdfImageElectronRuntime,
  renderPdfPageJpegCrossPlatform,
} from './pdf-image';
import { readPptxForStudio } from './pptx-text';
import type { Deck, DeckSlide, MeetingTranscriptSegment, SlideCards } from './types';
import { WikiService } from './wiki-service';

const REPO_ROOT = path.resolve(__dirname, '..');

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function withTempRoots<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  return withTempDir(prefix, async (dir) => {
    const prevMeeting = process.env.MEETING_TEST_ROOT;
    const prevWiki = process.env.WIKI_TEST_ROOT;
    const prevDeck = process.env.DECK_TEST_ROOT;
    process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
    process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
    process.env.DECK_TEST_ROOT = path.join(dir, 'decks');
    try {
      return await fn(dir);
    } finally {
      if (prevMeeting === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMeeting;
      if (prevWiki === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWiki;
      if (prevDeck === undefined) delete process.env.DECK_TEST_ROOT;
      else process.env.DECK_TEST_ROOT = prevDeck;
    }
  });
}

function makeCards(headline: string, script: string): SlideCards {
  return {
    guidance: {
      headline,
      flow: ['核心观点', '关键依据'],
      keyFacts: ['指标 95%'],
      transition: '我们接着看下一页',
    },
    verbatim: {
      script,
    },
  };
}

function makeTone(seconds: number, amplitude = 0.25, freqHz = 440, sampleRate = MEETING_SAMPLE_RATE): Int16Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767);
  }
  return out;
}

function buildMinimalPdfBuffer(pageCount: number): Buffer {
  const objs: string[] = [];
  const pageObjNums: number[] = [];
  let nextObj = 4;
  for (let i = 0; i < pageCount; i++) {
    pageObjNums.push(nextObj);
    nextObj += 2;
  }
  objs.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objs.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`);
  objs.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  for (let i = 0; i < pageCount; i++) {
    const pObj = pageObjNums[i];
    const cObj = pObj + 1;
    const stream = `BT\n/F1 14 Tf\n1 0 0 1 50 700 Tm (Slide ${i + 1}) Tj\nET`;
    objs.push(`${pObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${cObj} 0 R >>\nendobj\n`);
    objs.push(`${cObj} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`);
  }
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += obj;
  }
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function buildSyntheticPptx(
  outPath: string,
  slides: Array<{ title: string; body: string; images?: Array<{ target: string; data: Buffer }> }>,
): Promise<void> {
  const zip = new JSZip();
  const sldIds: string[] = [];
  const presRels: string[] = [];
  const writtenTargets = new Set<string>();

  for (let i = 0; i < slides.length; i++) {
    const n = i + 1;
    const rId = `rId${n}`;
    sldIds.push(`<p:sldId id="${255 + n}" r:id="${rId}"/>`);
    presRels.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`,
    );

    const s = slides[i];
    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${s.title}</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>${s.body}</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;
    zip.file(`ppt/slides/slide${n}.xml`, slideXml);

    const relEntries: string[] = [];
    if (s.images) {
      s.images.forEach((img, idx) => {
        relEntries.push(
          `<Relationship Id="rImg${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${img.target}"/>`,
        );
        if (!writtenTargets.has(img.target)) {
          writtenTargets.add(img.target);
          zip.file(`ppt/media/${img.target}`, img.data);
        }
      });
    }
    zip.file(
      `ppt/slides/_rels/slide${n}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relEntries.join('')}</Relationships>`,
    );
  }

  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${sldIds.join('')}</p:sldIdLst></p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join('')}</Relationships>`,
  );

  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await writeFile(outPath, buf);
}

// ── P1-17: Pause/resume active timeline, dual-track alignment, late clips, snapshot flush ──

test('P1-17: computePausedMsBefore tracks multiple closed/open intervals accurately', () => {
  const intervals = [
    { start: 10_000, end: 25_000 }, // 15s pause
    { start: 40_000, end: 50_000 }, // 10s pause
    { start: 70_000, end: null }, // ongoing pause from 70s
  ];
  assert.equal(computePausedMsBefore(intervals, 5_000), 0);
  assert.equal(computePausedMsBefore(intervals, 10_000), 0);
  assert.equal(computePausedMsBefore(intervals, 18_000), 8_000);
  assert.equal(computePausedMsBefore(intervals, 30_000), 15_000);
  assert.equal(computePausedMsBefore(intervals, 45_000), 20_000);
  assert.equal(computePausedMsBefore(intervals, 60_000), 25_000);
  assert.equal(computePausedMsBefore(intervals, 80_000), 35_000);
});

test('P1-17: pause before first PCM chunk does not double-deduct originShiftMs or squash timestamps/durationMs to zero', async () => {
  await withTempRoots('auro-p1-17-prechunk-', async (dir) => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const now = Date.now();
    // Started 50s ago; paused [startedAt+1s, startedAt+31s] (30s pause); active elapsed is ~20s
    const startedAt = now - 50_000;
    const session = await createMeeting({
      mode: 'online',
      status: 'recording',
      title: '首块前暂停校准测试',
      startedAt,
    });
    const svcAny = svc as any;
    const micPath = path.join(dir, 'prechunk.mic.pcm');
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    svcAny.pauseIntervals = [{ start: startedAt + 1_000, end: startedAt + 31_000 }];
    svcAny.recording = {
      meetingId: session.id,
      mode: 'online',
      phase: 'recording',
      startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 30_000,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };
    svcAny.recordingRuntime = {
      session,
      heardClips: [],
      lastTranscriptText: '',
      inFlightClips: new Set(),
      inFlightMeta: new Map(),
      queuedClips: [],
      hotwordCache: null,
      abortController: new AbortController(),
    };
    svcAny.micWriter = {
      channel: 'mic',
      stream: createWriteStream(micPath),
      path: micPath,
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 0,
      failed: false,
      errorMessage: null,
    };

    // First PCM chunk arrives 1s after resume (wall=startedAt+32s, active offset = 32s - 30s = 2000ms)
    svc.onPcmChunk({
      channel: 'mic',
      sampleRate: MEETING_SAMPLE_RATE,
      startedAt: startedAt + 32_000,
      pcm: new ArrayBuffer(3200),
    });
    assert.equal(svcAny.micWriter.firstChunkActiveOffsetMs, 2_000);

    // Existing segment and bookmark recorded on active timeline at 6s and 8s
    session.segments.push({
      id: 'seg_1',
      speaker: 'self',
      startMs: 6_000,
      endMs: 9_000,
      text: '恢复后的发言内容',
    });
    session.bookmarks.push({
      id: 'bm_1',
      atMs: 8_000,
      note: '重点',
      slideIndex: null,
    });

    const stopped = await svc.stopRecording({ skipFinalize: true });
    assert.ok(stopped);
    // originShiftMs should be 2000ms (active offset), NOT 32000ms (wall offset)!
    assert.equal(stopped.segments[0].startMs, 4_000);
    assert.equal(stopped.segments[0].endMs, 7_000);
    assert.equal(stopped.bookmarks[0].atMs, 6_000);
    // Active duration (~20s) minus originShiftMs (2s) = ~18s (not squashed to 0!)
    assert.ok(
      stopped.durationMs >= 16_000 && stopped.durationMs <= 21_000,
      `expected ~18000ms calibrated active duration, got ${stopped.durationMs}ms`,
    );
  });
});

test('P1-17: dual-track chunks straddling a 60s pause align by active offset (not wall-clock) and mixRawPcmFilesToWav supports 0ms offset', async () => {
  await withTempRoots('auro-p1-17-dual-', async (dir) => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const startedAt = Date.now() - 80_000;
    const session = await createMeeting({
      mode: 'online',
      status: 'recording',
      title: '双轨跨暂停对齐测试',
      startedAt,
    });
    const svcAny = svc as any;
    const micPath = path.join(dir, 'dual.mic.pcm');
    const remPath = path.join(dir, 'dual.remote.pcm');
    svcAny.recordingSession = session;
    svcAny.recording = {
      meetingId: session.id,
      mode: 'online',
      phase: 'recording',
      startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };
    svcAny.micWriter = {
      channel: 'mic',
      stream: createWriteStream(micPath),
      path: micPath,
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 0,
      failed: false,
      errorMessage: null,
    };
    svcAny.remoteWriter = {
      channel: 'remote',
      stream: createWriteStream(remPath),
      path: remPath,
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 0,
      failed: false,
      errorMessage: null,
    };

    // Mic receives first chunk right at startedAt (activeOffset = 0ms)
    svc.onPcmChunk({
      channel: 'mic',
      sampleRate: MEETING_SAMPLE_RATE,
      startedAt,
      pcm: makeTone(1.0, 0.2).buffer as ArrayBuffer,
    });
    assert.equal(svcAny.micWriter.firstChunkActiveOffsetMs, 0);

    // Pause for 60s between startedAt+1s and startedAt+61s
    svcAny.pauseIntervals = [{ start: startedAt + 1_000, end: startedAt + 61_000 }];
    svcAny.recording.pausedTotalMs = 60_000;

    // Remote receives first chunk 1s after resume (wall=startedAt+62s -> activeOffset = 2000ms)
    svc.onPcmChunk({
      channel: 'remote',
      sampleRate: MEETING_SAMPLE_RATE,
      startedAt: startedAt + 62_000,
      pcm: makeTone(1.0, 0.2, 660).buffer as ArrayBuffer,
    });
    assert.equal(svcAny.remoteWriter.firstChunkActiveOffsetMs, 2_000);

    // Wait for writers to flush & close
    await new Promise<void>((r) => svcAny.micWriter.stream.end(r));
    await new Promise<void>((r) => svcAny.remoteWriter.stream.end(r));

    const outWav = path.join(dir, 'aligned.wav');
    const wav = await mixRawPcmFilesToWav({
      micPath,
      remotePath: remPath,
      micStartMs: svcAny.micWriter.firstChunkActiveOffsetMs, // 0ms!
      remoteStartMs: svcAny.remoteWriter.firstChunkActiveOffsetMs, // 2000ms!
      outWavPath: outWav,
      sampleRate: MEETING_SAMPLE_RATE,
      stereo: true,
    });
    assert.ok(wav);
    // Remote padded by 2s (not 62s!) + 1s audio = 3000ms total
    assert.ok(
      wav.durationMs >= 2_950 && wav.durationMs <= 3_050,
      `expected ~3000ms (2s pad + 1s audio, not 62s!), got ${wav.durationMs}ms`,
    );
  });
});

test('P1-17: late pre-pause clip uses pausedMsBefore(clip.startedAt) and flushRecordingSessionSnapshot deducts pause duration', async () => {
  await withTempRoots('auro-p1-17-clip-flush-', async () => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wiki,
      undefined,
      async () => '暂停前说的话',
      5,
    );
    await svc.init();

    const now = Date.now();
    const startedAt = now - 50_000;
    const session = await createMeeting({
      mode: 'online',
      status: 'recording',
      title: '迟到片段与定时落盘测试',
      startedAt,
    });
    const svcAny = svc as any;
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    // Recorded 10s, then paused from startedAt+10s to startedAt+40s (30s pause), then paused again right now
    svcAny.pauseIntervals = [
      { start: startedAt + 10_000, end: startedAt + 40_000 },
      { start: now - 5_000, end: null },
    ];
    svcAny.recording = {
      meetingId: session.id,
      mode: 'online',
      phase: 'recording',
      startedAt,
      paused: true,
      pausedAt: now - 5_000,
      pausedTotalMs: 30_000,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };
    svcAny.recordingRuntime = {
      session,
      heardClips: [],
      lastTranscriptText: '',
      inFlightClips: new Set(),
      inFlightMeta: new Map(),
      queuedClips: [],
      hotwordCache: null,
      abortController: new AbortController(),
    };

    // Late clip whose startedAt was BEFORE the first pause (at startedAt+5s..8s)
    svc.onClip({
      channel: 'mic',
      sampleRate: MEETING_SAMPLE_RATE,
      startedAt: startedAt + 5_000,
      endedAt: startedAt + 8_000,
      spokeUntil: startedAt + 8_000,
      pcm: new ArrayBuffer(3200),
    });

    await Promise.all([...svcAny.recordingRuntime.inFlightClips]);
    assert.equal(session.segments.length, 1);
    // Must stay at 5000..8000ms (0 pause before startedAt+5s), NOT squashed to 0ms!
    assert.equal(session.segments[0].startMs, 5_000);
    assert.equal(session.segments[0].endMs, 8_000);

    // Snapshot flush during pause must record active duration (~15s = 50s - 30s - 5s), NOT 50s wall-clock!
    await svcAny.flushRecordingSessionSnapshot();
    const persisted = await loadMeeting(session.id);
    assert.ok(persisted);
    assert.ok(
      persisted.durationMs >= 13_500 && persisted.durationMs <= 16_500,
      `expected ~15000ms active duration on snapshot flush, got ${persisted.durationMs}ms`,
    );
  });
});

// ── P1-18: PrepService.runDeckScriptsInternal concurrent edit protection during AI polish ──

test('P1-18: runDeckScriptsInternal excludes slides edited during generate and never overwrites slides edited during polishExternalDeckCards', async () => {
  await withTempRoots('auro-p1-18-polish-', async () => {
    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    const realCardGen = require('./card-generator') as typeof import('./card-generator');
    const realSettings = require('./settings') as typeof import('./settings');
    const realLlm = require('./llm') as typeof import('./llm');

    let prepInstance: any = null;
    const flaggedPassedToPolish: number[] = [];
    const studioWritebacks: Array<{ studioId: string; patch: any }> = [];

    // Script intentionally triggers AI-tone audit (`这不是...而是...`) so polishExternalDeckCards runs
    const aiToneScript = '这**不是**一次普通升级，**而是**对整个行业底层逻辑的全面重构与赋能。';

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './llm') {
        return { ...realLlm, usesCloudPdfUpload: () => false };
      }
      if (request === './settings') {
        return {
          ...realSettings,
          activeCardModel: () => 'gpt-4o-test',
          currentSettings: () => ({ ...realSettings.currentSettings(), concurrency: 2 }),
          llmSettings: () => ({ ...realSettings.llmSettings(), provider: 'openai', vision: false }),
          paceSettings: () => ({ ...realSettings.paceSettings(), speechRate: 240 }),
        };
      }
      if (request === './card-generator') {
        return {
          ...realCardGen,
          generateTrims: async () => new Map(),
          generateDeckCardsCohesive: async (params: {
            targetSlides: DeckSlide[];
            onBatchComplete?: (cards: Map<number, SlideCards>) => Promise<void>;
          }) => {
            // User manually edits slide 1 while generate() is in flight
            await prepInstance.updateCards(1, makeCards('用户手改P1', '这是我在生成阶段手改的第一页口播稿。'));
            const map = new Map<number, SlideCards>();
            for (const s of params.targetSlides) {
              map.set(s.index, makeCards(`初始P${s.index}`, aiToneScript));
            }
            await params.onBatchComplete?.(map);
            return { cardsBySlideNumber: map, missingSlides: [] };
          },
          polishExternalDeckCards: async (params: { flagged: Array<{ slide: DeckSlide; reasons: string[] }> }) => {
            for (const item of params.flagged) flaggedPassedToPolish.push(item.slide.index);
            // User concurrently edits slide 2 while polishExternalDeckCards is awaiting LLM response
            await prepInstance.updateCards(2, makeCards('用户手改P2', '这是我在精修阶段并发手改的第二页口播稿。'));
            const out = new Map<number, SlideCards>();
            for (const item of params.flagged) {
              out.set(item.slide.index, makeCards(`精修后P${item.slide.index}`, `精修自然口播P${item.slide.index}。`));
            }
            return out;
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService: IsolatedPrepService } = require('./prep-service') as typeof import('./prep-service');
      const prep = new IsolatedPrepService();
      prepInstance = prep;
      prep.setStudioWriteback(async (studioId, patch) => {
        studioWritebacks.push({ studioId, patch });
      });

      const deckId = 'aabbccddeeff';
      await mkdir(deckDir(deckId), { recursive: true });
      await writeFile(path.join(deckDir(deckId), 'slides.pdf'), buildMinimalPdfBuffer(3));
      const slides: DeckSlide[] = [1, 2, 3].map((index) => ({
        index,
        title: `第 ${index} 页`,
        text: `第 ${index} 页充分的业务正文说明与核心数据指标展示。`,
        notes: '',
        hidden: false,
        status: 'pending',
      }));
      ensureDeckSlideIds(slides);
      const deck: Deck = {
        id: deckId,
        name: '并发精修保护测试.pptx',
        sourcePath: '/tmp/concurrent-polish.pptx',
        model: 'gpt-4o-test',
        updatedAt: new Date().toISOString(),
        slides,
        studio: {
          studioId: 'st_concurrent_polish',
          htmlPath: '/tmp/deck.html',
          syncedAt: new Date().toISOString(),
          slideIds: ['sl-1', 'sl-2', 'sl-3'],
        },
      };
      await saveDeck(deck, { allowCreate: true });
      await prep.openDeck(deckId);

      await prep.generateDeckScripts({ mode: 'all', preserveEdited: true });

      const finalDeck = prep.deck!;
      // P1 edited during generate must be excluded from polish candidates altogether
      assert.deepEqual(flaggedPassedToPolish, [2, 3], 'P1 edited during generate must not be sent to polish');

      // P1 and P2 must retain manual edits and edited === true
      assert.equal(finalDeck.slides[0].cards?.verbatim.script, '这是我在生成阶段手改的第一页口播稿。');
      assert.equal(finalDeck.slides[0].edited, true);
      assert.equal(finalDeck.slides[1].cards?.verbatim.script, '这是我在精修阶段并发手改的第二页口播稿。');
      assert.equal(finalDeck.slides[1].edited, true);

      // P3 untouched must receive polished cards
      assert.equal(finalDeck.slides[2].cards?.verbatim.script, '精修自然口播P3。');
      assert.equal(finalDeck.slides[2].edited, false);

      // The polish Studio writeback (last batch writeback with cardsBySlideId) must ONLY include sl-3
      const batchWritebacks = studioWritebacks.filter((w) => w.patch?.cardsBySlideId);
      const polishWb = batchWritebacks[batchWritebacks.length - 1];
      assert.ok(polishWb, 'expected polish writeback to Studio for untouched P3');
      assert.deepEqual(Object.keys(polishWb.patch.cardsBySlideId), ['sl-3']);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

// ── P1-19: Audio multi-open handle leak prevention + deinterleaveStereoWavFile close-before-rm ──

test('P1-19: deinterleaveStereoWavFile closes all handles strictly BEFORE rm() on abort or open failure, and mixRawPcmFilesToWav/decodeWavFilePureJs leak zero handles', async () => {
  await withTempDir('auro-p1-19-handles-', async (dir) => {
    // Prepare real stereo WAV & raw PCM files first using real fs/promises
    const micPath = path.join(dir, 'mic.pcm');
    const remPath = path.join(dir, 'rem.pcm');
    const stereoWavPath = path.join(dir, 'stereo.wav');
    const pcmData = Buffer.from(makeTone(0.2, 0.25).buffer);
    await writeFile(micPath, pcmData);
    await writeFile(remPath, pcmData);
    const stereoInfo = await mixRawPcmFilesToWav({
      micPath,
      remotePath: remPath,
      outWavPath: stereoWavPath,
      sampleRate: MEETING_SAMPLE_RATE,
      stereo: true,
    });
    assert.ok(stereoInfo);

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const audioPath = require.resolve('./meeting-audio');
    const prevAudio = require.cache[audioPath];
    delete require.cache[audioPath];

    const realFsPromises = require('fs/promises') as typeof import('fs/promises');
    const events: string[] = [];
    const openHandles = new Set<string>();
    let failOnOpenTarget: string | null = null;
    let abortOnFirstRead: AbortController | null = null;

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'fs/promises') {
        return {
          ...realFsPromises,
          open: async (filePath: string, flags?: string) => {
            const name = path.basename(String(filePath));
            if (failOnOpenTarget && name === failOnOpenTarget) {
              events.push(`open-fail:${name}`);
              throw Object.assign(new Error(`Injected ENOSPC on ${name}`), { code: 'ENOSPC' });
            }
            const realFh = await realFsPromises.open(filePath, flags as never);
            const tag = `${name}:${flags ?? 'r'}`;
            openHandles.add(tag);
            events.push(`open:${name}`);
            return new Proxy(realFh, {
              get(target, prop, receiver) {
                if (prop === 'close') {
                  return async () => {
                    openHandles.delete(tag);
                    events.push(`close:${name}`);
                    return target.close();
                  };
                }
                if (prop === 'write') {
                  return async (...args: unknown[]) => {
                    const res = await (target.write as (...a: unknown[]) => Promise<unknown>)(...args);
                    if (abortOnFirstRead) {
                      const ctrl = abortOnFirstRead;
                      abortOnFirstRead = null;
                      ctrl.abort();
                    }
                    return res;
                  };
                }
                const val = Reflect.get(target, prop, receiver);
                return typeof val === 'function' ? val.bind(target) : val;
              },
            });
          },
          rm: async (filePath: string, opts?: Parameters<typeof realFsPromises.rm>[1]) => {
            const name = path.basename(String(filePath));
            // Simulate Windows strict file locking: fail if any handle to this file is still open!
            const stillOpen = [...openHandles].some((h) => h.startsWith(`${name}:`));
            events.push(`rm:${name}:stillOpen=${stillOpen}`);
            if (stillOpen) {
              throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${name}'`), { code: 'EBUSY' });
            }
            return realFsPromises.rm(filePath, opts);
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const mockedAudio = require('./meeting-audio') as typeof import('./meeting-audio');

      // Case 1: deinterleaveStereoWavFile aborted mid-read -> close() MUST happen before rm()
      events.length = 0;
      openHandles.clear();
      const ctrl = new AbortController();
      abortOnFirstRead = ctrl;
      const leftAbort = path.join(dir, 'left-abort.wav');
      const rightAbort = path.join(dir, 'right-abort.wav');
      await assert.rejects(
        () => mockedAudio.deinterleaveStereoWavFile(stereoInfo, leftAbort, rightAbort, ctrl.signal),
        (err: unknown) => err instanceof Error && err.name === 'AbortError',
      );
      assert.equal(openHandles.size, 0, 'zero handles may remain open after abort');
      const closeLeftIdx = events.indexOf('close:left-abort.wav');
      const closeRightIdx = events.indexOf('close:right-abort.wav');
      const rmLeftIdx = events.findIndex((e) => e.startsWith('rm:left-abort.wav:'));
      const rmRightIdx = events.findIndex((e) => e.startsWith('rm:right-abort.wav:'));
      assert.ok(closeLeftIdx >= 0 && rmLeftIdx > closeLeftIdx, `left must close before rm: ${events.join(', ')}`);
      assert.ok(closeRightIdx >= 0 && rmRightIdx > closeRightIdx, `right must close before rm: ${events.join(', ')}`);
      assert.ok(!events.some((e) => e.includes('stillOpen=true')), `no rm while handle open: ${events.join(', ')}`);
      assert.equal(existsSync(leftAbort), false);
      assert.equal(existsSync(rightAbort), false);

      // Case 2: deinterleaveStereoWavFile fails on 3rd open (right) -> inFh & leftFh closed before rm(left)
      events.length = 0;
      openHandles.clear();
      failOnOpenTarget = 'right-fail.wav';
      const leftFail = path.join(dir, 'left-fail.wav');
      const rightFail = path.join(dir, 'right-fail.wav');
      await assert.rejects(
        () => mockedAudio.deinterleaveStereoWavFile(stereoInfo, leftFail, rightFail),
        /ENOSPC/,
      );
      failOnOpenTarget = null;
      assert.equal(openHandles.size, 0, 'inFh and leftFh must be closed when right open throws');
      assert.ok(!events.some((e) => e.includes('stillOpen=true')));
      assert.equal(existsSync(leftFail), false);

      // Case 3: mixRawPcmFilesToWav fails on 3rd open (outWav) -> fhA & fhB closed cleanly
      events.length = 0;
      openHandles.clear();
      failOnOpenTarget = 'mix-fail.wav';
      await assert.rejects(
        () =>
          mockedAudio.mixRawPcmFilesToWav({
            micPath,
            remotePath: remPath,
            outWavPath: path.join(dir, 'mix-fail.wav'),
            sampleRate: MEETING_SAMPLE_RATE,
          }),
        /ENOSPC/,
      );
      failOnOpenTarget = null;
      assert.equal(openHandles.size, 0, 'fhA and fhB must be closed when outWav open throws');

      // Case 4: decodeWavFilePureJs fails on 2nd open (outWav) -> inFh closed cleanly
      events.length = 0;
      openHandles.clear();
      failOnOpenTarget = 'decode-fail.wav';
      await assert.rejects(
        () => mockedAudio.decodeWavFilePureJs(stereoWavPath, path.join(dir, 'decode-fail.wav')),
        /ENOSPC/,
      );
      failOnOpenTarget = null;
      assert.equal(openHandles.size, 0, 'inFh must be closed when outWav open throws');
    } finally {
      modAny._load = origLoad;
      if (prevAudio) require.cache[audioPath] = prevAudio;
      else delete require.cache[audioPath];
    }
  });
});

test('P1-19: MeetingService.transcribePcmSourceAndProcess closes fhLeft if opening fhRight fails', async () => {
  await withTempRoots('auro-p1-19-svc-fh-', async (dir) => {
    const micPath = path.join(dir, 'svc-mic.pcm');
    const remPath = path.join(dir, 'svc-rem.pcm');
    const stereoWavPath = path.join(dir, 'svc-stereo.wav');
    const tone = Buffer.from(makeTone(1.5, 0.25).buffer);
    await writeFile(micPath, tone);
    await writeFile(remPath, tone);
    const stereoInfo = await mixRawPcmFilesToWav({
      micPath,
      remotePath: remPath,
      outWavPath: stereoWavPath,
      sampleRate: MEETING_SAMPLE_RATE,
      stereo: true,
    });
    assert.ok(stereoInfo);

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const svcPath = require.resolve('./meeting-service');
    const prevSvc = require.cache[svcPath];
    delete require.cache[svcPath];

    const realFsPromises = require('fs/promises') as typeof import('fs/promises');
    const openRightChecked = new Set<string>();
    const openHandles = new Set<string>();
    let failRightOpen = true;

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'fs/promises') {
        return {
          ...realFsPromises,
          open: async (filePath: string, flags?: string) => {
            const base = path.basename(String(filePath));
            if (failRightOpen && base.startsWith('aside-ch-r-') && flags === 'r') {
              openRightChecked.add(base);
              throw Object.assign(new Error('Injected EMFILE on right split track'), { code: 'EMFILE' });
            }
            const realFh = await realFsPromises.open(filePath, flags as never);
            const tag = `${base}:${flags ?? 'r'}`;
            openHandles.add(tag);
            return new Proxy(realFh, {
              get(target, prop, receiver) {
                if (prop === 'close') {
                  return async () => {
                    openHandles.delete(tag);
                    return target.close();
                  };
                }
                const val = Reflect.get(target, prop, receiver);
                return typeof val === 'function' ? val.bind(target) : val;
              },
            });
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { MeetingService: MockedMeetingService } = require('./meeting-service') as typeof import('./meeting-service');
      const wiki = new WikiService();
      await wiki.init();
      const svc = new MockedMeetingService({ preload: '', page: 'listen' }, wiki, undefined, async () => 'text', 5);
      await svc.init();
      const session = await createMeeting({ mode: 'online', status: 'transcribing', title: '双轨句柄泄漏回归' });
      await assert.rejects(
        () => (svc as any).transcribePcmSourceAndProcess(session, stereoInfo, [], undefined, {}),
        /EMFILE/,
      );
      assert.ok(openRightChecked.size >= 1, 'must have attempted to open right split track');
      assert.equal(openHandles.size, 0, 'fhLeft must be closed when fhRight open throws');
    } finally {
      failRightOpen = false;
      modAny._load = origLoad;
      if (prevSvc) require.cache[svcPath] = prevSvc;
      else delete require.cache[svcPath];
    }
  });
});

// ── P1-20: MeetingService state races (tombstone, addBookmark, active retranscribe/reprocess, deleteMeeting stopPromise, peekMeeting) ──

test('P1-20: meeting-store tombstone prevents resurrecting deleted meetings and addBookmark never revives a deleted recording', async () => {
  await withTempRoots('auro-p1-20-tombstone-', async () => {
    const m = await createMeeting({ mode: 'offline', status: 'ready', title: '墓碑防复活测试' });
    assert.equal(await removeMeeting(m.id), true);
    assert.equal(isMeetingDeleted(m.id), true);
    assert.equal(await loadMeeting(m.id), null);
    assert.equal((await listMeetings()).some((x) => x.id === m.id), false);
    await assert.rejects(() => saveMeeting(m), /Meeting has been deleted/);
    assert.equal(existsSync(meetingJsonPath(m.id)), false, 'deleted meeting json must not be recreated');

    // Now test MeetingService.addBookmark racing against deleteMeeting
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const rec = await createMeeting({ mode: 'online', status: 'recording', title: '书签竞态测试' });
    const svcAny = svc as any;
    svcAny.recordingSession = rec;
    svcAny.activeMeeting = rec;
    svcAny.recording = {
      meetingId: rec.id,
      mode: 'online',
      phase: 'recording',
      startedAt: rec.startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: 2,
      deckName: null,
    };

    // Block the per-meeting queue briefly so deleteMeeting marks tombstone before addBookmark runs
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const queuedBlocker = svcAny.enqueue(rec.id, () => blocker);
    const bmPromise = svc.addBookmark('并发书签');
    const delPromise = svc.deleteMeeting(rec.id);
    releaseBlocker();
    await queuedBlocker;
    const [bmRes, delRes] = await Promise.all([bmPromise, delPromise]);
    assert.equal(delRes, true);
    assert.equal(bmRes, null);
    assert.equal(existsSync(meetingDir(rec.id)), false, 'addBookmark must not resurrect deleted meeting directory');
    clearMeetingDeleted(m.id);
    clearMeetingDeleted(rec.id);
  });
});

test('P1-20: retranscribe and reprocess reject active recording without deleting live raw PCM files', async () => {
  await withTempRoots('auro-p1-20-live-guard-', async () => {
    const wiki = new WikiService();
    await wiki.init();
    const notices: Array<{ kind: string; text: string }> = [];
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    svc.on('notice', (n: { kind: string; text: string }) => notices.push(n));
    await svc.init();

    const rec = await createMeeting({ mode: 'online', status: 'recording', title: '活录音防重转测试' });
    const rawMic = meetingRawPcmPath(rec.id, 'mic');
    const rawRem = meetingRawPcmPath(rec.id, 'remote');
    await writeFile(rawMic, Buffer.from(makeTone(1.0).buffer));
    await writeFile(rawRem, Buffer.from(makeTone(1.0, 0.2, 660).buffer));

    const svcAny = svc as any;
    svcAny.recordingSession = rec;
    svcAny.recording = {
      meetingId: rec.id,
      mode: 'online',
      phase: 'recording',
      startedAt: rec.startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };

    assert.equal(await svc.retranscribe(rec.id), null);
    assert.equal(await svc.reprocess(rec.id), null);
    assert.equal(existsSync(rawMic), true, 'live recording.mic.pcm must not be deleted');
    assert.equal(existsSync(rawRem), true, 'live recording.remote.pcm must not be deleted');
    assert.ok(notices.some((n) => n.kind === 'warning' && /正在录音中/.test(n.text)));
  });
});

test('P1-20: deleteMeeting awaits abortFailedStartingRecording stopPromise before calling removeMeeting', async () => {
  await withTempRoots('auro-p1-20-abort-delete-', async () => {
    const wiki = new WikiService();
    await wiki.init();
    const order: string[] = [];
    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wiki,
      undefined,
      undefined,
      5,
      async (id) => {
        order.push('removeMeeting');
        return removeMeeting(id);
      },
    );
    await svc.init();

    const session = await createMeeting({ mode: 'offline', status: 'recording', title: '启动失败删会议竞态' });
    const svcAny = svc as any;

    // Fake WriteStream that finishes closing asynchronously after 60ms
    const fakeStream = {
      destroyed: false,
      writableFinished: false,
      writableEnded: false,
      once: () => {},
      off: () => {},
      end: (cb?: () => void) => {
        setTimeout(() => {
          fakeStream.writableEnded = true;
          fakeStream.writableFinished = true;
          order.push('writerClosed');
          cb?.();
        }, 60);
      },
    };
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    svcAny.recording = {
      meetingId: session.id,
      mode: 'offline',
      phase: 'starting',
      startedAt: session.startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };
    svcAny.micWriter = {
      channel: 'mic',
      stream: fakeStream,
      path: meetingRawPcmPath(session.id, 'mic'),
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 6400,
      failed: false,
      errorMessage: null,
    };

    // Trigger abortFailedStartingRecording (clears recording/recordingSession immediately while closeWriter is async)
    svc.onListenerError('模拟启动期麦克风失败');
    assert.equal(svc.state().recording, null);
    assert.ok(svcAny.stopPromise, 'abortFailedStartingRecording must expose stopPromise');

    // Concurrently call deleteMeeting — must wait for writerClosed BEFORE removeMeeting!
    const deleted = await svc.deleteMeeting(session.id);
    assert.equal(deleted, true);
    assert.deepEqual(order, ['writerClosed', 'removeMeeting']);
  });
});

test('P1-20: peekMeeting returns read-only snapshots without mutating activeMeeting or emitting changed', async () => {
  await withTempRoots('auro-p1-20-peek-', async () => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const m1 = await createMeeting({ mode: 'offline', status: 'ready', title: '会议一', startedAt: Date.now() - 20_000 });
    const m2 = await createMeeting({ mode: 'online', status: 'ready', title: '会议二', startedAt: Date.now() - 10_000 });
    m2.segments = [{ id: 'seg_m2', speaker: 'other', startMs: 1000, endMs: 4000, text: '会议二内容' }];
    await saveMeeting(m2);

    await svc.openMeeting(m1.id);
    assert.equal(svc.state().activeMeeting?.id, m1.id);

    let changedCount = 0;
    svc.on('changed', () => {
      changedCount += 1;
    });

    // Peeking m2 must return m2 without changing activeMeeting or firing changed
    const peeked2 = await svc.peekMeeting(m2.id);
    assert.ok(peeked2);
    assert.equal(peeked2.id, m2.id);
    assert.equal(peeked2.segments[0].text, '会议二内容');
    assert.equal(svc.state().activeMeeting?.id, m1.id);
    assert.equal(changedCount, 0);

    // Peeking activeMeeting returns a detached clone
    const peeked1 = await svc.peekMeeting(m1.id);
    assert.ok(peeked1);
    peeked1.title = '外部篡改标题';
    assert.equal(svc.state().activeMeeting?.title, '会议一');
    assert.equal(changedCount, 0);

    // Peeking active recordingSession returns a detached clone without emitting changed
    const mRec = await createMeeting({ mode: 'online', status: 'recording', title: '录制中会议' });
    (svc as any).recordingSession = mRec;
    const peekedRec = await svc.peekMeeting(mRec.id);
    assert.ok(peekedRec);
    assert.equal(peekedRec.title, '录制中会议');
    peekedRec.title = '篡改录制快照';
    assert.equal((svc as any).recordingSession.title, '录制中会议');
    assert.equal(changedCount, 0);

    // Invalid & deleted IDs return null
    assert.equal(await svc.peekMeeting('../bad'), null);
    await svc.deleteMeeting(m2.id);
    assert.equal(await svc.peekMeeting(m2.id), null);
  });
});

// ── P2-20: Stereo batch retranscribe isEcho deduplication + stopRecording win.destroy() fallback ──

test('P2-20: deduplicateStereoBatchSegments drops overlapping self echoes while keeping other, stars, and genuine self speech', () => {
  const input: MeetingTranscriptSegment[] = [
    {
      id: 's1',
      speaker: 'other',
      startMs: 1_000,
      endMs: 9_000,
      text: '你们的私有化部署方案具体多久可以上线交付？',
    },
    {
      id: 's2',
      speaker: 'self',
      startMs: 1_100,
      endMs: 8_900,
      text: '你们的私有化部署方案具体多久可以上线交付',
      starred: true,
    },
    {
      id: 's3',
      speaker: 'self',
      startMs: 5_000,
      endMs: 6_000,
      text: '好的',
    },
    {
      id: 's4',
      speaker: 'self',
      startMs: 10_000,
      endMs: 16_000,
      text: '标准单校本地化交付周期是三周左右，包含安全验收。',
    },
  ];
  const deduped = deduplicateStereoBatchSegments(input);
  assert.equal(deduped.length, 3);
  assert.equal(deduped[0].speaker, 'other');
  assert.equal(deduped[0].starred, true, 'retained other segment must inherit star from dropped echo');
  assert.equal(deduped[1].text, '好的', 'short backchannel must not be dropped');
  assert.equal(deduped[2].speaker, 'self');
  assert.match(deduped[2].text, /三周左右/);
});

test('P2-20: stereo batch retranscribe deduplicates speakerphone self echo end-to-end', async () => {
  await withTempRoots('auro-p2-20-stereo-echo-', async (dir) => {
    const wiki = new WikiService();
    await wiki.init();

    // Create a 51s stereo WAV (> maxSliceSec=45s so silence-valley slicer splits into 2 mic slices):
    // L(mic) & R(remote) both carry speech at 0..25s, followed by a 4s silence valley at 25..29s,
    // plus a second distinct speech window only on L(mic) at 29..51s.
    const sampleRate = MEETING_SAMPLE_RATE;
    const totalSamples = sampleRate * 51;
    const micPcm = new Int16Array(totalSamples);
    const remPcm = new Int16Array(totalSamples);
    const seg1Mic = makeTone(25.0, 0.25, 440);
    const seg1Rem = makeTone(25.0, 0.25, 660);
    const seg2Mic = makeTone(22.0, 0.25, 520);
    micPcm.set(seg1Mic, 0);
    remPcm.set(seg1Rem, 0);
    micPcm.set(seg2Mic, sampleRate * 29);

    const micPath = path.join(dir, 'src.mic.pcm');
    const remPath = path.join(dir, 'src.rem.pcm');
    await writeFile(micPath, Buffer.from(micPcm.buffer));
    await writeFile(remPath, Buffer.from(remPcm.buffer));

    const session = await createMeeting({ mode: 'online', status: 'failed', title: '立体声回声去重测试' });
    const stereoAudioPath = meetingAudioPath(session.id, 'audio.wav');
    await mixRawPcmFilesToWav({
      micPath,
      remotePath: remPath,
      outWavPath: stereoAudioPath,
      sampleRate,
      stereo: true,
    });
    session.hasAudio = true;
    session.audioFileName = 'audio.wav';
    await saveMeeting(session);

    // Slice order sorted by startMs: 0..4s mic, 0..4s remote (echo!), 8..12s mic (genuine self reply)
    const fakeTranscripts = [
      '请问这个本地化方案支持多平台服务器部署吗？',
      '请问这个本地化方案支持多平台服务器部署吗？',
      '完全支持常见桌面和校内服务器平台，已有三所示范学校落地。',
    ];
    let idx = 0;
    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wiki,
      (async () => ({
        summary: { headline: 'ok', keyPoints: [], decisions: [], actionItems: [] },
        facts: [],
        questions: [],
      })) as never,
      async () => fakeTranscripts[idx++] ?? '',
      5,
    );
    await svc.init();

    const updated = await svc.retranscribe(session.id);
    assert.ok(updated);
    assert.equal(updated.status, 'ready');
    assert.equal(updated.segments.length, 2, `expected echo dropped (2 segments), got ${JSON.stringify(updated.segments)}`);
    assert.equal(updated.segments[0].speaker, 'other');
    assert.match(updated.segments[0].text, /多平台服务器/);
    assert.equal(updated.segments[1].speaker, 'self');
    assert.match(updated.segments[1].text, /示范学校/);
  });
});

test('P2-20: stopRecording forcibly calls win.destroy() if listener window ignores win.close() after 260ms grace period', async () => {
  await withTempRoots('auro-p2-20-destroy-', async () => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const session = await createMeeting({ mode: 'offline', status: 'recording', title: '卡顿监听窗强杀测试' });
    let closeCalled = false;
    let destroyCalled = false;
    const svcAny = svc as any;
    svcAny.listener = {
      isDestroyed: () => destroyCalled, // win.close() hangs and does NOT destroy window!
      close: () => {
        closeCalled = true;
      },
      destroy: () => {
        destroyCalled = true;
      },
      webContents: { id: 999, send: () => {} },
    };
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    svcAny.recording = {
      meetingId: session.id,
      mode: 'offline',
      phase: 'recording',
      startedAt: session.startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };

    await svc.stopRecording({ skipFinalize: true });
    assert.equal(closeCalled, true);
    assert.equal(destroyCalled, true, 'must call win.destroy() when listener is still alive after 260ms');
  });
});

// ── P2-13: readPptxForStudio independent media budget, >16 image cap, mediaPrint tolerance ──

test('P2-13: readPptxForStudio isolates media budget from slide XML and stops decompressing new images after MAX_STUDIO_IMAGES while preserving reuse', async () => {
  await withTempDir('auro-p2-13-pptx-', async (dir) => {
    // Subtest A: 10 slides with 10 MB compressible PNGs each (100 MB > 80 MB budget) + 2 text slides
    // Must NOT fail with ZipLimitError on slides 11-12 XML!
    const heavyPptx = path.join(dir, 'heavy-media.pptx');
    const heavySlides = Array.from({ length: 12 }, (_, idx) => {
      if (idx < 10) {
        const buf = Buffer.alloc(10 * 1024 * 1024, 0);
        buf.write(`UNIQUE_HEAVY_PNG_${idx}_HEADER`, 0, 'utf8');
        return {
          title: `大图页 ${idx + 1}`,
          body: `第 ${idx + 1} 页核心内容`,
          images: [{ target: `heavy_${idx + 1}.png`, data: buf }],
        };
      }
      return {
        title: `尾页 ${idx + 1}`,
        body: `第 ${idx + 1} 页 XML 不应被图片预算挤占`,
      };
    });
    await buildSyntheticPptx(heavyPptx, heavySlides);

    const heavyOut = await readPptxForStudio(heavyPptx);
    assert.equal(heavyOut.slides.length, 12);
    assert.equal(heavyOut.slides[10].title, '尾页 11');
    assert.match(heavyOut.slides[11].text, /不应被图片预算挤占/);
    assert.ok(heavyOut.media.length >= 1 && heavyOut.media.length <= 8, `expected <=8 media under 80MB budget, got ${heavyOut.media.length}`);

    // Subtest B: 20 slides: slides 1..16 have 16 unique PNGs (5 KB each); slides 17..19 have 3 huge 11 MB unique PNGs
    // (total 33 MB extra); slide 20 reuses image1.png (same target) AND a duplicate-content copy of image2.png!
    const manyPptx = path.join(dir, 'many-images.pptx');
    const img1Buf = Buffer.alloc(5000, 0x11);
    img1Buf.write('IMG_ONE', 0, 'utf8');
    const img2Buf = Buffer.alloc(5000, 0x22);
    img2Buf.write('IMG_TWO', 0, 'utf8');
    const manySlides = Array.from({ length: 20 }, (_, idx) => {
      if (idx === 0) {
        return { title: 'P1', body: 'Slide 1', images: [{ target: 'img1.png', data: img1Buf }] };
      }
      if (idx === 1) {
        return { title: 'P2', body: 'Slide 2', images: [{ target: 'img2.png', data: img2Buf }] };
      }
      if (idx < 16) {
        const b = Buffer.alloc(5000, idx + 3);
        b.write(`IMG_${idx + 1}`, 0, 'utf8');
        return { title: `P${idx + 1}`, body: `Slide ${idx + 1}`, images: [{ target: `img${idx + 1}.png`, data: b }] };
      }
      if (idx < 19) {
        // Distinct 11 MB image after cap — should never be decompressed
        const huge = Buffer.alloc(11 * 1024 * 1024, 0);
        huge.write(`OVER_CAP_${idx + 1}`, 0, 'utf8');
        return { title: `P${idx + 1}`, body: `Slide ${idx + 1}`, images: [{ target: `overcap_${idx + 1}.png`, data: huge }] };
      }
      // Slide 20 reuses img1.png (same zip target) and img2_copy.png (different target, same bytes & CRC as img2)
      return {
        title: 'P20',
        body: 'Reuse check',
        images: [
          { target: 'img1.png', data: img1Buf },
          { target: 'img2_copy.png', data: Buffer.from(img2Buf) },
        ],
      };
    });
    await buildSyntheticPptx(manyPptx, manySlides);

    const manyOut = await readPptxForStudio(manyPptx);
    assert.equal(manyOut.slides.length, 20);
    assert.equal(manyOut.media.length, 16);
    const extractedImg1 = manyOut.media.find((m) => m.data.subarray(0, 7).toString('utf8') === 'IMG_ONE');
    const extractedImg2 = manyOut.media.find((m) => m.data.subarray(0, 7).toString('utf8') === 'IMG_TWO');
    assert.ok(extractedImg1);
    assert.ok(extractedImg2);
    assert.deepEqual(extractedImg1.slideNumbers, [1, 20]);
    assert.deepEqual(extractedImg2.slideNumbers, [2, 20]);

    // Subtest C: mediaPrint tolerates ZipLimitError when an oversized media entry lacks crc32
    const origLoadAsync = JSZip.loadAsync;
    const hugeMediaPptx = path.join(dir, 'oversized-media-nocrc.pptx');
    const oversizedImg = Buffer.alloc(13 * 1024 * 1024, 0); // > MAX_STUDIO_IMAGE_BYTES (12 MB)
    oversizedImg.write('OVERSIZED_NOCRC', 0, 'utf8');
    await buildSyntheticPptx(hugeMediaPptx, [
      { title: '超大媒体无CRC', body: '应安全降级而非崩溃', images: [{ target: 'giant.png', data: oversizedImg }] },
    ]);
    (JSZip as any).loadAsync = async (...args: Parameters<typeof JSZip.loadAsync>) => {
      const zip = await origLoadAsync.apply(JSZip, args);
      const entry = zip.file('ppt/media/giant.png') as unknown as { _data?: { crc32?: number } } | null;
      if (entry?._data) delete entry._data.crc32;
      return zip;
    };
    try {
      const out = await readPptxForStudio(hugeMediaPptx);
      assert.equal(out.slides.length, 1);
      assert.equal(out.slides[0].title, '超大媒体无CRC');
      assert.match(out.slides[0].media ?? '', /^lim:/);
    } finally {
      (JSZip as any).loadAsync = origLoadAsync;
    }
  });
});

// ── P2-14: renderPdfPageJpegCrossPlatform timeout absorbs renderPromise rejection & checks isDestroyed ──

test('P2-14: renderPdfPageJpegCrossPlatform absorbs late renderPromise rejection on timeout and skips executeJavaScript if destroyed', async () => {
  await withTempDir('auro-p2-14-pdf-timeout-', async (dir) => {
    const pdfPath = path.join(dir, 'sample.pdf');
    await writeFile(pdfPath, buildMinimalPdfBuffer(1));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      // Subtest 1: timeout triggers destroy() which causes loadURL() to reject late -> zero unhandledRejection
      let execCalled = false;
      const hangingLoadRuntime: PdfImageElectronRuntime = {
        app: { isReady: () => true, whenReady: async () => {} },
        BrowserWindow: class HangingLoadWindow {
          private destroyed = false;
          private rejectLoad: ((err: Error) => void) | null = null;
          webContents = {
            executeJavaScript: async () => {
              execCalled = true;
              return '';
            },
          };
          loadFile() { return this.loadURL(); }
          loadURL(): Promise<void> {
            return new Promise((_resolve, reject) => {
              this.rejectLoad = reject;
            });
          }
          isDestroyed(): boolean {
            return this.destroyed;
          }
          destroy(): void {
            this.destroyed = true;
            // Reject asynchronously after timeoutPromise already settled
            setTimeout(() => {
              this.rejectLoad?.(new Error('ERR_ABORTED: window destroyed'));
            }, 5);
          }
        },
      };

      const res1 = await renderPdfPageJpegCrossPlatform(pdfPath, 1, {
        timeoutMs: 25,
        electronRuntime: hangingLoadRuntime,
      });
      assert.equal(res1, null);
      assert.equal(execCalled, false);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${String(unhandled[0])}`);

      // Subtest 2: window becomes destroyed right as loadURL resolves -> executeJavaScript is skipped
      let execCalled2 = false;
      const destroyedAfterLoadRuntime: PdfImageElectronRuntime = {
        app: { isReady: () => true, whenReady: async () => {} },
        BrowserWindow: class DestroyedAfterLoadWindow {
          private destroyed = false;
          webContents = {
            executeJavaScript: async () => {
              execCalled2 = true;
              return 'should-not-run';
            },
          };
          loadFile() { return this.loadURL(); }
          async loadURL(): Promise<void> {
            this.destroyed = true;
          }
          isDestroyed(): boolean {
            return this.destroyed;
          }
          destroy(): void {
            this.destroyed = true;
          }
        },
      };
      const res2 = await renderPdfPageJpegCrossPlatform(pdfPath, 1, {
        timeoutMs: 500,
        electronRuntime: destroyedAfterLoadRuntime,
      });
      assert.equal(res2, null);
      assert.equal(execCalled2, false, 'executeJavaScript must not be called on a destroyed window');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

// ── P2-5: NSIS $ escaping & release.yml tag-version validation ──

test('P2-5: package-win.mjs escapeNsisStr escapes $ to $$ and renderNsisScript preserves literal $ safely', async () => {
  const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
  const winPkgMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/package-win.mjs')).href)) as {
    escapeNsisStr: (value: string) => string;
    renderNsisScript: (opts: {
      productName: string;
      version: string;
      description: string;
      sourceDir: string;
      outputExe: string;
      installedFiles?: string[];
      installedDirs?: string[];
    }) => string;
  };

  assert.equal(winPkgMod.escapeNsisStr('a$b'), 'a$$b');
  assert.equal(winPkgMod.escapeNsisStr('$INSTDIR\\$TEMP'), '$$INSTDIR\\$$TEMP');
  assert.equal(winPkgMod.escapeNsisStr('price "$99"'), 'price $\\"$$99$\\"');

  const nsi = winPkgMod.renderNsisScript({
    productName: 'Auro',
    version: '0.1.1',
    description: 'Costs $0 — "$free"',
    sourceDir: '/tmp/build$dir/Auro-win32-x64',
    outputExe: '/tmp/out$dir/Auro-Setup.exe',
    installedFiles: ['file$1.dll'],
    installedDirs: ['dir$a'],
  });
  assert.match(nsi, /!define APP_DESC "Costs \$\$0 — \$\\"\$\$free\$\\""/);
  assert.match(nsi, /OutFile "\/tmp\/out\$\$dir\/Auro-Setup\.exe"/);
  assert.match(nsi, /File \/r "\/tmp\/build\$\$dir\/Auro-win32-x64\/\*"/);
  assert.match(nsi, /Delete "\$INSTDIR\\file\$\$1\.dll"/);
  assert.match(nsi, /RMDir \/r "\$INSTDIR\\dir\$\$a"/);
});

test('P2-5: .github/workflows/release.yml blocks tag builds when v* tag does not match package.json version', async () => {
  const workflowPath = path.join(REPO_ROOT, '.github/workflows/release.yml');
  const yaml = await readFile(workflowPath, 'utf8');
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };

  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /contents:\s*read/);
  assert.match(yaml, /Verify release tag matches package\.json version/);
  assert.match(yaml, /GITHUB_REF_NAME/);
  assert.match(yaml, /EXPECTED_TAG="v\$\{VERSION\}"/);

  // Extract the exact bash run block of the verification step and execute it against match, mismatch, and branch runs
  const stepMatch = yaml.match(
    /- name: Verify release tag matches package\.json version[\s\S]*?run: \|\n((?: {10}.*\n?)+)/,
  );
  assert.ok(stepMatch, 'must find bash run block in Verify release tag step');
  const bashScript = stepMatch[1]
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');

  // Matching tag exits 0
  const okOut = execFileSync('bash', ['-c', bashScript], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF_TYPE: 'tag',
      GITHUB_REF: `refs/tags/v${pkg.version}`,
      GITHUB_REF_NAME: `v${pkg.version}`,
    },
    encoding: 'utf8',
  });
  assert.match(okOut, new RegExp(`Verified release tag v${pkg.version.replace(/\./g, '\\.')}`));

  // Manual branch dispatch exits 0 without requiring a tag
  const branchOut = execFileSync('bash', ['-c', bashScript], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_NAME: 'main',
    },
    encoding: 'utf8',
  });
  assert.match(branchOut, /Manual branch build \(main\)/);

  // Mismatched tag exits non-zero and prints clear mismatch error
  assert.throws(
    () =>
      execFileSync('bash', ['-c', bashScript], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF: 'refs/tags/v99.99.99',
          GITHUB_REF_NAME: 'v99.99.99',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    (err: unknown) => {
      const stderr = String((err as { stderr?: unknown })?.stderr ?? '');
      return /Release tag mismatch/.test(stderr) && /v99\.99\.99/.test(stderr);
    },
  );
});
