import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  generateDeckCardsCohesive,
  normalizeScriptResponse,
  normalizeSlideCardsResponse,
} from './card-generator';
import { clearStorageCategory, getStorageOverview } from './data-manager';
import { DeckScriptService } from './deck-script-service';
import {
  clearDeckDeleted,
  deckDir,
  isDeckDeleted,
  listDecks,
  loadDeck,
  markDeckDeleted,
  saveDeck,
} from './deck-store';
import { ensureDeckSlideIds } from './deck-sync';
import { makeTiming } from './pace';
import { Pacer } from './pacer';
import { POLL_SCRIPT, PowerPointBridge } from './ppt-bridge';
import { PrepService } from './prep-service';
import {
  coachSettings,
  detectClaudeCli,
  invalidateCliDetectionCache,
  loadSettings,
  updateSettings,
} from './settings';
import { encodeWav, transcribe, TranscribeError } from './transcriber';
import type { Deck, DeckSlide, PptState, SlideCards, StudioChatMessage } from './types';

function makeCards(script: string, headline = '核心结论'): SlideCards {
  return {
    guidance: {
      headline,
      flow: ['先说结论', '补充证据'],
      keyFacts: ['数据 99%'],
      transition: '接着看下一页',
    },
    verbatim: { script },
  };
}

function buildMinimalPdf(pageCount: number): Buffer {
  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let offset = Buffer.byteLength(chunks[0], 'utf8');
  const pushObj = (id: number, body: string) => {
    offsets[id] = offset;
    const text = `${id} 0 obj\n${body}\nendobj\n`;
    chunks.push(text);
    offset += Buffer.byteLength(text, 'utf8');
  };
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  pushObj(2, `<< /Type /Pages /Count ${pageCount} /Kids [ ${kids} ] >>`);
  for (let i = 0; i < pageCount; i++) {
    pushObj(i + 3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>');
  }
  const xrefStart = offset;
  const totalObjs = pageCount + 3;
  let xref = `xref\n0 ${totalObjs}\n0000000000 65535 f \n`;
  for (let id = 1; id < totalObjs; id++) {
    xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(xref);
  return Buffer.from(chunks.join(''), 'utf8');
}

class FakeChildProcess extends EventEmitter {
  stderr = new EventEmitter() as EventEmitter & { setEncoding: (enc: string) => void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: Array<NodeJS.Signals | undefined> = [];

  constructor() {
    super();
    this.stderr.setEncoding = () => {};
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    return true;
  }
}

async function withTempDeckRoot<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-swarm-core-decks-'));
  const prev = process.env.DECK_TEST_ROOT;
  process.env.DECK_TEST_ROOT = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.DECK_TEST_ROOT;
    else process.env.DECK_TEST_ROOT = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

// ── P1-1: settings.ts ttsApiKey retention, keychain detection & async migration ──

test('P1-1: ttsApiKey survives session-only pruneKeyCaches and triggers cold-start safeStorage decrypt/migration', async () => {
  const runIsolated = async (
    available: boolean,
    fn: (ctx: {
      dir: string;
      settings: typeof import('./settings');
      spy: {
        isAsyncAvailableCalls: number;
        encryptCalls: number;
        decryptAsyncCalls: number;
        decryptSyncCalls: number;
        seedCiphertext: (plain: string) => string;
      };
    }) => Promise<void>,
  ) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-swarm-p1-1-'));
    const prevTestRoot = process.env.SETTINGS_TEST_ROOT;
    delete process.env.SETTINGS_TEST_ROOT;
    let seq = 0;
    const map = new Map<string, string>();
    const spy = {
      isAsyncAvailableCalls: 0,
      encryptCalls: 0,
      decryptAsyncCalls: 0,
      decryptSyncCalls: 0,
      seedCiphertext(plain: string): string {
        const b64 = Buffer.from(`tts#${++seq}:${plain}`, 'utf8').toString('base64');
        map.set(b64, plain);
        return b64;
      },
    };
    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const settingsPath = require.resolve('./settings');
    const prevCache = require.cache[settingsPath];
    delete require.cache[settingsPath];
    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          app: { getPath: () => dir },
          safeStorage: {
            isAsyncEncryptionAvailable: async () => {
              spy.isAsyncAvailableCalls += 1;
              return available;
            },
            encryptStringAsync: async (plain: string) => {
              spy.encryptCalls += 1;
              const buf = Buffer.from(`enc#${++seq}:${plain}`, 'utf8');
              map.set(buf.toString('base64'), plain);
              return buf;
            },
            decryptStringAsync: async (buf: Buffer) => {
              spy.decryptAsyncCalls += 1;
              const plain = map.get(buf.toString('base64'));
              if (plain === undefined) throw new Error('unknown ciphertext');
              return { result: plain, shouldReEncrypt: false };
            },
            decryptString: (buf: Buffer) => {
              spy.decryptSyncCalls += 1;
              const plain = map.get(buf.toString('base64'));
              if (plain === undefined) throw new Error('unknown ciphertext');
              return plain;
            },
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      const isolated = require('./settings') as typeof import('./settings');
      await fn({ dir, settings: isolated, spy });
    } finally {
      modAny._load = origLoad;
      if (prevCache) require.cache[settingsPath] = prevCache;
      else delete require.cache[settingsPath];
      if (prevTestRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
      else process.env.SETTINGS_TEST_ROOT = prevTestRoot;
      await rm(dir, { recursive: true, force: true });
    }
  };

  // Case 1: sessionOnly mode must retain ttsApiKey in memory and report hasSessionOnlyKeys=true
  await runIsolated(false, async ({ settings }) => {
    await settings.loadSettings();
    await settings.updateSettings({
      tts: {
        provider: 'openai',
        openaiBaseUrl: 'https://tts.example/v1',
        apiKey: 'fixture-k-tts-session-only-secret',
      },
    });
    assert.equal(settings.ttsKeyInfo().key, 'fixture-k-tts-session-only-secret');
    assert.equal(settings.settingsView().hasSessionOnlyKeys, true);
  });

  // Case 2: cold start with ONLY encrypted ttsApiKey probes safeStorage & decrypts async
  await runIsolated(true, async ({ dir, settings, spy }) => {
    const cipher = spy.seedCiphertext('fixture-k-tts-encrypted-cold');
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        tts: { provider: 'openai', openaiBaseUrl: 'https://tts.example/v1' },
        ttsApiKey: { encrypted: true, value: cipher },
      }),
      'utf8',
    );
    await settings.loadSettings();
    assert.ok(spy.isAsyncAvailableCalls >= 1);
    assert.equal(spy.decryptAsyncCalls, 1);
    assert.equal(spy.decryptSyncCalls, 0);
    assert.equal(settings.ttsKeyInfo().key, 'fixture-k-tts-encrypted-cold');
  });

  // Case 3: cold start with ONLY legacy plain ttsApiKey migrates it to safeStorage
  await runIsolated(true, async ({ dir, settings, spy }) => {
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        tts: { provider: 'openai', openaiBaseUrl: 'https://tts.example/v1' },
        ttsApiKey: { encrypted: false, value: 'fixture-k-tts-plain-legacy' },
      }),
      'utf8',
    );
    await settings.loadSettings();
    assert.ok(spy.encryptCalls >= 1);
    assert.equal(settings.ttsKeyInfo().key, 'fixture-k-tts-plain-legacy');
    const saved = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as {
      ttsApiKey?: { encrypted?: boolean; value?: string };
    };
    assert.equal(saved.ttsApiKey?.encrypted, true);
    assert.notEqual(saved.ttsApiKey?.value, 'fixture-k-tts-plain-legacy');
  });
});

// ── P1-2: PrepService.reread() & sync() guard Studio decks & avoid self-copy ──

test('P1-2: Studio-linked deck is guarded in sync() and reread() (preserves hidden slides, notes & slides.pdf)', async () => {
  await withTempDeckRoot(async () => {
    const deckId = 'ab12cd34ef56';
    const pdfPath = path.join(deckDir(deckId), 'slides.pdf');
    await mkdir(deckDir(deckId), { recursive: true });
    const pdfBytes = buildMinimalPdf(1); // Only 1 exported page because slide 2 is hidden!
    await writeFile(pdfPath, pdfBytes);

    const slides: DeckSlide[] = [
      {
        index: 1,
        title: 'Studio 封面',
        text: '这是来自创作坊的正文内容',
        notes: 'STUDIO_ORIGINAL_NOTES',
        hidden: false,
        cards: makeCards('原始第一页讲稿'),
        status: 'done',
      },
      {
        index: 2,
        title: '隐藏备用页',
        text: '这一页被跳过隐藏',
        notes: 'HIDDEN_NOTES',
        hidden: true,
        cards: makeCards('隐藏页讲稿'),
        status: 'done',
      },
    ];
    ensureDeckSlideIds(slides);
    const deck: Deck = {
      id: deckId,
      name: '创作坊同步文稿',
      sourcePath: pdfPath,
      model: 'test-model',
      updatedAt: new Date().toISOString(),
      pdf: { fileUri: 'files/mock-studio-pdf', uploadedAt: Date.now() },
      slides,
      studio: {
        studioId: 'studio-p1-2',
        htmlPath: '/tmp/studio-p1-2/deck/index.html',
        slideIds: ['sl-1', 'sl-2'],
        syncedAt: new Date().toISOString(),
      },
    };
    await saveDeck(deck, { allowCreate: true });

    let generatorCalls = 0;
    const prep = new PrepService({
      slideCardsGenerator: async () => {
        generatorCalls += 1;
        return makeCards('重写后的 Studio 第一页讲稿');
      },
    });
    await prep.openDeck(deckId);

    // sync() must return safely with info notice and keep hidden slide + notes intact
    await prep.sync(true);
    assert.equal(prep.deck?.slides.length, 2);
    assert.equal(prep.deck?.slides[1].hidden, true);
    assert.equal(prep.deck?.slides[0].notes, 'STUDIO_ORIGINAL_NOTES');
    assert.match(prep.state().notice?.text ?? '', /PPT 创作坊/);

    // regenerateSlide() invokes reread(); must NOT throw page-count mismatch or self-copy truncate slides.pdf
    await prep.regenerateSlide(1, '更精炼');
    assert.equal(generatorCalls, 1);
    assert.equal(prep.deck?.slides[0].cards?.verbatim.script, '重写后的 Studio 第一页讲稿');
    assert.equal(prep.deck?.slides[0].notes, 'STUDIO_ORIGINAL_NOTES');
    assert.equal(prep.deck?.slides.length, 2);
    const afterPdf = await readFile(pdfPath);
    assert.deepEqual(afterPdf, pdfBytes, 'slides.pdf must remain completely intact (never self-truncated)');
  });
});

// ── P1-3: PrepService.generate() PDF vs PPTX vision routing & monotonic progress ──

test('P1-3: OpenAI vision mode skips per-slide vision for text PDFs with media hash, keeps it for PPTX media slides, and emits monotonic progress', async () => {
  await withTempDeckRoot(async (dir) => {
    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrepCache = require.cache[prepPath];
    delete require.cache[prepPath];

    const cohesiveCalls: Array<{ part: string; indices: number[] }> = [];
    const realCardGen = require('./card-generator') as typeof import('./card-generator');
    const realSettings = require('./settings') as typeof import('./settings');
    const realLlm = require('./llm') as typeof import('./llm');

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './llm') {
        return { ...realLlm, usesCloudPdfUpload: () => false };
      }
      if (request === './settings') {
        return {
          ...realSettings,
          activeCardModel: () => 'gpt-4o-test',
          currentSettings: () => ({ ...realSettings.currentSettings(), concurrency: 2 }),
          llmSettings: () => ({ ...realSettings.llmSettings(), provider: 'openai', vision: true }),
          paceSettings: () => ({ ...realSettings.paceSettings(), speechRate: 240 }),
        };
      }
      if (request === './card-generator') {
        return {
          ...realCardGen,
          generateTrims: async () => new Map(),
          polishExternalDeckCards: async () => new Map(),
          generateDeckCardsCohesive: async (params: {
            targetSlides: DeckSlide[];
            part: 'cards' | 'script';
            onProgress?: (done: number) => void;
            onBatchComplete?: (cards: Map<number, SlideCards>) => Promise<void>;
          }) => {
            cohesiveCalls.push({
              part: params.part,
              indices: params.targetSlides.map((s) => s.index),
            });
            const map = new Map<number, SlideCards>();
            let done = 0;
            for (const s of params.targetSlides) {
              done += 1;
              map.set(s.index, makeCards(`连贯生成-${params.part}-P${s.index}`));
              params.onProgress?.(done);
            }
            await params.onBatchComplete?.(map);
            return { cardsBySlideNumber: map, missingSlides: [] };
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService: IsolatedPrepService } = require('./prep-service') as typeof import('./prep-service');

      // Subtest A: Text PDF where every page has `media` page hash -> 0 per-slide vision calls, 1 cohesive pass
      let pdfPerSlideCalls = 0;
      const pdfPrep = new IsolatedPrepService({
        slideCardsGenerator: async (_d, slide) => {
          pdfPerSlideCalls += 1;
          return makeCards(`单页视觉-P${slide.index}`);
        },
      });
      const pdfDeckId = '112233445566';
      await mkdir(deckDir(pdfDeckId), { recursive: true });
      await writeFile(path.join(deckDir(pdfDeckId), 'slides.pdf'), buildMinimalPdf(3));
      const pdfSlides: DeckSlide[] = [1, 2, 3].map((index) => ({
        index,
        title: `PDF 第 ${index} 页`,
        text: `这一页包含非常充分的正文内容，足以直接理解页面观点与关键数据指标，编号 ${index}。`,
        notes: '',
        hidden: false,
        media: `pdf-hash-${index}`,
        status: 'pending',
      }));
      ensureDeckSlideIds(pdfSlides);
      await saveDeck(
        {
          id: pdfDeckId,
          name: 'report.pdf',
          sourcePath: path.join(dir, 'report.pdf'),
          model: 'gpt-4o-test',
          updatedAt: new Date().toISOString(),
          slides: pdfSlides,
        },
        { allowCreate: true },
      );
      await pdfPrep.openDeck(pdfDeckId);
      await pdfPrep.generateDeckScripts({ mode: 'all', preserveEdited: false });
      assert.equal(pdfPerSlideCalls, 0, 'Text PDF pages with media hash must NOT trigger per-slide vision extraction');
      assert.equal(cohesiveCalls.length, 1);
      assert.equal(cohesiveCalls[0].part, 'cards');
      assert.deepEqual(cohesiveCalls[0].indices, [1, 2, 3]);

      // Subtest B: PPTX where slides 1 & 2 have embedded charts/images (`media`) and slide 3 is text-only
      cohesiveCalls.length = 0;
      const pptxPerSlideIndices: number[] = [];
      const pptxPrep = new IsolatedPrepService({
        slideCardsGenerator: async (_d, slide) => {
          pptxPerSlideIndices.push(slide.index);
          return makeCards(`视觉提取-P${slide.index}`);
        },
      });
      const progressEvents: Array<{ done: number; total: number }> = [];
      pptxPrep.on('changed', (st) => {
        if (st.progress?.stage === 'generating') {
          progressEvents.push({ done: st.progress.done, total: st.progress.total });
        }
      });
      const pptxDeckId = '665544332211';
      await mkdir(deckDir(pptxDeckId), { recursive: true });
      await writeFile(path.join(deckDir(pptxDeckId), 'slides.pdf'), buildMinimalPdf(3));
      const pptxSlides: DeckSlide[] = [
        {
          index: 1,
          title: '架构图页',
          text: '这一页有超过二十五个字的标题与正文说明，同时包含核心系统架构图表。',
          notes: '',
          hidden: false,
          media: 'pptx-chart-1',
          status: 'pending',
        },
        {
          index: 2,
          title: '增长曲线页',
          text: '这一页也有超过二十五个字的说明文字，并且页面内嵌了营收折线图表。',
          notes: '',
          hidden: false,
          media: 'pptx-chart-2',
          status: 'pending',
        },
        {
          index: 3,
          title: '纯文字结论页',
          text: '这一页只有清晰的文字结论，没有任何内嵌图片或图表，走纯文本连贯生成。',
          notes: '',
          hidden: false,
          media: '',
          status: 'pending',
        },
      ];
      ensureDeckSlideIds(pptxSlides);
      await saveDeck(
        {
          id: pptxDeckId,
          name: 'deck.pptx',
          sourcePath: path.join(dir, 'deck.pptx'),
          model: 'gpt-4o-test',
          updatedAt: new Date().toISOString(),
          slides: pptxSlides,
        },
        { allowCreate: true },
      );
      await pptxPrep.openDeck(pptxDeckId);
      await pptxPrep.generateDeckScripts({ mode: 'all', preserveEdited: false });

      assert.deepEqual(
        [...pptxPerSlideIndices].sort((a, b) => a - b),
        [1, 2],
        'PPTX slides with s.media must still receive per-slide vision extraction',
      );
      assert.equal(cohesiveCalls.length, 2, 'Stage 2 text cohesive + Stage 3 whole-deck script polish');
      assert.deepEqual(cohesiveCalls[0], { part: 'cards', indices: [3] });
      assert.deepEqual(cohesiveCalls[1], { part: 'script', indices: [1, 2, 3] });

      // Progress denominator must be imageOnlySlides.length + slides.length = 2 + 3 = 5, and strictly non-decreasing
      const multiStageEvents = progressEvents.filter((e) => e.total === 5);
      assert.ok(multiStageEvents.length >= 3, 'Expected multi-stage progress with total = imageOnly + slides (5)');
      for (let i = 1; i < multiStageEvents.length; i++) {
        assert.ok(
          multiStageEvents[i].done >= multiStageEvents[i - 1].done,
          `Progress must never regress: ${multiStageEvents[i - 1].done} -> ${multiStageEvents[i].done}`,
        );
        assert.ok(multiStageEvents[i].done <= multiStageEvents[i].total);
      }
      assert.equal(multiStageEvents.at(-1)?.done, 5);
    } finally {
      modAny._load = origLoad;
      if (prevPrepCache) require.cache[prepPath] = prevPrepCache;
      else delete require.cache[prepPath];
    }
  });
});

// ── P1-4: deck-store tombstone + PrepService concurrent write guards & sync edit preservation ──

test('P1-4: deck tombstone prevents deleted-deck resurrection and sync() blocks metadata writes while preserving concurrent updateCards', async () => {
  await withTempDeckRoot(async (dir) => {
    const id = 'deadbeef1234';
    const deck: Deck = {
      id,
      name: 'tombstone.pdf',
      sourcePath: path.join(dir, 'tombstone.pdf'),
      model: 'm',
      updatedAt: '',
      slides: [{ id: 's1', index: 1, title: 'T1', text: 'body', notes: '', hidden: false, status: 'done', cards: makeCards('v1') }],
    };
    await saveDeck(deck, { allowCreate: true });
    assert.ok(await loadDeck(id));

    markDeckDeleted(id);
    assert.equal(isDeckDeleted(id), true);
    assert.equal(await loadDeck(id), null);
    assert.equal((await listDecks()).some((d) => d.id === id), false);
    await assert.rejects(() => saveDeck(deck), /deleted/i);

    // Explicit allowCreate clears tombstone (re-import)
    await saveDeck(deck, { allowCreate: true });
    assert.equal(isDeckDeleted(id), false);
    assert.ok(await loadDeck(id));
    clearDeckDeleted(id);

    // PrepService.deleteDeck detaches this.deck & tombstones BEFORE trashItem finishes
    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const storePath = require.resolve('./deck-store');
    const prepPath = require.resolve('./prep-service');
    const prevStore = require.cache[storePath];
    const prevPrep = require.cache[prepPath];
    delete require.cache[storePath];
    delete require.cache[prepPath];

    let releaseTrash!: () => void;
    const trashStarted = new Promise<void>((resolve) => {
      modAny._load = function (request: string, parent: unknown, isMain: boolean) {
        if (request === 'electron') {
          return {
            app: { getPath: () => dir },
            shell: {
              trashItem: async (target: string) => {
                resolve();
                await new Promise<void>((r) => {
                  releaseTrash = r;
                });
                await rm(target, { recursive: true, force: true });
              },
            },
          };
        }
        return origLoad.call(this, request, parent, isMain);
      };
    });

    try {
      const isoStore = require('./deck-store') as typeof import('./deck-store');
      const { PrepService: IsoPrep } = require('./prep-service') as typeof import('./prep-service');
      const d2Id = 'cafebabe5678';
      const d2: Deck = {
        id: d2Id,
        name: 'del-race.pdf',
        sourcePath: path.join(dir, 'del-race.pdf'),
        model: 'm',
        updatedAt: '',
        slides: [{ id: 's1', index: 1, title: 'T1', text: 'body', notes: '', hidden: false, status: 'done', cards: makeCards('v1') }],
      };
      await isoStore.saveDeck(d2, { allowCreate: true });
      const prep = new IsoPrep();
      await prep.openDeck(d2Id);

      const delPromise = prep.deleteDeck(d2Id);
      await trashStarted;

      // During in-flight trashItem: deck is already detached & tombstoned, late saveDeck rejects!
      assert.equal(prep.deck, null);
      assert.equal(isoStore.isDeckDeleted(d2Id), true);
      await assert.rejects(() => isoStore.saveDeck(d2), /deleted/i);

      releaseTrash();
      assert.equal(await delPromise, true);
      assert.equal(existsSync(isoStore.deckDir(d2Id)), false, 'deleted deck folder must not be resurrected');
    } finally {
      modAny._load = origLoad;
      if (prevStore) require.cache[storePath] = prevStore;
      else delete require.cache[storePath];
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }

    // Sync concurrency: block setBrief/setTrim while sync is reading, and preserve concurrent updateCards via syncStartEditVersions
    const syncId = 'fedcba987654';
    const srcPdf = path.join(dir, 'sync-src.pdf');
    await writeFile(srcPdf, buildMinimalPdf(2));
    const syncSlides: DeckSlide[] = [
      { id: 's1', sid: 256, index: 1, title: '第一页架构', text: '旧正文第一页', notes: '', hidden: false, status: 'done', cards: makeCards('旧一页') },
      { id: 's2', sid: 257, index: 2, title: '第二页数据', text: '旧正文第二页', notes: '', hidden: false, status: 'done', cards: makeCards('旧二页') },
    ];
    await saveDeck(
      {
        id: syncId,
        name: 'sync-src.pdf',
        sourcePath: srcPdf,
        model: 'm',
        updatedAt: '',
        slides: syncSlides,
        brief: { background: 'ORIGINAL_BG', notes: '', files: [] },
      },
      { allowCreate: true },
    );

    const modAny2 = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad2 = modAny2._load;
    const prevPrep2 = require.cache[prepPath];
    delete require.cache[prepPath];

    let inSync = false;
    let pausedOnce = false;
    let releaseRead!: () => void;
    const readPaused = new Promise<void>((resolve) => {
      const realPdfSlides = require('./pdf-slides') as typeof import('./pdf-slides');
      const realLlm = require('./llm') as typeof import('./llm');
      const realCardGen = require('./card-generator') as typeof import('./card-generator');
      modAny2._load = function (request: string, parent: unknown, isMain: boolean) {
        if (request === './pdf-slides') {
          return {
            ...realPdfSlides,
            readPdfSlides: async () => {
              if (!inSync) {
                return [
                  { sid: 256, index: 1, title: '第一页架构', text: '旧正文第一页', notes: '', hidden: false, media: 'm0' },
                  { sid: 257, index: 2, title: '第二页数据', text: '旧正文第二页', notes: '', hidden: false, media: 'm0' },
                ];
              }
              if (!pausedOnce) {
                pausedOnce = true;
                resolve();
                await new Promise<void>((r) => {
                  releaseRead = r;
                });
              }
              return [
                { sid: 256, index: 1, title: '第一页架构', text: '旧正文第一页（已更新）', notes: '', hidden: false, media: 'm1' },
                { sid: 257, index: 2, title: '第二页数据', text: '旧正文第二页（已更新）', notes: '', hidden: false, media: 'm2' },
              ];
            },
          };
        }
        if (request === './llm') {
          return { ...realLlm, usesCloudPdfUpload: () => false };
        }
        if (request === './card-generator') {
          return {
            ...realCardGen,
            generateTrims: async () => new Map(),
          };
        }
        return origLoad2.call(this, request, parent, isMain);
      };
    });

    try {
      const { PrepService: SyncPrep } = require('./prep-service') as typeof import('./prep-service');
      const generatedIndices: number[] = [];
      const prep = new SyncPrep({
        slideCardsGenerator: async (_d, slide) => {
          generatedIndices.push(slide.index);
          return makeCards(`AI重生成-P${slide.index}`);
        },
      });
      await prep.openDeck(syncId);
      inSync = true;
      const syncPromise = prep.sync(false);
      await readPaused;

      // Metadata mutators blocked during sync
      await prep.setBrief({ background: 'STALE_OVERWRITE', notes: '', files: [] });
      await prep.setTrim(1, { priority: 'optional', brief: 'skip' });
      assert.equal(prep.deck?.brief?.background, 'ORIGINAL_BG');
      assert.equal(prep.deck?.slides[0].trim, undefined);

      // Concurrent manual card edit during sync is preserved via syncStartEditVersions
      await prep.updateCards(1, makeCards('用户手改第一页'));

      releaseRead();
      await syncPromise;

      assert.equal(prep.deck?.slides[0].cards?.verbatim.script, '用户手改第一页');
      assert.equal(prep.deck?.slides[1].cards?.verbatim.script, 'AI重生成-P2');
      assert.deepEqual(generatedIndices, [2], 'Concurrently edited slide 1 must not be overwritten by sync redo');
    } finally {
      modAny2._load = origLoad2;
      if (prevPrep2) require.cache[prepPath] = prevPrep2;
      else delete require.cache[prepPath];
    }
  });
});

// ── P1-5 & P2-3: DeckScriptService stop() non-latching, busy guards, and all-failed attachments ──

test('P1-5 & P2-3: stop() does not latch when idle, busy guards protect activeTurn, and all-failed attachments abort cleanly with warning', async () => {
  await withTempDeckRoot(async (dir) => {
    const deckId = '123456abcdef';
    const slides: DeckSlide[] = [
      { id: 's1', index: 1, title: '首页', text: '正文', notes: '', hidden: false, status: 'done', cards: makeCards('原始稿') },
    ];
    await saveDeck(
      {
        id: deckId,
        name: 'script-chat.pptx',
        sourcePath: path.join(dir, 'script-chat.pptx'),
        model: 'm',
        updatedAt: '',
        slides,
        timing: makeTiming(slides, 120, 0),
      },
      { allowCreate: true },
    );

    const prep = new PrepService({
      slideCardsGenerator: async () => makeCards('重写稿'),
    });
    await prep.openDeck(deckId);

    let agentRuns = 0;
    let releaseAgent: (() => void) | null = null;
    let agentRunningGate: Promise<void> | null = null;
    let notifyAgentStarted: (() => void) | null = null;

    const svc = new DeckScriptService(prep, {
      agentRunner: async (params): Promise<StudioChatMessage> => {
        agentRuns += 1;
        const turn: StudioChatMessage = {
          id: `turn-${agentRuns}`,
          role: 'assistant',
          text: '正在流式生成中…',
          createdAt: new Date().toISOString(),
          streaming: true,
          kind: 'chat',
          runStatus: 'running',
        };
        params.onTurnUpdate?.(turn);
        notifyAgentStarted?.();
        if (agentRunningGate) {
          await agentRunningGate;
        }
        return {
          id: `msg-${agentRuns}`,
          role: 'assistant',
          kind: 'chat',
          text: `完成第 ${agentRuns} 轮`,
          createdAt: new Date().toISOString(),
        };
      },
    });

    // P1-5a: calling stop() while idle must NOT latch stopRequested and break subsequent interject()
    svc.stop();
    await svc.interject({ text: '请帮我润色首页讲稿' });
    assert.equal(agentRuns, 1, 'interject() after idle stop() must still run');

    // P1-5b: while sendChat is actively running, rewriteSlideCards and generateDeckScripts must bail early without clobbering activeTurn
    let startedResolve!: () => void;
    const startedPromise = new Promise<void>((r) => {
      startedResolve = r;
    });
    notifyAgentStarted = startedResolve;
    agentRunningGate = new Promise<void>((r) => {
      releaseAgent = r;
    });

    const chatPromise = svc.sendChat({ prompt: '深度打磨全篇' });
    await startedPromise;
    assert.equal((await svc.getState()).activeTurn?.id, 'turn-2');

    const rwOk = await svc.rewriteSlideCards(0, 'shorten');
    const genRes = await svc.generateDeckScripts({ mode: 'all' });
    assert.equal(rwOk, false);
    assert.equal(genRes.generated, 0);
    assert.equal(
      (await svc.getState()).activeTurn?.id,
      'turn-2',
      'Busy rewriteSlideCards/generateDeckScripts must NOT clobber live sendChat activeTurn',
    );

    // P1-5c: stop() during active run resets stopRequested in finally so later interject() works
    svc.stop();
    releaseAgent!();
    notifyAgentStarted = null;
    agentRunningGate = null;
    await chatPromise;

    await svc.interject({ text: '停止后的新一轮追问' });
    assert.equal(agentRuns, 3, 'stopRequested must clear in finally so post-stop interject() works');

    // P2-3: all-failed attachments with empty prompt must warn and NOT call agentRunner or push "已附上 "
    const runsBefore = agentRuns;
    const msgCountBefore = (await svc.getState()).messages.length;
    await svc.sendChat({
      prompt: '',
      attachments: [
        { id: 'img-bad', kind: 'image', name: 'vector.svg', filePath: path.join(dir, 'vector.svg') },
        { id: 'doc-missing', kind: 'doc', name: 'gone.txt', filePath: path.join(dir, 'gone.txt') },
      ],
    });
    assert.equal(agentRuns, runsBefore, 'All-failed attachments must NOT invoke agentRunner');
    assert.equal((await svc.getState()).messages.length, msgCountBefore);
    assert.equal(prep.state().notice?.kind, 'warning');
    assert.match(prep.state().notice?.text ?? '', /以下附件未能附带/);
  });
});

// ── P1-6, P2-2 & P2-5: StagePlayer crash auto-close, isSafeDeckId, display-added & pre-ready reuse ──

test('P1-6, P2-2 & P2-5: StagePlayer closes on render-process-gone, accepts safe non-hex deck IDs, tracks display-added & avoids premature show before ready-to-show', async () => {
  await withTempDeckRoot(async (dir) => {
    const createdWindows: Array<{
      webContents: EventEmitter & { sent: Array<{ ch: string; payload: unknown }> };
      emit: (ev: string, ...args: unknown[]) => boolean;
      showCount: number;
      boundsHistory: Array<{ x: number; y: number; width: number; height: number }>;
      destroyed: boolean;
    }> = [];

    class FakeWindow extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        sent: [] as Array<{ ch: string; payload: unknown }>,
        send(ch: string, payload: unknown) {
          this.sent.push({ ch, payload });
        },
        focus() {},
      });
      destroyed = false;
      simpleFs = false;
      showCount = 0;
      boundsHistory: Array<{ x: number; y: number; width: number; height: number }> = [];

      constructor(opts: { x: number; y: number; width: number; height: number }) {
        super();
        this.boundsHistory.push({ x: opts.x, y: opts.y, width: opts.width, height: opts.height });
        createdWindows.push(this);
      }
      isDestroyed() {
        return this.destroyed;
      }
      setTitle() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      isSimpleFullScreen() {
        return this.simpleFs;
      }
      setSimpleFullScreen(v: boolean) {
        this.simpleFs = v;
      }
      setBounds(b: { x: number; y: number; width: number; height: number }) {
        this.boundsHistory.push(b);
      }
      show() {
        this.showCount += 1;
      }
      focus() {}
      loadFile() {
        return Promise.resolve();
      }
      loadURL() {
        return Promise.resolve();
      }
      close() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.emit('closed');
      }
      destroy() {
        this.close();
      }
    }

    const screenEmitter = new EventEmitter();
    const display1 = { id: 101, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true };
    const display2 = { id: 202, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false };
    let displays = [display1];

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const stagePath = require.resolve('./stage');
    const displaysPath = require.resolve('./displays');
    const prevStage = require.cache[stagePath];
    const prevDisplays = require.cache[displaysPath];
    delete require.cache[stagePath];
    delete require.cache[displaysPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          BrowserWindow: FakeWindow,
          screen: Object.assign(screenEmitter, {
            getAllDisplays: () => displays,
            getPrimaryDisplay: () => display1,
            getDisplayMatching: () => display1,
          }),
          app: { getPath: () => dir },
        };
      }
      if (request === './displays') {
        return {
          findInternalDisplay: () => display1,
          isAnyDisplayMirrored: async () => false,
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { StagePlayer, cachedDeckPdfPath, syncedStageHtmlPath } = require('./stage') as typeof import('./stage');

      // P2-2: safe non-hex deck ID accepted, path traversal rejected
      const safeId = 'studio-deck_01';
      await mkdir(path.join(deckDir(safeId), 'synced-stage'), { recursive: true });
      await writeFile(path.join(deckDir(safeId), 'slides.pdf'), buildMinimalPdf(1));
      await writeFile(path.join(deckDir(safeId), 'synced-stage', 'index.html'), '<html/>');
      assert.ok(cachedDeckPdfPath({ id: safeId } as Deck));
      assert.ok(syncedStageHtmlPath({ id: safeId } as Deck));
      assert.equal(cachedDeckPdfPath({ id: '../escape' } as Deck), null);
      assert.equal(syncedStageHtmlPath({ id: '../escape' } as Deck), null);

      const stage = new StagePlayer({ preload: '/tmp/preload.js' });
      await stage.startStudioHtml({ studioId: 's1', htmlPath: '/tmp/a.html', name: 'A', total: 4, fromSlide: 1 });
      assert.equal(createdWindows.length, 1);
      assert.equal(screenEmitter.listenerCount('display-added'), 1, 'Must subscribe to display-added');

      // P2-5: second start BEFORE ready-to-show while display2 is connected must NOT show prematurely,
      // and ready-to-show must use latest display2 bounds (not stale display1 closure)
      displays = [display1, display2];
      await stage.startStudioHtml({ studioId: 's2', htmlPath: '/tmp/b.html', name: 'B', total: 6, fromSlide: 2 });
      assert.equal(createdWindows[0].showCount, 0, 'Must not call show() before ready-to-show');

      createdWindows[0].emit('ready-to-show');
      assert.equal(createdWindows[0].showCount, 1);
      assert.deepEqual(createdWindows[0].boundsHistory.at(-1), display2.bounds);

      // P1-6: render-process-gone must auto-close stage window and clean up display-added listener
      let closedEvents = 0;
      stage.on('closed', () => {
        closedEvents += 1;
      });
      createdWindows[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
      assert.equal(stage.active, false);
      assert.equal(closedEvents, 1);
      assert.equal(screenEmitter.listenerCount('display-added'), 0, 'display-added listener must be removed on close');
    } finally {
      modAny._load = origLoad;
      if (prevStage) require.cache[stagePath] = prevStage;
      else delete require.cache[stagePath];
      if (prevDisplays) require.cache[displaysPath] = prevDisplays;
      else delete require.cache[displaysPath];
    }
  });
});

// ── P1-7: PowerPointBridge watchdog + stop() SIGKILL escalation & POLL_SCRIPT guards ──

test('P1-7: PowerPointBridge immediately SIGKILLs watchdog-terminating osascript on stop() and fixes POLL_SCRIPT', async () => {
  // POLL_SCRIPT assertions
  assert.match(POLL_SCRIPT, /set showPres to presentation of slide show window 1/);
  assert.match(POLL_SCRIPT, /set docPres to presentation of document window 1/);
  assert.match(POLL_SCRIPT, /set slideIdx to slide index of slide of slide show view of slide show window 1[\s\S]*on error[\s\S]*set slideIdx to totalSlides/);
  assert.match(POLL_SCRIPT, /set slideIdx to slide index of slide range of selection of document window 1[\s\S]*on error[\s\S]*set slideIdx to 1/);

  // Watchdog + immediate stop() before killEscalationMs must STILL send SIGKILL to hung proc
  const spawned: FakeChildProcess[] = [];
  const bridge = new PowerPointBridge({
    hasPowerPoint: async () => true,
    spawnProcess: () => {
      const p = new FakeChildProcess();
      spawned.push(p);
      return p as unknown as ChildProcess;
    },
    watchdogTimeoutMs: 35,
    killEscalationMs: 10_000,
    restartDelayMs: 5_000,
  });

  bridge.start();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].kills, ['SIGTERM'], 'watchdog sends SIGTERM first');

  // Calling stop() while proc is hung ignoring SIGTERM must escalate to SIGKILL immediately
  bridge.stop();
  assert.deepEqual(spawned[0].kills, ['SIGTERM', 'SIGKILL']);
});

// ── P1-8: data-manager partial meetingAudio cleanup & busy guards + Pacer.boundDeckId ──

test('P1-8: data-manager strips session.json per completed dir on partial failure, guards customStyles & appCache, and Pacer exposes boundDeckId', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'auro-swarm-p1-8-'));
  try {
    const roots = {
      userData: root,
      ttsCache: path.join(root, 'tts-cache'),
      exportDir: path.join(root, 'exports'),
      decks: path.join(root, 'decks'),
      meetings: path.join(root, 'meetings'),
      studio: path.join(root, 'studio'),
      wikis: path.join(root, 'wikis'),
      customStyles: path.join(root, 'custom-styles'),
    };
    const m1 = path.join(roots.meetings, 'm1');
    const m2 = path.join(roots.meetings, 'm2');
    const style1 = path.join(roots.customStyles, 'style-1');
    await mkdir(m1, { recursive: true });
    await mkdir(m2, { recursive: true });
    await mkdir(roots.exportDir, { recursive: true });
    await mkdir(roots.ttsCache, { recursive: true });
    await mkdir(style1, { recursive: true });

    await writeFile(path.join(m1, 'audio.m4a'), Buffer.alloc(64, 1));
    await writeFile(path.join(m1, 'session.json'), JSON.stringify({ id: 'm1', hasAudio: true, audioFileName: 'audio.m4a' }));
    await writeFile(path.join(m2, 'audio.m4a'), Buffer.alloc(64, 2));
    await writeFile(path.join(m2, 'session.json'), JSON.stringify({ id: 'm2', hasAudio: true, audioFileName: 'audio.m4a' }));
    await writeFile(path.join(roots.exportDir, 'tmp.pdf'), Buffer.alloc(32, 3));
    await writeFile(path.join(roots.ttsCache, 'clip.wav'), Buffer.alloc(32, 4));
    await writeFile(path.join(style1, 'style.json'), '{}');

    // Partial meetingAudio failure: m1 succeeds, m2 fails
    let onMeetingsChangedCalls = 0;
    await assert.rejects(
      () =>
        clearStorageCategory('meetingAudio', {
          roots,
          trashItem: async (p) => {
            if (p.includes(`${path.sep}m2${path.sep}`)) throw new Error('disk busy on m2');
            await rm(p, { force: true });
          },
          hooks: {
            onMeetingsChanged: () => {
              onMeetingsChangedCalls += 1;
            },
          },
        }),
      /disk busy on m2/,
    );
    const m1Session = JSON.parse(await readFile(path.join(m1, 'session.json'), 'utf8')) as { hasAudio: boolean };
    const m2Session = JSON.parse(await readFile(path.join(m2, 'session.json'), 'utf8')) as { hasAudio: boolean };
    assert.equal(m1Session.hasAudio, false, 'Completed dir m1 must have session.json stripped despite m2 error');
    assert.equal(m2Session.hasAudio, true, 'Failed dir m2 must keep hasAudio=true');
    assert.equal(onMeetingsChangedCalls, 1, 'onMeetingsChanged must run in finally whenever removed > 0');

    // Busy guards on overview & cleanup
    const overview = await getStorageOverview({
      roots,
      getHttpCacheSize: async () => 128,
      guards: { studioBusy: () => true, decksBusy: () => true },
    });
    assert.ok(overview.categories.find((c) => c.id === 'customStyles')?.blockedReason);
    assert.ok(overview.categories.find((c) => c.id === 'appCache')?.blockedReason);

    await assert.rejects(
      () => clearStorageCategory('customStyles', { roots, guards: { studioBusy: () => true } }),
      /PPT 创作坊/,
    );
    assert.equal(existsSync(style1), true);

    await assert.rejects(
      () =>
        clearStorageCategory('appCache', {
          roots,
          guards: { decksBusy: () => true },
          getHttpCacheSize: async () => 0,
          clearHttpCache: async () => {},
        }),
      /导出缓存/,
    );
    assert.equal(existsSync(path.join(roots.exportDir, 'tmp.pdf')), true);

    // allCaches while decksBusy clears ttsCache/httpCache while preserving exportDir
    await clearStorageCategory('allCaches', {
      roots,
      guards: { decksBusy: () => true },
      getHttpCacheSize: async () => 16,
      clearHttpCache: async () => {},
    });
    assert.equal(existsSync(path.join(roots.ttsCache, 'clip.wav')), false);
    assert.equal(existsSync(path.join(roots.exportDir, 'tmp.pdf')), true, 'exportDir must be preserved when decksBusy');

    // Pacer boundDeckId + forget()
    const slideList: DeckSlide[] = [{ id: 's1', index: 1, title: 'S1', text: 'text', notes: '', hidden: false, status: 'done' }];
    const deck: Deck = {
      id: 'pace-deck-1',
      name: 'demo.pptx',
      sourcePath: '/tmp/demo.pptx',
      model: 'm',
      updatedAt: '',
      slides: slideList,
      timing: makeTiming(slideList, 120, 0),
    };
    const ppt: PptState = { kind: 'edit', slide: 1, total: 1, name: 'demo.pptx', path: '/tmp/demo.pptx' };
    const pacer = new Pacer(() => ({ ppt, deck }));
    pacer.sync();
    assert.equal(pacer.boundDeckId, 'pace-deck-1');
    pacer.forget('pace-deck-1');
    assert.equal(pacer.boundDeckId, null);
    await pacer.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── P1-25: PrepService.updateCards & setTrim expectedDeckId guard ──

test('P1-25: PrepService.updateCards and setTrim reject mismatched expectedDeckId and persist matching deckId', async () => {
  await withTempDeckRoot(async (dir) => {
    const deckId = 'aabbccddeeff';
    const slides: DeckSlide[] = [
      { id: 's1', index: 1, title: 'S1', text: 'text', notes: '', hidden: false, status: 'done', cards: makeCards('初始稿') },
    ];
    await saveDeck(
      {
        id: deckId,
        name: 'guard.pptx',
        sourcePath: path.join(dir, 'guard.pptx'),
        model: 'm',
        updatedAt: '',
        slides,
      },
      { allowCreate: true },
    );

    const prep = new PrepService();
    await prep.openDeck(deckId);

    // Mismatched expectedDeckId must safely no-op
    await prep.updateCards(1, makeCards('错串稿'), 'other-deck-id');
    await prep.setTrim(1, { priority: 'optional', brief: '错串略讲' }, 'other-deck-id');
    assert.equal(prep.deck?.slides[0].cards?.verbatim.script, '初始稿');
    assert.equal(prep.deck?.slides[0].trim, undefined);

    // Matching expectedDeckId succeeds
    await prep.updateCards(1, makeCards('正确保存稿'), deckId);
    await prep.setTrim(1, { priority: 'optional', brief: '正确略讲' }, deckId);
    const updatedSlide = prep.state().deck?.slides[0];
    assert.equal(updatedSlide?.cards?.verbatim.script, '正确保存稿');
    assert.equal(updatedSlide?.trim?.brief, '正确略讲');
  });
});

// ── P2-1: scripts/dev.mjs running process pattern matches cached Auro.app ──

test('P2-1: scripts/dev.mjs detects cached .cache/auro-dev/Auro.app and excludes Helper processes', async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const devModuleUrl = pathToFileURL(path.join(repoRoot, 'scripts', 'dev.mjs')).href;
  const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<{
    devRunningProcessPatterns: (root: string) => string[];
  }>;
  const { devRunningProcessPatterns } = await dynamicImport(devModuleUrl);
  const patterns = devRunningProcessPatterns('/workspace/auro');
  assert.equal(patterns.length, 2);

  const cachedMain = '/workspace/auro/node_modules/.cache/auro-dev/Auro.app/Contents/MacOS/Electron .';
  const cachedHelper =
    '/workspace/auro/node_modules/.cache/auro-dev/Auro.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper';
  assert.ok(patterns.some((p) => new RegExp(p).test(cachedMain)), 'Must match cached dev Auro.app main binary');
  assert.ok(!patterns.some((p) => new RegExp(p).test(cachedHelper)), 'Must not match Helper subprocesses');
});

// ── P2-4: card-generator applies cleanGeneratedScript on main generation paths ──

test('P2-4: card-generator normalizers and cohesive generator clean malformed AI slashes and excess bold spans', async () => {
  const noisy =
    '业务人员看不懂 / 也很难直接拿来用。**一** **二** **三** **四** **五**。';
  const card = normalizeSlideCardsResponse({ guidance: { headline: '标题' }, verbatim: { script: noisy } }, 2);
  assert.equal(card.verbatim.script.includes(' / '), false, 'short-clause breath slash must be cleaned');
  assert.ok((card.verbatim.script.match(/\*\*[^*]+\*\*/g) ?? []).length <= 2, 'bold spans must be capped to maxBoldMarks');

  const scriptOnly = normalizeScriptResponse({ script: noisy }, 2);
  assert.equal(scriptOnly.includes(' / '), false);
  assert.ok((scriptOnly.match(/\*\*[^*]+\*\*/g) ?? []).length <= 2);

  // Verify generateDeckCardsCohesive also invokes cleanGeneratedScript
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const cgPath = require.resolve('./card-generator');
  const prevCg = require.cache[cgPath];
  delete require.cache[cgPath];
  const realLlm = require('./llm') as typeof import('./llm');
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === './llm') {
      return {
        ...realLlm,
        usesCloudPdfUpload: () => false,
        generateJson: async () => ({
          slides: [
            {
              slideNumber: 1,
              guidance: { headline: '结论', flow: ['点1'], keyFacts: [], transition: '下一页' },
              script: noisy,
            },
          ],
        }),
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const isoCg = require('./card-generator') as typeof import('./card-generator');
    const slide: DeckSlide = { id: 's1', index: 1, title: 'S1', text: 'content', notes: '', hidden: false, status: 'pending' };
    const deck: Deck = { id: 'd1', name: 'd.pptx', sourcePath: '/tmp/d.pptx', model: 'm', updatedAt: '', slides: [slide] };
    const res = await isoCg.generateDeckCardsCohesive({
      deck,
      targetSlides: [slide],
      model: 'm',
      part: 'cards',
      getTarget: () => ({ sec: 20, chars: 80 }),
    });
    const outScript = res.cardsBySlideNumber.get(1)?.verbatim.script ?? '';
    assert.equal(outScript.includes(' / '), false);
    assert.ok((outScript.match(/\*\*[^*]+\*\*/g) ?? []).length <= 2);
  } finally {
    modAny._load = origLoad;
    if (prevCg) require.cache[cgPath] = prevCg;
    else delete require.cache[cgPath];
  }
  // Keep direct reference used so TS doesn't flag unused import
  assert.equal(typeof generateDeckCardsCohesive, 'function');
});

// ── P2-6: Pacer rising.since uses speaking elapsed time; transcriber local check & WAV sampleRate rounding ──

test('P2-6: Pacer rising.since excludes manual pause duration, and transcriber hardens local endpoint & rounds WAV sampleRate', async () => {
  // Pacer test with controlled clock
  const origNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  try {
    const slides: DeckSlide[] = [
      { id: 's1', index: 1, title: 'S1', text: 'a', notes: '', hidden: false, status: 'done' },
      { id: 's2', index: 2, title: 'S2', text: 'b', notes: '', hidden: false, status: 'done' },
    ];
    const timing = makeTiming(slides, 120, 0); // 60s per slide
    const deck: Deck = { id: 'pace-pause', name: 'p.pptx', sourcePath: '/tmp/p.pptx', model: 'm', updatedAt: '', slides, timing };
    const ppt: PptState = { kind: 'show', slide: 1, total: 2, name: 'p.pptx', path: '/tmp/p.pptx' };
    const pacer = new Pacer(() => ({ ppt, deck }));
    pacer.sync();
    if (pacer.state().phase !== 'talk') pacer.toggle(); // ensure talk started at t=0

    // Advance speaking time to 95s on slide 1 (budget 60s -> driftSec = 35s > 20s + 10s MARGIN_SEC -> raw level 'behind')
    fakeNow += 95_000;
    (pacer as unknown as { tick: () => void }).tick(); // records rising.since = 95_000 (talkElapsed)
    assert.equal(pacer.hud()?.level, 'ok', 'First behind tick must wait HOLD_MS before escalating');

    // Pause manually for 15s (well past HOLD_MS = 5s on wall clock!)
    pacer.toggle();
    fakeNow += 15_000;
    pacer.toggle(); // resume; talkElapsed is STILL 95_000!

    // Advance only 2s of speaking time after resume -> must STILL NOT escalate (2s < 5s HOLD_MS)
    fakeNow += 2_000;
    (pacer as unknown as { tick: () => void }).tick();
    assert.equal(pacer.hud()?.level, 'ok', 'Manual pause time must not count toward HOLD_MS');

    // Advance another 4s of speaking time (total 6s speaking since rising.since >= 5s HOLD_MS) -> now escalates!
    fakeNow += 4_000;
    (pacer as unknown as { tick: () => void }).tick();
    assert.notEqual(pacer.hud()?.level, 'ok', 'Should escalate after HOLD_MS of actual speaking time');
    await pacer.close();
  } finally {
    Date.now = origNow;
  }

  // Transcriber encodeWav rounds float sampleRate without RangeError
  const pcm = new Int16Array(16).buffer;
  const wav = encodeWav(pcm, 16000.6);
  assert.equal(wav.readUInt32LE(24), 16001);
  assert.equal(wav.readUInt32LE(28), 32002);

  // Transcriber rejects https://localhost.evil.com as non-local when API key is empty
  const prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const sDir = await mkdtemp(path.join(os.tmpdir(), 'auro-swarm-tr-'));
  process.env.SETTINGS_TEST_ROOT = sDir;
  delete process.env.OPENAI_API_KEY;
  try {
    await writeFile(path.join(sDir, 'settings.json'), JSON.stringify({}), 'utf8');
    await loadSettings();
    await updateSettings({
      coach: {
        provider: 'openai',
        openaiBaseUrl: 'https://localhost.evil.com/v1',
        openaiApiKey: '',
      },
    });
    let fetchCalled = false;
    await assert.rejects(
      () =>
        transcribe(
          wav,
          { terms: [], previous: '' },
          coachSettings(),
          {
            fetchImpl: (async () => {
              fetchCalled = true;
              return new Response('{}');
            }) as typeof fetch,
          },
        ),
      (err: unknown) => err instanceof TranscribeError && /API Key/.test(err.message),
    );
    assert.equal(fetchCalled, false, 'Non-local lookalike host must not bypass API key check');
  } finally {
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
    if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi;
    await rm(sDir, { recursive: true, force: true });
  }
});

// ── Perf Optimizations: CLI detection 30s TTL cache + main.ts miniWindow/pushHudStatus/crash recovery ──

test('Perf & main.ts hardening: CLI detection TTL cache invalidates cleanly, miniWindow crash recovery & no prep-state spam', async () => {
  const binDir = await mkdtemp(path.join(os.tmpdir(), 'auro-swarm-cli-cache-'));
  const stub = path.join(binDir, 'claude');
  const prevPath = process.env.PATH;
  const prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  const sDir = await mkdtemp(path.join(os.tmpdir(), 'auro-swarm-cli-settings-'));
  try {
    await writeFile(stub, '#!/bin/sh\necho ok\n', 'utf8');
    await chmod(stub, 0o755);
    process.env.SETTINGS_TEST_ROOT = sDir;
    await writeFile(path.join(sDir, 'settings.json'), JSON.stringify({}), 'utf8');
    await loadSettings();
    invalidateCliDetectionCache();

    const first = detectClaudeCli(stub);
    assert.equal(first, stub);

    // Remove stub on disk: cached hit within TTL still returns stub path without re-probing
    await rm(stub, { force: true });
    const cached = detectClaudeCli(stub);
    assert.equal(cached, stub, 'Within TTL window should serve cached CLI detection result');

    // Explicit invalidation forces fresh filesystem probe
    invalidateCliDetectionCache();
    const afterInvalidate = detectClaudeCli(stub);
    assert.notEqual(afterInvalidate, stub);

    // Updating claudeBin setting also invalidates CLI detection cache
    const stub2 = path.join(binDir, 'claude-alt');
    await writeFile(stub2, '#!/bin/sh\necho ok\n', 'utf8');
    await chmod(stub2, 0o755);
    assert.equal(detectClaudeCli(stub2), stub2);
    await rm(stub2, { force: true });
    await updateSettings({ studioAgent: { claudeBin: stub2 } });
    assert.notEqual(detectClaudeCli(stub2), stub2, 'updateSettings on claudeBin must invalidate cache');
  } finally {
    process.env.PATH = prevPath;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
    invalidateCliDetectionCache();
    await rm(binDir, { recursive: true, force: true });
    await rm(sDir, { recursive: true, force: true });
  }

  // Structural verification of main.ts fixes (P1-6, P1-8, P1-25, P2-2, Perf)
  const mainSrc = await readFile(path.resolve(__dirname, '../electron/main.ts'), 'utf8');
  // P1-6: miniWindow render-process-gone + crash breaker fallback to expandFromMini + timer cleanup on quit
  assert.match(mainSrc, /\[mini\] renderer process gone/);
  assert.match(mainSrc, /MINI_MAX_AUTO_RECREATE[\s\S]*expandFromMini\(\)/);
  assert.match(mainSrc, /clearMiniRecreateTimer\(\)/);
  // P1-8: onDecksChanged forgets prep.deck & pacer.boundDeckId
  assert.match(mainSrc, /if \(prep\.deck\?\.id\) idsToForget\.add\(prep\.deck\.id\)/);
  assert.match(mainSrc, /if \(pacer\.boundDeckId\) idsToForget\.add\(pacer\.boundDeckId\)/);
  // P1-25: prep:update-cards & prep:set-trim forward expectedDeckId
  assert.match(mainSrc, /'prep:update-cards'[\s\S]*expectedDeckId\?: string[\s\S]*prep\.updateCards\(index, cards, expectedDeckId\)/);
  assert.match(mainSrc, /'prep:set-trim'[\s\S]*expectedDeckId\?: string[\s\S]*prep\.setTrim\(index, trim, expectedDeckId\)/);
  // P2-2: rehearsal IPC uses isSafeDeckId instead of hardcoded DECK_ID regex
  assert.equal(mainSrc.includes('const DECK_ID ='), false);
  assert.match(mainSrc, /'rehearsal:list', \(_event, deckId: string\) => \(isSafeDeckId\(deckId\)/);
  assert.match(mainSrc, /'rehearsal:delete', \(_event, deckId: string, id: string\) => isSafeDeckId\(deckId\)/);
  // Perf: miniWindow no longer receives unused prep-state; pushHudStatus coalesces via queueMicrotask
  assert.equal(mainSrc.includes("sendTo(miniWindow, 'prep-state'"), false);
  assert.match(mainSrc, /function pushHudStatus\(\)[\s\S]*queueMicrotask\(pushHudStatusNow\)/);
});
