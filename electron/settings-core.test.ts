import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { writeNodeCliMock } from './test-support/cli-mock';
import {
  generateDeckCardsCohesive,
  normalizeScriptResponse,
  normalizeSlideCardsResponse,
} from './card-generator';
import { buildClaudeEnv } from './claude-cli';
import { buildCodexResumeArgs } from './codex-cli';
import { clearStorageCategory, getStorageOverview } from './data-manager';
import { DeckScriptService } from './deck-script-service';
import {
  clearDeckDeleted,
  deckDir,
  getDeckScriptRevision,
  isDeckDeleted,
  listDecks,
  loadDeck,
  loadDeckScriptWorkspace,
  markDeckDeleted,
  saveDeck,
  saveDeckScriptWorkspace,
} from './deck-store';
import { ensureDeckSlideIds, matchSlides } from './deck-sync';
import {
  classifyDisplayChange,
  createMirrorProbeScheduler,
  hasOverlappingDisplayBounds,
  parseSystemProfilerMirrored,
  resolveMirrorFuseState,
  SYSTEM_PROFILER_BIN,
  type DisplayMirrorProbe,
} from './displays';
import {
  geminiEffortsForModel,
  generateJson as generateGeminiJson,
  resetGeminiJsonCacheCapsForTest,
} from './gemini';
import { resetGeminiExplicitCacheForTest } from './gemini-cache';
import { buildOpenAiJsonBody } from './llm';
import {
  resetAgentCapabilityCachesForTest,
  runAgentTurn,
  type AgentMessage,
  type AgentToolSpec,
} from './llm-agent';
import {
  deinterleaveStereoWavFile,
  encodePcm16ToM4a,
  inspectWavFile,
  MEETING_SAMPLE_RATE,
  mixRawPcmFilesToWav,
  readPcmSliceRange,
} from './meeting-audio';
import { MeetingService } from './meeting-service';
import {
  createMeeting,
  listMeetings,
  loadMeeting,
  meetingAudioPath,
  meetingAudioUrl,
  meetingDir,
  meetingRawPcmPath,
  recoverInterruptedMeetings,
  saveMeeting,
} from './meeting-store';
import { makeTiming } from './pace';
import { Pacer } from './pacer';
import {
  buildStandardPageShell,
  reconcileDeckChrome,
  resolveValidStyleId,
  saveCustomStylePackage,
  setCustomStylesRoot,
} from './ppt-styles';
import { PrepService } from './prep-service';
import { learnedFrom, renumbered } from './rehearsal';
import { loadRehearsal, saveRehearsal } from './rehearsal-store';
import {
  coachSettings,
  currentSettings,
  detectClaudeCli,
  flushSettingsWrites,
  imageGenKeyInfo,
  invalidateCliDetectionCache,
  llmKeyInfo,
  loadSettings,
  openaiApiKey,
  qwenApiKey,
  resolveLlmProfileAuth,
  settingsView,
  shortcutBindings,
  studioAgentSettings,
  updateSettings,
  wikiCompilerModelSettings,
} from './settings';
import { SHORTCUT_DEFAULTS } from './shortcuts';
import { resolveVisibleStageSlide, stagePdfPageForSlide, stepStageSlide } from './slide-pages';
import { SseReader } from './sse';
import { syncedStageHtmlPath, syncedStageHtmlUrl } from './stage';
import { formatCardsAsSpeakerNotes } from './studio-pptx-export';
import { resolveStudioUrlToFilePath } from './studio-protocol';
import { StudioService, type PrepToStudioPatch } from './studio-service';
import {
  listStudioProjects,
  loadStudioProject,
  newStudioId,
  saveStudioProject,
  studioDeckHtmlPath,
  studioProjectDir,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import { encodeWav, transcribe, TranscribeError } from './transcriber';
import {
  cacheExtForMime,
  clearTtsMemoryCache,
  escapePowerShellSingleQuoted,
  mimeForExt,
  pcm16ToWav,
  synthesizeScriptSpeech,
  synthesizeViaWindowsSapi,
  buildWindowsSapiEnvInvocation,
  WINDOWS_SAPI_ENV_KEYS,
} from './tts-service';
import type {
  Deck,
  DeckSlide,
  MeetingSession,
  PptState,
  Rehearsal,
  SlideCards,
  StudioChatMessage,
  StudioProject,
  WikiChatMessage,
  WikiConflictItem,
  WikiDetail,
  WikiQaItem,
  WikiRawSource,
} from './types';
import {
  buildNormalizedWikiChatMessages,
  buildScopedWikiTools,
  buildStaticPrefix,
  resolveAttachmentTextBlock,
  runWikiChatTurn,
  type WikiChatTurnRunner,
} from './wiki-chat-agent';
import { applyConflictResolution, captureQaDraftsIntoWiki, type WikiLlmCaller } from './wiki-compiler';
import { WikiService } from './wiki-service';
import {
  buildWikiRecallBundle,
  listWikis,
  loadWiki,
  loadWikiChatStore,
  readWikiRawFile,
  saveWikiDetail,
  wikiDir,
  writeWikiRawFile,
} from './wiki-store';

const REPO_ROOT = path.resolve(__dirname, '..');

let tmpRoot = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'SETTINGS_TEST_ROOT',
  'DECK_TEST_ROOT',
  'STUDIO_TEST_ROOT',
  'WIKI_TEST_ROOT',
  'MEETING_TEST_ROOT',
  'TTS_CACHE_TEST_ROOT',
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'SILICONFLOW_API_KEY',
  'ANTHROPIC_API_KEY',
] as const;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-settings-core-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  process.env.TTS_CACHE_TEST_ROOT = path.join(tmpRoot, 'tts-cache');
  const stylesRoot = path.join(tmpRoot, 'ppt-styles');
  setCustomStylesRoot(stylesRoot);
  await Promise.all(
    [
      process.env.SETTINGS_TEST_ROOT,
      process.env.DECK_TEST_ROOT,
      process.env.STUDIO_TEST_ROOT,
      process.env.WIKI_TEST_ROOT,
      process.env.MEETING_TEST_ROOT,
      process.env.TTS_CACHE_TEST_ROOT,
      stylesRoot,
    ].map((d) => mkdir(d, { recursive: true })),
  );
});

after(async () => {
  setCustomStylesRoot(null);
  clearTtsMemoryCache();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── Shared isolated test helpers ─────────────────────────────────────────────

async function resetSettings(raw: Record<string, unknown> = {}) {
  await writeFile(path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json'), JSON.stringify(raw, null, 2), 'utf8');
  await loadSettings();
}

interface SafeStorageSpy {
  available: boolean;
  failEncrypt: boolean;
  failDecrypt: boolean;
  allowAsyncDecrypt: boolean;
  shouldReEncryptNext: boolean;
  isAsyncAvailableCalls: number;
  encryptCalls: number;
  decryptAsyncCalls: number;
  decryptSyncCalls: number;
  seedCiphertext(plain: string): string;
}

async function withIsolatedSettings(
  fn: (ctx: {
    dir: string;
    settings: typeof import('./settings');
    spy: SafeStorageSpy;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-isolated-settings-'));
  const prevTestRoot = process.env.SETTINGS_TEST_ROOT;
  delete process.env.SETTINGS_TEST_ROOT;

  let seq = 0;
  const decryptedMap = new Map<string, string>();
  const spy: SafeStorageSpy = {
    available: true,
    failEncrypt: false,
    failDecrypt: false,
    allowAsyncDecrypt: true,
    shouldReEncryptNext: false,
    isAsyncAvailableCalls: 0,
    encryptCalls: 0,
    decryptAsyncCalls: 0,
    decryptSyncCalls: 0,
    seedCiphertext(plain: string): string {
      const b64 = Buffer.from(`seeded#${++seq}:${plain}`, 'utf8').toString('base64');
      decryptedMap.set(b64, plain);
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
            return spy.available;
          },
          encryptStringAsync: async (plain: string) => {
            if (spy.failEncrypt) throw new Error('Keychain access denied by user');
            spy.encryptCalls += 1;
            const buf = Buffer.from(`enc#${++seq}:${plain}`, 'utf8');
            decryptedMap.set(buf.toString('base64'), plain);
            return buf;
          },
          get decryptStringAsync() {
            if (!spy.allowAsyncDecrypt) return undefined;
            return async (buf: Buffer) => {
              spy.decryptAsyncCalls += 1;
              if (spy.failDecrypt) throw new Error('User denied Keychain access');
              const plain = decryptedMap.get(buf.toString('base64'));
              if (plain === undefined) throw new Error('Unknown ciphertext');
              const flag = spy.shouldReEncryptNext;
              spy.shouldReEncryptNext = false;
              return { result: plain, shouldReEncrypt: flag };
            };
          },
          decryptString: (buf: Buffer) => {
            spy.decryptSyncCalls += 1;
            if (spy.failDecrypt) throw new Error('User denied Keychain access');
            const plain = decryptedMap.get(buf.toString('base64'));
            if (plain === undefined) throw new Error('Unknown ciphertext');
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
}

async function withTempRoots<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpRoot, prefix));
  const keys = [
    'MEETING_TEST_ROOT',
    'WIKI_TEST_ROOT',
    'DECK_TEST_ROOT',
    'STUDIO_TEST_ROOT',
    'SETTINGS_TEST_ROOT',
  ] as const;
  const prev = new Map<string, string | undefined>();
  for (const k of keys) prev.set(k, process.env[k]);

  process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
  process.env.DECK_TEST_ROOT = path.join(dir, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(dir, 'studio');
  process.env.SETTINGS_TEST_ROOT = path.join(dir, 'settings');
  await Promise.all(
    keys.map((k) => mkdir(process.env[k]!, { recursive: true })),
  );
  try {
    return await fn(dir);
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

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

async function makeAuditStudioProject(id = newStudioId()): Promise<StudioProject> {
  const now = new Date().toISOString();
  const project: StudioProject = {
    id,
    title: '发布前专项回归测试',
    phase: 'ready',
    brief: { background: '技术评审', notes: '', files: [] },
    outline: {
      projectName: '发布前专项回归测试',
      audience: '研发团队',
      positioning: '核心方案',
      coreBase: '自研底座',
      boundaries: [],
      styleId: 'azure-white',
      brandName: 'Auro',
      talkSec: 300,
      qaSec: 120,
      slides: [
        { id: 's-a', chapter: '01', title: 'A页', layoutId: 'cover', conclusion: 'A', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 80 },
        { id: 's-b', chapter: '02', title: 'B页', layoutId: 'kpi', conclusion: 'B', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 40 },
        { id: 's-c', chapter: '03', title: 'C页', layoutId: 'cards', conclusion: 'C', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      ],
    },
    slides: [
      {
        id: 's-a',
        chapter: '01',
        title: 'A页',
        layoutId: 'cover',
        conclusion: 'A',
        budgetSec: 80,
        status: 'done',
        sectionHtml: '<section data-slide-id="s-a"><h1>SLIDE-A-MARKER</h1></section>',
        cards: makeCards('讲稿：A页原稿', 'A页原稿'),
      },
      {
        id: 's-b',
        chapter: '02',
        title: 'B页',
        layoutId: 'kpi',
        conclusion: 'B',
        budgetSec: 40,
        status: 'done',
        sectionHtml: '<section data-slide-id="s-b"><h1>SLIDE-B-MARKER</h1></section>',
        cards: makeCards('讲稿：B页原稿', 'B页原稿'),
      },
      {
        id: 's-c',
        chapter: '03',
        title: 'C页',
        layoutId: 'cards',
        conclusion: 'C',
        budgetSec: 60,
        status: 'done',
        sectionHtml: '<section data-slide-id="s-c"><h1>SLIDE-C-MARKER</h1></section>',
        cards: makeCards('讲稿：C页原稿', 'C页原稿'),
      },
    ],
    deckVersion: 1,
    messages: [],
    revisions: {},
    createdAt: now,
    updatedAt: now,
  };
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);
  return project;
}

// ── Section 1: Settings, Keychain, Startup & Profile Management ──────────────

test('loadSettings on empty userData dir does not touch safeStorage / macOS Keychain', async () => {
  await withIsolatedSettings(async ({ settings, spy }) => {
    await settings.loadSettings();

    assert.equal(spy.isAsyncAvailableCalls, 0);
    assert.equal(spy.decryptAsyncCalls, 0);
    assert.equal(spy.decryptSyncCalls, 0);
    assert.equal(spy.encryptCalls, 0);

    const view = settings.settingsView();
    assert.equal(view.keychainEncrypted, true);
    assert.equal(view.hasSessionOnlyKeys, false);

    await settings.updateSettings({ concurrency: 6, tone: 'concise', pace: { autoStart: false } });
    assert.equal(settings.currentSettings().concurrency, 6);
    assert.equal(settings.paceSettings().autoStart, false);
    assert.equal(spy.isAsyncAvailableCalls, 0);
  });
});

test('loadSettings on settings.json with non-secret preferences only does not touch safeStorage', async () => {
  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify(
        {
          concurrency: 5,
          tone: 'executive',
          hud: { style: 'light', fontSize: 18 },
          pace: { autoStart: true, speechRate: 220 },
          coach: { provider: 'qwen', personaName: '助手' },
          imageGen: { provider: 'codex' },
          studioAgent: { engine: 'builtin' },
          llmProfiles: [
            {
              id: 'local-ollama',
              name: '本机 Ollama',
              provider: 'openai',
              baseUrl: 'http://127.0.0.1:11434/v1',
              model: 'qwen2.5:14b',
            },
          ],
          activeLlmProfileId: 'local-ollama',
          apiKey: { encrypted: false, value: '   ' },
          llmApiKey: { encrypted: true, value: '' },
          openaiApiKey: { encrypted: false, sessionOnly: true, value: 'session:stale' },
        },
        null,
        2,
      ),
      'utf8',
    );

    await settings.loadSettings();
    const view = settings.settingsView();

    assert.equal(spy.isAsyncAvailableCalls, 0);
    assert.equal(spy.decryptAsyncCalls, 0);
    assert.equal(spy.decryptSyncCalls, 0);
    assert.equal(spy.encryptCalls, 0);
    assert.equal(view.concurrency, 5);
    assert.equal(view.tone, 'executive');
    assert.equal(view.hud.style, 'light');
    assert.equal(view.activeLlmProfileId, 'local-ollama');
  });
});

test('loadSettings probes safeStorage and decrypts/migrates whenever any secret field is present', async () => {
  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    const encLlm = spy.seedCiphertext('sk-enc-llm-1111');
    const encImage = spy.seedCiphertext('sk-enc-img-2222');
    const encOpenAi = spy.seedCiphertext('sk-enc-asr-3333');
    const encQwen = spy.seedCiphertext('sk-enc-qwen-4444');
    const encProfile = spy.seedCiphertext('sk-enc-prof-5555');

    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify(
        {
          apiKey: { encrypted: false, value: 'AIza-legacy-plain-0000' },
          llmApiKey: { encrypted: true, value: encLlm },
          imageApiKey: { encrypted: true, value: encImage },
          imageApiKeyScope: { provider: 'openai', origin: 'https://img.example.com' },
          imageGen: { provider: 'openai', openaiBaseUrl: 'https://img.example.com/v1' },
          openaiApiKey: { encrypted: true, value: encOpenAi },
          qwenApiKey: { encrypted: true, value: encQwen },
          llmProfiles: [
            {
              id: 'gemini-default',
              name: 'Google Gemini',
              provider: 'gemini',
              apiKey: { encrypted: false, value: 'AIza-profile-plain-6666' },
            },
            {
              id: 'custom-openai',
              name: 'Custom OpenAI',
              provider: 'openai',
              baseUrl: 'https://custom.example.com/v1',
              model: 'gpt-5',
              apiKey: { encrypted: true, value: encProfile },
            },
          ],
          activeLlmProfileId: 'custom-openai',
        },
        null,
        2,
      ),
      'utf8',
    );

    await settings.loadSettings();

    assert.equal(spy.isAsyncAvailableCalls, 1);
    assert.equal(spy.decryptAsyncCalls, 5);
    assert.equal(spy.encryptCalls, 2);
    assert.equal(spy.decryptSyncCalls, 0);

    assert.equal(settings.resolveLlmProfileAuth('gemini-default')?.key, 'AIza-profile-plain-6666');
    assert.equal(settings.resolveLlmProfileAuth('custom-openai')?.key, 'sk-enc-prof-5555');
    assert.equal(settings.imageGenKeyInfo().key, 'sk-enc-img-2222');
    assert.equal(settings.openaiApiKey(), 'sk-enc-asr-3333');
    assert.equal(settings.qwenApiKey(), 'sk-enc-qwen-4444');

    const persisted = await readFile(path.join(dir, 'settings.json'), 'utf8');
    assert.equal(persisted.includes('AIza-legacy-plain-0000'), false);
    assert.equal(persisted.includes('AIza-profile-plain-6666'), false);

    const singleKeyCases: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: 'apiKey', payload: { apiKey: { encrypted: true, value: spy.seedCiphertext('k-api') } } },
      { label: 'llmApiKey', payload: { llmApiKey: { encrypted: true, value: spy.seedCiphertext('k-llm') } } },
      { label: 'imageApiKey', payload: { imageApiKey: { encrypted: true, value: spy.seedCiphertext('k-img') } } },
      { label: 'openaiApiKey', payload: { openaiApiKey: { encrypted: true, value: spy.seedCiphertext('k-oa') } } },
      { label: 'qwenApiKey', payload: { qwenApiKey: { encrypted: true, value: spy.seedCiphertext('k-qw') } } },
      {
        label: 'llmProfiles[].apiKey',
        payload: {
          llmProfiles: [
            {
              id: 'p-only',
              name: 'Profile Only',
              provider: 'openai',
              baseUrl: 'https://only.example.com/v1',
              apiKey: { encrypted: true, value: spy.seedCiphertext('k-prof') },
            },
          ],
        },
      },
    ];
    for (const tc of singleKeyCases) {
      const beforeCalls: number = spy.isAsyncAvailableCalls;
      await writeFile(path.join(dir, 'settings.json'), JSON.stringify(tc.payload), 'utf8');
      await settings.loadSettings();
      assert.equal(spy.isAsyncAvailableCalls, beforeCalls + 1, `${tc.label} must probe safeStorage`);
    }
  });
});

test('saving a key lazily probes safeStorage after an empty-install startup (both available and unavailable)', async () => {
  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    await settings.loadSettings();
    assert.equal(spy.isAsyncAvailableCalls, 0);

    await settings.updateSettings({ apiKey: 'AIza-lazy-saved-7777' });
    assert.equal(spy.isAsyncAvailableCalls, 1);
    assert.equal(spy.encryptCalls, 1);
    assert.equal(settings.currentSettings().apiKey, 'AIza-lazy-saved-7777');
    assert.equal(settings.settingsView().keychainEncrypted, true);

    const diskRaw = await readFile(path.join(dir, 'settings.json'), 'utf8');
    assert.equal(diskRaw.includes('AIza-lazy-saved-7777'), false);

    await settings.loadSettings();
    assert.equal(spy.isAsyncAvailableCalls, 2);
    assert.equal(settings.currentSettings().apiKey, 'AIza-lazy-saved-7777');
    assert.equal(spy.decryptSyncCalls, 0);
  });

  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    spy.available = false;
    await settings.loadSettings();
    assert.equal(spy.isAsyncAvailableCalls, 0);

    await settings.updateSettings({ apiKey: 'AIza-session-lazy-8888' });
    assert.equal(spy.isAsyncAvailableCalls, 1);
    assert.equal(spy.encryptCalls, 0);
    assert.equal(settings.currentSettings().apiKey, 'AIza-session-lazy-8888');
    assert.equal(settings.settingsView().keychainEncrypted, false);
    assert.equal(settings.settingsView().hasSessionOnlyKeys, true);

    const diskRaw = await readFile(path.join(dir, 'settings.json'), 'utf8');
    assert.equal(diskRaw.includes('AIza-session-lazy-8888'), false);
  });
});

test('P1-3: settings.ts negative-caches failed safeStorage decryptions, prevents sync Keychain storms, and prunes on update/reload', async () => {
  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    spy.failDecrypt = true;
    const badGemini = Buffer.from('corrupt-gemini-cipher', 'utf8').toString('base64');
    const badOpenAi = Buffer.from('corrupt-openai-cipher', 'utf8').toString('base64');
    const badQwen = Buffer.from('corrupt-qwen-cipher', 'utf8').toString('base64');
    const badImg = Buffer.from('corrupt-img-cipher', 'utf8').toString('base64');
    const badTts = Buffer.from('corrupt-tts-cipher', 'utf8').toString('base64');

    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        apiKey: { encrypted: true, value: badGemini },
        llmApiKey: { encrypted: true, value: badOpenAi },
        openaiApiKey: { encrypted: true, value: badOpenAi },
        qwenApiKey: { encrypted: true, value: badQwen },
        imageApiKey: { encrypted: true, value: badImg },
        ttsApiKey: { encrypted: true, value: badTts },
        llmProfiles: [
          { id: 'gemini-default', name: 'Google Gemini', provider: 'gemini', apiKey: { encrypted: true, value: badGemini } },
          {
            id: 'openai-default',
            name: 'OpenAI',
            provider: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: { encrypted: true, value: badOpenAi },
          },
        ],
        activeLlmProfileId: 'gemini-default',
      }),
      'utf8',
    );

    await settings.loadSettings();
    assert.equal(spy.decryptAsyncCalls, 5);
    assert.equal(spy.decryptSyncCalls, 0);
    assert.equal(settings.hasFailedKeyDecrypts(), true);

    for (let i = 0; i < 10; i++) {
      const view = settings.settingsView();
      assert.equal(view.keychainEncrypted, false);
      assert.equal(view.hasSessionOnlyKeys, false);
      assert.equal(settings.currentSettings().apiKey, '');
      assert.equal(settings.llmApiKey(), '');
      assert.equal(settings.openaiApiKey(), '');
      assert.equal(settings.qwenApiKey(), '');
      assert.equal(settings.imageGenApiKey(), '');
      assert.equal(settings.ttsApiKey(), '');
    }
    assert.equal(spy.decryptSyncCalls, 0);

    spy.allowAsyncDecrypt = false;
    spy.decryptAsyncCalls = 0;
    spy.decryptSyncCalls = 0;
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ apiKey: { encrypted: true, value: badGemini } }),
      'utf8',
    );
    await settings.loadSettings();
    assert.equal(spy.decryptSyncCalls, 0);
    settings.settingsView();
    settings.settingsView();
    settings.settingsView();
    assert.equal(spy.decryptSyncCalls, 1);
    assert.equal(settings.hasFailedKeyDecrypts(), true);
    assert.equal(settings.settingsView().keychainEncrypted, false);

    spy.allowAsyncDecrypt = true;
    spy.failDecrypt = false;
    await settings.updateSettings({ apiKey: 'AIza-recovered-9999' });
    assert.equal(spy.encryptCalls, 1);
    assert.equal(settings.hasFailedKeyDecrypts(), false);
    assert.equal(settings.settingsView().keychainEncrypted, true);
    assert.equal(settings.currentSettings().apiKey, 'AIza-recovered-9999');

    await writeFile(path.join(dir, 'settings.json'), '{}', 'utf8');
    await settings.loadSettings();
    assert.equal(settings.hasFailedKeyDecrypts(), false);
    assert.equal(settings.settingsView().keychainEncrypted, true);
  });
});

test('P2-8: loadSettings backs up corrupt JSON with 0o600 permissions while leaving ENOENT clean', async () => {
  const dir = await mkdtemp(path.join(tmpRoot, 'corrupt-backup-'));
  const prevRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = dir;
  try {
    await loadSettings();
    assert.deepEqual(await readdir(dir), []);

    const corruptPayload = '{ "concurrency": 4, "broken": ';
    await writeFile(path.join(dir, 'settings.json'), corruptPayload, 'utf8');
    await loadSettings();
    const files = (await readdir(dir)).filter((f) => f.startsWith('settings.json.corrupt.'));
    assert.equal(files.length, 1);
    const backupPath = path.join(dir, files[0]);
    assert.equal(await readFile(backupPath, 'utf8'), corruptPayload);
    const st = await stat(backupPath);
    if (process.platform !== 'win32') {
      assert.equal(st.mode & 0o777, 0o600);
    }
  } finally {
    process.env.SETTINGS_TEST_ROOT = prevRoot;
  }
});

test('P2-8: applySettingsUpdate rolls back cleanly on encryption failure, migrates legacy/shouldReEncrypt keys, and flushSettingsWrites drains queue', async () => {
  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ apiKey: { encrypted: false, value: 'sk-legacy-plain-1234' }, concurrency: 3 }),
      'utf8',
    );
    await settings.loadSettings();
    assert.equal(settings.currentSettings().apiKey, 'sk-legacy-plain-1234');
    assert.equal(settings.currentSettings().concurrency, 3);
    const persistedAfterMigrate = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as {
      apiKey?: { encrypted: boolean; value: string };
    };
    assert.equal(persistedAfterMigrate.apiKey?.encrypted, true);
    assert.notEqual(persistedAfterMigrate.apiKey?.value, 'sk-legacy-plain-1234');

    const oldCiphertext = persistedAfterMigrate.apiKey!.value;
    spy.shouldReEncryptNext = true;
    await settings.loadSettings();
    assert.equal(settings.currentSettings().apiKey, 'sk-legacy-plain-1234');
    const persistedAfterRotate = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as {
      apiKey?: { encrypted: boolean; value: string };
    };
    assert.notEqual(persistedAfterRotate.apiKey?.value, oldCiphertext);

    spy.failEncrypt = true;
    await assert.rejects(
      () => settings.updateSettings({ concurrency: 7, apiKey: 'sk-will-fail-encrypt' }),
      /Keychain access denied/,
    );
    assert.equal(settings.currentSettings().concurrency, 3);
    assert.equal(settings.currentSettings().apiKey, 'sk-legacy-plain-1234');

    spy.failEncrypt = false;
    const p1 = settings.updateSettings({ apiKey: null, concurrency: 5 });
    const p2 = settings.updateSettings({ concurrency: 6 });
    await settings.flushSettingsWrites();
    await Promise.all([p1, p2]);
    assert.equal(settings.currentSettings().apiKey, '');
    assert.equal(settings.currentSettings().concurrency, 6);
    assert.equal(spy.decryptSyncCalls, 0);
  });

  await flushSettingsWrites();
  assert.ok(currentSettings());
});

test('P1-1: ttsApiKey survives session-only pruneKeyCaches and triggers cold-start safeStorage decrypt/migration', async () => {
  await withIsolatedSettings(async ({ settings, spy }) => {
    spy.available = false;
    await settings.loadSettings();
    await settings.updateSettings({
      tts: {
        provider: 'openai',
        openaiBaseUrl: 'https://tts.example/v1',
        apiKey: 'sk-tts-session-only-secret',
      },
    });
    assert.equal(settings.ttsKeyInfo().key, 'sk-tts-session-only-secret');
    assert.equal(settings.settingsView().hasSessionOnlyKeys, true);
  });

  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    const cipher = spy.seedCiphertext('sk-tts-encrypted-cold');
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
    assert.equal(settings.ttsKeyInfo().key, 'sk-tts-encrypted-cold');
  });

  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        tts: { provider: 'openai', openaiBaseUrl: 'https://tts.example/v1' },
        ttsApiKey: { encrypted: false, value: 'sk-tts-plain-legacy' },
      }),
      'utf8',
    );
    await settings.loadSettings();
    assert.ok(spy.encryptCalls >= 1);
    assert.equal(settings.ttsKeyInfo().key, 'sk-tts-plain-legacy');
    const saved = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as {
      ttsApiKey?: { encrypted?: boolean; value?: string };
    };
    assert.equal(saved.ttsApiKey?.encrypted, true);
    assert.notEqual(saved.ttsApiKey?.value, 'sk-tts-plain-legacy');
  });
});

test('updateSettings keeps API keys session-only when safeStorage is unavailable and clears empty/whitespace legacy keys', async () => {
  await resetSettings();

  const secretGemini = 'AIza-session-only-gemini-secret-1234';
  const secretOpenAi = 'sk-session-only-openai-secret-5678';
  await updateSettings({
    apiKey: secretGemini,
    upsertLlmProfile: {
      id: 'sec-profile',
      name: 'Session Only Profile',
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-5',
      apiKey: secretOpenAi,
      activate: true,
    },
  });

  assert.equal(currentSettings().apiKey, secretGemini);
  assert.equal(resolveLlmProfileAuth('sec-profile')?.key, secretOpenAi);
  assert.equal(settingsView().keychainEncrypted, false);
  assert.equal(settingsView().hasSessionOnlyKeys, true);

  const settingsFile = path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json');
  const diskJson = await readFile(settingsFile, 'utf8');
  assert.equal(diskJson.includes(secretGemini), false);
  assert.equal(diskJson.includes(secretOpenAi), false);

  await loadSettings();
  assert.equal(currentSettings().apiKey, '');
  assert.equal(resolveLlmProfileAuth('sec-profile')?.key, '');

  // P2-7: empty/whitespace legacy patch.apiKey and patch.llm.apiKey delete stored keys
  await resetSettings();
  await updateSettings({ apiKey: 'sk-gemini-test-1234' });
  assert.equal(currentSettings().apiKey, 'sk-gemini-test-1234');
  await updateSettings({ apiKey: '   ' });
  assert.equal(currentSettings().apiKey, '');
  assert.equal(settingsView().hasSessionOnlyKeys, false);

  await updateSettings({
    llm: {
      provider: 'openai',
      baseUrl: 'https://gateway.example.com/v1',
      apiKey: 'sk-openai-test-5678',
    },
  });
  assert.equal(llmKeyInfo('https://gateway.example.com/v1').key, 'sk-openai-test-5678');
  await updateSettings({ llm: { apiKey: '' } });
  assert.equal(llmKeyInfo('https://gateway.example.com/v1').key, '');
  assert.equal(settingsView().hasSessionOnlyKeys, false);
});

test('P1-4: settings.ts updateSettings blocks Windows reserved shortcuts and platform-equivalent conflicts', async () => {
  const dir = await mkdtemp(path.join(tmpRoot, 'win-shortcuts-'));
  const prevRoot = process.env.SETTINGS_TEST_ROOT;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  process.env.SETTINGS_TEST_ROOT = dir;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    await writeFile(path.join(dir, 'settings.json'), '{}', 'utf8');
    await loadSettings();

    await updateSettings({ shortcuts: { 'hud.toggle': 'Control+C' } });
    assert.equal(shortcutBindings()['hud.toggle'], SHORTCUT_DEFAULTS['hud.toggle']);

    await updateSettings({ shortcuts: { 'qa.toggle': 'Control+Alt+H' } });
    assert.equal(shortcutBindings()['qa.toggle'], SHORTCUT_DEFAULTS['qa.toggle']);

    await updateSettings({
      shortcuts: {
        'hud.modeGuidance': 'Alt+Command+9',
        'hud.modeVerbatim': 'Control+Alt+9',
      },
    });
    assert.equal(shortcutBindings()['hud.modeGuidance'], 'Alt+Command+9');
    assert.equal(shortcutBindings()['hud.modeVerbatim'], SHORTCUT_DEFAULTS['hud.modeVerbatim']);

    await updateSettings({ shortcuts: { ...SHORTCUT_DEFAULTS } });
    assert.deepEqual(shortcutBindings(), SHORTCUT_DEFAULTS);
  } finally {
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
    process.env.SETTINGS_TEST_ROOT = prevRoot;
  }
});

test('Profile cleanup, legacy GEMINI_MODEL migration, and shared multi-profile key resolution', async () => {
  // 1. Deleting last Gemini profile clears legacy stored.apiKey & prevents reload resurrection
  await resetSettings({
    apiKey: { encrypted: false, value: 'AIza-legacy-gemini-key-4321' },
    model: 'gemini-2.5-pro',
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'openai-only',
      name: 'OpenAI Only',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
      apiKey: 'sk-openai-only-8888',
      activate: true,
    },
  });
  const geminiProf = (settingsView().llmProfiles ?? []).find((p) => p.provider === 'gemini');
  assert.ok(geminiProf);
  await updateSettings({ deleteLlmProfileId: geminiProf.id });
  assert.equal(currentSettings().apiKey, '');
  assert.equal(settingsView().geminiKeySource, 'none');
  const persisted = JSON.parse(
    await readFile(path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal(persisted.apiKey, undefined);
  await loadSettings();
  assert.equal(currentSettings().apiKey, '');

  // 2. favoriteModels.profiles & wikiCompilerModel cleanup on deleteLlmProfileId
  await resetSettings();
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-a',
      name: 'Prof A',
      provider: 'openai',
      baseUrl: 'https://a.example.com/v1',
      model: 'model-a',
      activate: true,
    },
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-b',
      name: 'Prof B',
      provider: 'openai',
      baseUrl: 'https://b.example.com/v1',
      model: 'model-b',
      activate: false,
    },
  });
  await updateSettings({
    studioAgent: { favoriteModels: { profiles: { 'prof-a': ['model-a', 'model-a-2'], 'prof-b': ['model-b'] } } },
    wikiCompilerModel: { engine: 'builtin', profileId: 'prof-a', model: 'model-a' },
  });
  await updateSettings({ deleteLlmProfileId: 'prof-b' });
  assert.deepEqual(studioAgentSettings().favoriteModels?.profiles, { 'prof-a': ['model-a', 'model-a-2'] });
  assert.equal(wikiCompilerModelSettings()?.profileId, 'prof-a');
  await updateSettings({ deleteLlmProfileId: 'prof-a' });
  assert.equal(wikiCompilerModelSettings(), null);

  // 3. GEMINI_MODEL env var respected during legacy migration
  process.env.GEMINI_MODEL = 'gemini-2.5-flash';
  try {
    await resetSettings({ apiKey: { encrypted: false, value: 'AIza-env-model-test' } });
    const migrated = (settingsView().llmProfiles ?? []).find((p) => p.provider === 'gemini');
    assert.equal(migrated?.model, 'gemini-2.5-flash');
  } finally {
    delete process.env.GEMINI_MODEL;
  }

  // 4. P2-5: Shared DashScope/profile keys resolve even after active LLM switches to DeepSeek
  await resetSettings();
  await updateSettings({
    upsertLlmProfile: {
      id: 'bailian-profile',
      name: '阿里云百炼',
      provider: 'openai',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      apiKey: 'sk-dashscope-shared-9999',
      activate: true,
    },
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'deepseek-profile',
      name: 'DeepSeek',
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-deepseek-active-1111',
      activate: true,
    },
  });
  assert.equal(qwenApiKey(), 'sk-dashscope-shared-9999');
  const imgInfo = imageGenKeyInfo({
    provider: 'openai',
    codexBin: '',
    geminiModel: 'gemini-2.5-flash-image',
    openaiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    openaiModel: 'wanx2.1-t2i-turbo',
  });
  assert.equal(imgInfo.key, 'sk-dashscope-shared-9999');
  assert.equal(imgInfo.source, 'shared');
  await updateSettings({ coach: { openaiBaseUrl: 'https://api.deepseek.com/v1' } });
  assert.equal(openaiApiKey(), 'sk-deepseek-active-1111');
});

test('CLI detection TTL cache invalidates cleanly on explicit clear and claudeBin update', async () => {
  const binDir = await mkdtemp(path.join(tmpRoot, 'cli-cache-'));
  const stub = await writeNodeCliMock(path.join(binDir, 'claude'), '#!/usr/bin/env node\nconsole.log("ok");\n');
  await resetSettings();
  invalidateCliDetectionCache();

  try {
    assert.equal(detectClaudeCli(stub), stub);
    await rm(stub, { force: true });
    assert.equal(detectClaudeCli(stub), stub);
    invalidateCliDetectionCache();
    assert.notEqual(detectClaudeCli(stub), stub);

    const stub2 = await writeNodeCliMock(path.join(binDir, 'claude-alt'), '#!/usr/bin/env node\nconsole.log("ok");\n');
    assert.equal(detectClaudeCli(stub2), stub2);
    await rm(stub2, { force: true });
    await updateSettings({ studioAgent: { claudeBin: stub2 } });
    assert.notEqual(detectClaudeCli(stub2), stub2);
  } finally {
    invalidateCliDetectionCache();
  }
});

test('stores survive valid-JSON non-objects (null, array, partial {}) without crashing startup', async () => {
  await withTempRoots('corrupt-stores-', async () => {
    const settingsFile = path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json');
    for (const payload of ['null', '[]', '123', '"corrupt"']) {
      await writeFile(settingsFile, payload, 'utf8');
      await loadSettings();
      assert.equal(Number.isFinite(currentSettings().concurrency), true);
    }

    await updateSettings({ concurrency: Number.NaN });
    assert.equal(currentSettings().concurrency, 4);
    await updateSettings({
      shortcuts: {
        'hud.toggle': 'Alt+Command+9',
        'pace.toggle': 'Alt+Command+9',
      },
    });
    const bindings = shortcutBindings();
    assert.notEqual(bindings['hud.toggle'], bindings['pace.toggle']);

    const badDeckId = 'aabbccddeeff';
    await mkdir(deckDir(badDeckId), { recursive: true });
    await writeFile(path.join(deckDir(badDeckId), 'deck.json'), '{}', 'utf8');
    assert.equal(await loadDeck(badDeckId), null);
    assert.deepEqual(await listDecks(), []);

    const badStudioId = 'badstudio01';
    await mkdir(studioProjectDir(badStudioId), { recursive: true });
    await writeFile(path.join(studioProjectDir(badStudioId), 'project.json'), '{}', 'utf8');
    assert.equal(await loadStudioProject(badStudioId), null);
    assert.deepEqual(await listStudioProjects(), []);

    const badWikiId = 'badwiki01';
    await mkdir(wikiDir(badWikiId), { recursive: true });
    await writeFile(path.join(wikiDir(badWikiId), 'wiki.json'), 'null', 'utf8');
    assert.equal(await loadWiki(badWikiId), null);
    assert.deepEqual(await listWikis(), []);

    const badMeetingId = 'mtg_bad0001';
    await mkdir(meetingDir(badMeetingId), { recursive: true });
    await writeFile(path.join(meetingDir(badMeetingId), 'session.json'), '[]', 'utf8');
    assert.equal(await loadMeeting(badMeetingId), null);
    assert.deepEqual(await listMeetings(), []);
    assert.throws(() => meetingAudioPath(badMeetingId, '../escape.m4a'), /Invalid audio file name/);
  });
});

// ── Section 2: Displays, Window State, StagePlayer & Pacer ───────────────────

test('displays: classifyDisplayChange, parseSystemProfilerMirrored, and overlapping-bounds mirror fuse fail-closed', () => {
  assert.deepEqual(classifyDisplayChange('display-added'), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-removed'), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', ['bounds']), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', ['scaleFactor']), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', ['workArea', 'bounds']), {
    optimisticHide: true,
    debounceMs: 0,
  });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', []), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed'), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', ['workArea']), {
    optimisticHide: false,
    debounceMs: 300,
  });
  assert.deepEqual(classifyDisplayChange('startup'), { optimisticHide: false, debounceMs: 0 });

  const mirroredJson = JSON.stringify({
    SPDisplaysDataType: [
      {
        spdisplays_ndrvs: [
          { _name: 'Color LCD', spdisplays_mirror: 'spdisplays_on' },
          { _name: 'Projector', spdisplays_mirror: 'spdisplays_on' },
        ],
      },
    ],
  });
  const extendedJson = JSON.stringify({
    SPDisplaysDataType: [
      {
        spdisplays_ndrvs: [
          { _name: 'Color LCD', spdisplays_mirror: 'spdisplays_off' },
          { _name: 'External', spdisplays_mirror: 'spdisplays_off' },
        ],
      },
    ],
  });
  assert.equal(parseSystemProfilerMirrored(mirroredJson), true);
  assert.equal(parseSystemProfilerMirrored(extendedJson), false);
  assert.equal(parseSystemProfilerMirrored('Displays:\n  Mirror: On\n'), true);
  assert.equal(parseSystemProfilerMirrored('Displays:\n  Mirror: Off\n'), false);

  assert.equal(resolveMirrorFuseState(true, false, 'unknown', true), true);
  assert.equal(resolveMirrorFuseState(true, false, 'unknown', false), false);
  assert.equal(resolveMirrorFuseState(true, true, 'extended', true), false);

  const overlapping = [
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  ] as unknown as Electron.Display[];
  const extended = [
    { bounds: { x: 0, y: 0, width: 1512, height: 982 } },
    { bounds: { x: 1512, y: 0, width: 1920, height: 1080 } },
  ] as unknown as Electron.Display[];
  assert.equal(hasOverlappingDisplayBounds(overlapping), true);
  assert.equal(hasOverlappingDisplayBounds(extended), false);
});

test('displays: tri-state probeDisplayMirroring, follow-up coalescing, /usr/sbin/system_profiler path, and active mirrorFused preservation', async () => {
  assert.equal(SYSTEM_PROFILER_BIN, '/usr/sbin/system_profiler');

  const resolvers: Array<(v: DisplayMirrorProbe) => void> = [];
  let invocations = 0;
  const scheduled = createMirrorProbeScheduler(() => {
    invocations += 1;
    return new Promise<DisplayMirrorProbe>((resolve) => {
      resolvers.push(resolve);
    });
  });
  const s1 = scheduled();
  const s2 = scheduled();
  const s3 = scheduled();
  assert.equal(invocations, 1);
  assert.strictEqual(s2, s3);
  resolvers[0]('extended');
  assert.equal(await s1, 'extended');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(invocations, 2);
  resolvers[1]('mirrored');
  assert.deepEqual(await Promise.all([s2, s3]), ['mirrored', 'mirrored']);

  type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;
  let execCalls = 0;
  let nextBehavior: (cb: ExecCallback) => void = (cb) => cb(null, '{}', '');

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const displaysPath = require.resolve('./displays');
  const prevDisplays = require.cache[displaysPath];
  delete require.cache[displaysPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'child_process') {
      return {
        execFile: (_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
          execCalls += 1;
          nextBehavior(cb);
        },
      };
    }
    if (request === 'electron') {
      return {
        screen: {
          getAllDisplays: () => [],
          getPrimaryDisplay: () => ({ id: 1, internal: true }),
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const displays = require('./displays') as typeof import('./displays');
    const mirroredJson = JSON.stringify({
      SPDisplaysDataType: [{ spdisplays_ndrvs: [{ spdisplays_mirror: 'spdisplays_on' }] }],
    });
    nextBehavior = (cb) => cb(null, mirroredJson, '');
    assert.equal(await displays.probeDisplayMirroring(), 'mirrored');
    assert.equal(await displays.isAnyDisplayMirrored(), true);

    const extendedJson = JSON.stringify({
      SPDisplaysDataType: [{ spdisplays_ndrvs: [{ spdisplays_mirror: 'spdisplays_off' }] }],
    });
    nextBehavior = (cb) => cb(null, extendedJson, '');
    assert.equal(await displays.probeDisplayMirroring(), 'extended');
    assert.equal(await displays.isAnyDisplayMirrored(), false);

    const timeoutErr = Object.assign(new Error('Command timed out'), { killed: true, signal: 'SIGTERM' });
    nextBehavior = (cb) => cb(timeoutErr, '', '');
    assert.equal(await displays.probeDisplayMirroring(), 'unknown');
    assert.equal(await displays.isAnyDisplayMirrored(), false);

    nextBehavior = (cb) => cb(null, '   \n', '');
    assert.equal(await displays.probeDisplayMirroring(), 'unknown');

    const beforeCoalesce = execCalls;
    const pendingCbs: ExecCallback[] = [];
    nextBehavior = (cb) => {
      pendingCbs.push(cb);
    };
    const p1 = displays.probeDisplayMirroring();
    const p2 = displays.probeDisplayMirroring();
    const p3 = displays.probeDisplayMirroring();
    assert.equal(execCalls, beforeCoalesce + 1);
    pendingCbs[0](timeoutErr, '', '');
    assert.equal(await p1, 'unknown');
    await new Promise((r) => setImmediate(r));
    assert.equal(execCalls, beforeCoalesce + 2);
    pendingCbs[1](timeoutErr, '', '');
    assert.deepEqual(await Promise.all([p2, p3]), ['unknown', 'unknown']);
  } finally {
    modAny._load = origLoad;
    if (prevDisplays) require.cache[displaysPath] = prevDisplays;
    else delete require.cache[displaysPath];
  }

  assert.equal(resolveMirrorFuseState(true, false, 'mirrored'), true);
  assert.equal(resolveMirrorFuseState(true, true, 'unknown'), true);
  assert.equal(resolveMirrorFuseState(true, false, 'unknown'), false);
  assert.equal(resolveMirrorFuseState(true, true, 'extended'), false);
  assert.equal(resolveMirrorFuseState(false, true, 'mirrored'), false);
  assert.equal(resolveMirrorFuseState(false, true, 'unknown'), false);
});

test('P2-6: prepWindowBounds dynamically clamps minWidth/minHeight to workArea on low-res / high-DPI screens', async () => {
  const dir = await mkdtemp(path.join(tmpRoot, 'winstate-'));
  let mockWorkArea = { x: 0, y: 0, width: 853, height: 440 };

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const wsPath = require.resolve('./window-state');
  const prevWs = require.cache[wsPath];
  delete require.cache[wsPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: { getPath: () => dir },
        screen: {
          getCursorScreenPoint: () => ({ x: 10, y: 10 }),
          getDisplayNearestPoint: () => ({ workArea: mockWorkArea }),
          getDisplayMatching: () => ({ workArea: mockWorkArea }),
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const ws = require('./window-state') as typeof import('./window-state');

    const small = ws.prepWindowBounds();
    assert.equal(small.minWidth, 853);
    assert.equal(small.minHeight, 440);
    assert.equal(small.width, 853);
    assert.equal(small.height, 440);
    assert.ok(small.x >= mockWorkArea.x && small.x + small.width <= mockWorkArea.x + mockWorkArea.width);
    assert.ok(small.y >= mockWorkArea.y && small.y + small.height <= mockWorkArea.y + mockWorkArea.height);

    mockWorkArea = { x: 0, y: 0, width: 1092, height: 574 };
    const med = ws.prepWindowBounds();
    assert.equal(med.minWidth, 1080);
    assert.equal(med.minHeight, 574);
    assert.equal(med.width, 1080);
    assert.equal(med.height, 574);

    await writeFile(
      path.join(dir, 'window-state.json'),
      JSON.stringify({ version: 2, x: 50, y: 50, width: 1440, height: 900 }),
      'utf8',
    );
    mockWorkArea = { x: 0, y: 0, width: 853, height: 440 };
    const restoredSmall = ws.prepWindowBounds();
    assert.equal(restoredSmall.minWidth, 853);
    assert.equal(restoredSmall.minHeight, 440);
    assert.equal(restoredSmall.width, 853);
    assert.equal(restoredSmall.height, 440);

    mockWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
    const standard = ws.prepWindowBounds();
    assert.equal(standard.minWidth, 1080);
    assert.equal(standard.minHeight, 680);
    assert.equal(standard.width, 1440);
    assert.equal(standard.height, 900);
  } finally {
    modAny._load = origLoad;
    if (prevWs) require.cache[wsPath] = prevWs;
    else delete require.cache[wsPath];
  }
});

test('StagePlayer lifecycle: display probe skipping, fresh display lookup, pending open cancel, alwaysOnTop unplug, crash close, safe IDs & hiddenSlides', async () => {
  await withTempRoots('stage-lifecycle-', async (dir) => {
    const screenEmitter = new EventEmitter();
    const d1 = { id: 101, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true };
    const d2 = { id: 202, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false };
    let displays = [d1];
    let mirrorProbeCalls = 0;
    let mirrorGate: Promise<void> = Promise.resolve();

    const createdWindows: FakeStageWin[] = [];
    class FakeStageWin extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), { send: () => {}, focus: () => {} });
      destroyed = false;
      focused = true;
      simpleFs = false;
      showCount = 0;
      alwaysOnTopCalls: Array<{ flag: boolean; level?: string }> = [];
      boundsHistory: Array<Electron.Rectangle> = [];
      opts: Record<string, unknown>;

      constructor(opts: Record<string, unknown>) {
        super();
        this.opts = opts;
        if (typeof opts.width === 'number' && typeof opts.height === 'number') {
          this.boundsHistory.push({
            x: Number(opts.x ?? 0),
            y: Number(opts.y ?? 0),
            width: opts.width,
            height: opts.height,
          });
        }
        createdWindows.push(this);
      }
      isDestroyed() {
        return this.destroyed;
      }
      isFocused() {
        return this.focused;
      }
      setTitle() {}
      isSimpleFullScreen() {
        return this.simpleFs;
      }
      setSimpleFullScreen(v: boolean) {
        this.simpleFs = v;
      }
      setAlwaysOnTop(flag: boolean, level?: string) {
        this.alwaysOnTopCalls.push({ flag, level });
      }
      setVisibleOnAllWorkspaces() {}
      setBounds(b: Electron.Rectangle) {
        this.boundsHistory.push(b);
      }
      show() {
        this.showCount += 1;
      }
      moveTop() {}
      focus() {
        this.focused = true;
      }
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
          BrowserWindow: FakeStageWin,
          screen: Object.assign(screenEmitter, {
            getAllDisplays: () => displays,
            getPrimaryDisplay: () => d1,
            getDisplayMatching: () => d1,
          }),
          app: { getPath: () => dir },
        };
      }
      if (request === './displays') {
        return {
          findInternalDisplay: () => d1,
          isAnyDisplayMirrored: async () => {
            mirrorProbeCalls += 1;
            await mirrorGate;
            return false;
          },
        };
      }
      if (request === './pages') {
        return { loadPage: async () => {} };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { StagePlayer, cachedDeckPdfPath, syncedStageHtmlPath } = require('./stage') as typeof import('./stage');

      // 1. Safe non-hex deck ID accepted, path traversal rejected
      const safeId = 'studio-deck_01';
      await mkdir(path.join(deckDir(safeId), 'synced-stage'), { recursive: true });
      await writeFile(path.join(deckDir(safeId), 'slides.pdf'), buildMinimalPdf(1));
      await writeFile(path.join(deckDir(safeId), 'synced-stage', 'index.html'), '<html/>');
      assert.ok(cachedDeckPdfPath({ id: safeId } as Deck));
      assert.ok(syncedStageHtmlPath({ id: safeId } as Deck));
      assert.equal(cachedDeckPdfPath({ id: '../escape' } as Deck), null);
      assert.equal(syncedStageHtmlPath({ id: '../escape' } as Deck), null);

      const stage = new StagePlayer({ preload: '/tmp/preload.js' });

      // 2. Single display skips mirror probe; hiddenSlides resolves initial visible slide & skips hidden on step()
      await stage.startStudioHtml({
        studioId: 'st-single',
        htmlPath: '/tmp/a.html',
        name: 'Single',
        total: 5,
        fromSlide: 1,
        hiddenSlides: [1, 3],
      });
      assert.equal(mirrorProbeCalls, 0);
      assert.equal(stage.stageState()?.slide, 2);
      assert.deepEqual(stage.stageState()?.hiddenSlides, [1, 3]);
      stage.step(1);
      assert.equal(stage.stageState()?.slide, 4);
      stage.step(-1);
      assert.equal(stage.stageState()?.slide, 2);
      assert.equal(screenEmitter.listenerCount('display-added'), 1);

      // 3. Second start BEFORE ready-to-show while display2 connects does not show prematurely, and uses latest bounds
      displays = [d1, d2];
      await stage.startStudioHtml({ studioId: 'st-s2', htmlPath: '/tmp/b.html', name: 'B', total: 4, fromSlide: 2 });
      assert.equal(mirrorProbeCalls, 1);
      assert.equal(createdWindows[0].showCount, 0);
      createdWindows[0].emit('ready-to-show');
      assert.equal(createdWindows[0].showCount, 1);
      assert.deepEqual(createdWindows[0].boundsHistory.at(-1), d2.bounds);

      // 4. Blur while dual displays -> alwaysOnTop stays true; unplug external while unfocused releases alwaysOnTop on macOS
      createdWindows[0].focused = false;
      createdWindows[0].emit('blur');
      assert.equal(createdWindows[0].alwaysOnTopCalls.at(-1)?.flag, true);
      displays = [d1];
      screenEmitter.emit('display-removed');
      await new Promise((r) => setTimeout(r, 20));
      if (process.platform === 'darwin') {
        assert.equal(createdWindows[0].alwaysOnTopCalls.at(-1)?.flag, false);
      }

      // 5. render-process-gone auto-closes stage window and removes display-added listener
      let closedEvents = 0;
      stage.on('closed', () => {
        closedEvents += 1;
      });
      createdWindows[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
      assert.equal(stage.active, false);
      assert.equal(closedEvents, 1);
      assert.equal(screenEmitter.listenerCount('display-added'), 0);

      // 6. Unconditional close() and closeIfMatching() cancel pending async opens, and fresh display lookup runs post-probe
      displays = [d1, d2];
      let releaseGate!: () => void;
      mirrorGate = new Promise<void>((r) => {
        releaseGate = r;
      });
      const countBeforeCancel = createdWindows.length;
      const pCancel = stage.startStudioHtml({ studioId: 'st-cancel-1', htmlPath: '/tmp/a.html', name: 'A', total: 3 });
      assert.equal(stage.active, false);
      assert.equal(stage.isOpeningOrActive, true);
      stage.close();
      releaseGate();
      await pCancel;
      assert.equal(createdWindows.length, countBeforeCancel);
      assert.equal(stage.isOpeningOrActive, false);

      // Concurrent opens A then B -> closeIfMatching(A) matches A in pendingOpens Set
      mirrorGate = new Promise<void>((r) => {
        releaseGate = r;
      });
      const pA = stage.startStudioHtml({ studioId: 'st-a', htmlPath: '/tmp/a.html', name: 'A', total: 2 });
      const pB = stage.startStudioHtml({ studioId: 'st-b', htmlPath: '/tmp/b.html', name: 'B', total: 2 });
      await new Promise((r) => setImmediate(r));
      assert.equal(stage.closeIfMatching({ studioId: 'other-studio' }), false);
      assert.equal(stage.closeIfMatching({ studioId: 'st-a' }), true);
      releaseGate();
      await Promise.all([pA, pB]);
      assert.equal(createdWindows.length, countBeforeCancel);

      // Unplugging external display DURING mirror probe opens on remaining internal display
      mirrorGate = new Promise<void>((r) => {
        releaseGate = r;
      });
      const pFresh = stage.startStudioHtml({ studioId: 'st-fresh', htmlPath: '/tmp/a.html', name: 'A', total: 2 });
      await new Promise((r) => setImmediate(r));
      displays = [d1];
      releaseGate();
      await pFresh;
      assert.equal(createdWindows.length, countBeforeCancel + 1);
      assert.equal(createdWindows.at(-1)?.opts.x, 0);
      assert.equal(createdWindows.at(-1)?.opts.width, 1440);
      assert.equal(stage.closeIfStudio(), true);
      assert.equal(stage.active, false);
    } finally {
      modAny._load = origLoad;
      if (prevStage) require.cache[stagePath] = prevStage;
      else delete require.cache[stagePath];
      if (prevDisplays) require.cache[displaysPath] = prevDisplays;
      else delete require.cache[displaysPath];
    }
  });
});

test('Stage PDF helpers skip hidden slides and map original slide indices to PDF pages accurately', () => {
  const total = 4;
  const hidden = [2];
  const pdfPages = 3;

  assert.equal(resolveVisibleStageSlide(3, total, hidden, 1), 3);
  assert.equal(stagePdfPageForSlide(3, total, hidden, pdfPages), 2);
  assert.equal(stepStageSlide(3, 1, total, hidden), 4);
  assert.equal(stagePdfPageForSlide(4, total, hidden, pdfPages), 3);
  assert.equal(stepStageSlide(4, 1, total, hidden), 4);
  assert.equal(stepStageSlide(3, -1, total, hidden), 1);
  assert.equal(stagePdfPageForSlide(1, total, hidden, pdfPages), 1);
  assert.equal(resolveVisibleStageSlide(2, total, hidden, 1), 3);
  assert.equal(stagePdfPageForSlide(2, total, hidden, pdfPages), 2);
});

test('Pacer rising.since excludes manual pause, Pacer.finish() clears timer, and transcriber hardens local endpoint & WAV rounding', async () => {
  const origNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  try {
    const slides: DeckSlide[] = [
      { id: 's1', index: 1, title: 'S1', text: 'a', notes: '', hidden: false, status: 'done' },
      { id: 's2', index: 2, title: 'S2', text: 'b', notes: '', hidden: false, status: 'done' },
    ];
    const timing = makeTiming(slides, 120, 0);
    const deck: Deck = { id: 'pace-pause', name: 'p.pptx', sourcePath: '/tmp/p.pptx', model: 'm', updatedAt: '', slides, timing };
    const ppt: PptState = { kind: 'show', slide: 1, total: 2, name: 'p.pptx', path: '/tmp/p.pptx' };
    const pacer = new Pacer(() => ({ ppt, deck }));
    try {
      pacer.sync();
      if (pacer.state().phase !== 'talk') pacer.toggle();
      const internal = pacer as unknown as { timer: NodeJS.Timeout | undefined; tick: () => void };
      assert.notEqual(internal.timer, undefined);

      fakeNow += 95_000;
      internal.tick();
      assert.equal(pacer.hud()?.level, 'ok');

      pacer.toggle();
      fakeNow += 15_000;
      pacer.toggle();

      fakeNow += 2_000;
      internal.tick();
      assert.equal(pacer.hud()?.level, 'ok');

      fakeNow += 4_000;
      internal.tick();
      assert.notEqual(pacer.hud()?.level, 'ok');

      pacer.advance();
      assert.equal(pacer.state().phase, 'done');
      assert.equal(internal.timer, undefined);
    } finally {
      await pacer.close();
    }
  } finally {
    Date.now = origNow;
  }

  const pcm = new Int16Array(16).buffer;
  const wav = encodeWav(pcm, 16000.6);
  assert.equal(wav.readUInt32LE(24), 16001);
  assert.equal(wav.readUInt32LE(28), 32002);

  await resetSettings();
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
  assert.equal(fetchCalled, false);
});

// ── Section 3: LLM / Gemini / CLI / TTS / Dev Script Core Regressions ───────

test('Finding 6: geminiEffortsForModel restricts gemini-3-pro to low/high and unrelated 400 does not poison thinkingEffort', async () => {
  assert.deepEqual(geminiEffortsForModel('gemini-3-pro-preview', true), ['low', 'high']);
  assert.deepEqual(geminiEffortsForModel('gemini-3.0-pro', true), ['low', 'high']);
  assert.deepEqual(geminiEffortsForModel('gemini-3.1-pro-preview', true), ['low', 'medium', 'high']);
  assert.deepEqual(geminiEffortsForModel('gemini-3-flash-preview', true), ['low', 'medium', 'high']);
  assert.deepEqual(geminiEffortsForModel('gemini-2.0-flash', false), []);

  resetAgentCapabilityCachesForTest();
  const seenBodies: Array<Record<string, unknown>> = [];
  let callCount = 0;

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    callCount += 1;
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenBodies.push(parsed);
    if (callCount === 1) {
      return new Response(JSON.stringify({ error: { message: 'Invalid image payload format' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] })}\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as unknown as typeof fetch;

  await assert.rejects(
    () =>
      runAgentTurn('sys', [{ role: 'user', text: 'hello' }], [], {
        provider: 'gemini',
        model: 'gemini-3.1-pro-preview',
        apiKey: 'AIza-test-6',
        thinkingEffort: 'high',
        fetchImpl: mockFetch,
      }),
    /Invalid image payload format/,
  );
  assert.equal(callCount, 1);

  const res = await runAgentTurn('sys', [{ role: 'user', text: 'hello again' }], [], {
    provider: 'gemini',
    model: 'gemini-3.1-pro-preview',
    apiKey: 'AIza-test-6',
    thinkingEffort: 'high',
    fetchImpl: mockFetch,
  });
  assert.equal(res.text, 'ok');
  const genCfg = (seenBodies[1] as { generationConfig?: { thinkingConfig?: Record<string, unknown> } }).generationConfig;
  assert.equal(genCfg?.thinkingConfig?.thinkingLevel, 'high');
});

test('Finding 7: structured JSON generation passes thinkingEffort on Gemini and OpenAI paths when not fast', async () => {
  const openAiBody = JSON.parse(
    buildOpenAiJsonBody(
      'https://api.openai.com/v1',
      'o3',
      'sys',
      [{ text: 'slide prompt' }],
      { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] },
      { fast: false, thinkingEffort: 'high' },
    ),
  ) as Record<string, unknown>;
  assert.equal(openAiBody.reasoning_effort, 'high');

  const dashScopeBody = JSON.parse(
    buildOpenAiJsonBody(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'qwen3-max',
      'sys',
      [{ text: 'slide prompt' }],
      { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] },
      { fast: false, thinkingEffort: 'medium' },
    ),
  ) as Record<string, unknown>;
  assert.equal(dashScopeBody.enable_thinking, true);
  assert.equal(dashScopeBody.thinking_budget, 4096);

  const fastBody = JSON.parse(
    buildOpenAiJsonBody(
      'https://api.openai.com/v1',
      'o3',
      'sys',
      [{ text: 'fast card' }],
      { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] },
      { fast: true, thinkingEffort: 'high' },
    ),
  ) as Record<string, unknown>;
  assert.equal(fastBody.reasoning_effort, undefined);

  resetGeminiJsonCacheCapsForTest();
  resetGeminiExplicitCacheForTest();
  let capturedBody: Record<string, unknown> | null = null;
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const sse = `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ functionCall: { name: 'submit_result', args: { title: '结论标题' } } }] } }],
    })}\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as unknown as typeof fetch;

  const out = await generateGeminiJson<{ title: string }>(
    'gemini-3.1-pro-preview',
    'system prompt',
    [{ text: 'static deck brief' }, { text: 'slide 1 prompt' }],
    { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] },
    {
      apiKey: 'AIza-test-7',
      thinkingEffort: 'high',
      minChars: 999_999,
      fetchImpl: mockFetch,
    },
  );
  assert.equal(out.title, '结论标题');
  const genCfg = (capturedBody as { generationConfig?: { thinkingConfig?: Record<string, unknown> } } | null)?.generationConfig;
  assert.equal(genCfg?.thinkingConfig?.thinkingLevel, 'high');
  assert.equal(genCfg?.thinkingConfig?.includeThoughts, true);
});

test('SseReader preserves multi-byte UTF-8 at EOF, handles bare CR, and strips at most one leading space', () => {
  const reader = new SseReader();
  const encoder = new TextEncoder();
  const events = [...reader.push(encoder.encode('data:   indented\r\rdata: 你')), ...reader.end()];
  assert.deepEqual(events, ['  indented', '你']);
});

test('v0.1.1 & dev.mjs: speaker notes formatting, Codex -i resume args, Claude MCP_TOOL_TIMEOUT, and dev cached Auro.app pattern', async () => {
  const notes = formatCardsAsSpeakerNotes({
    guidance: {
      headline: '核心架构升级',
      flow: ['先看痛点', '再讲架构', '最后给量化收益'],
      keyFacts: ['7/24 稳定运行', 'CI/CD 提速 3 倍'],
      transition: '下面看落地节奏',
    },
    verbatim: {
      script: '我们通过 **CI/CD** 和 TCP/IP 专线实现 7/24 部署 / 详情见 https://auro.ai/docs/v1 和 /项目资料/架构.pdf，先看痛点 / 再看方案。',
      forSec: 25,
    },
  });
  assert.match(notes, /CI\/CD/);
  assert.match(notes, /TCP\/IP/);
  assert.match(notes, /7\/24/);
  assert.match(notes, /https:\/\/auro\.ai\/docs\/v1/);
  assert.match(notes, /\/项目资料\/架构\.pdf/);
  assert.match(notes, /先看痛点，再看方案/);
  assert.match(notes, /【讲演脉络】先看痛点 → 再讲架构 → 最后给量化收益/);

  const args = buildCodexResumeArgs(
    'thr-123',
    'mcp_servers.studio={url="http://127.0.0.1:9/mcp"}',
    'gpt-5.4',
    'medium',
    ['/tmp/a.png', '/tmp/b.jpg'],
  );
  const imgIdx1 = args.indexOf('-i');
  const jsonIdx = args.indexOf('--json');
  assert.ok(imgIdx1 > 0 && imgIdx1 < jsonIdx);
  assert.equal(args[imgIdx1 + 1], '/tmp/a.png');
  assert.equal(args[imgIdx1 + 2], '-i');
  assert.equal(args[imgIdx1 + 3], '/tmp/b.jpg');
  assert.equal(args[jsonIdx + 1], 'thr-123');

  const prevTimeout = process.env.MCP_TOOL_TIMEOUT;
  try {
    delete process.env.MCP_TOOL_TIMEOUT;
    assert.equal(buildClaudeEnv('/opt/homebrew/bin/claude').MCP_TOOL_TIMEOUT, '600000');
    process.env.MCP_TOOL_TIMEOUT = '900000';
    assert.equal(buildClaudeEnv('/opt/homebrew/bin/claude').MCP_TOOL_TIMEOUT, '900000');
  } finally {
    if (prevTimeout === undefined) delete process.env.MCP_TOOL_TIMEOUT;
    else process.env.MCP_TOOL_TIMEOUT = prevTimeout;
  }

  const devModuleUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'dev.mjs')).href;
  const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<{
    devRunningProcessPatterns: (root: string) => string[];
  }>;
  const { devRunningProcessPatterns } = await dynamicImport(devModuleUrl);
  const patterns = devRunningProcessPatterns('/workspace/auro');
  assert.equal(patterns.length, 2);
  const cachedMain = '/workspace/auro/node_modules/.cache/auro-dev/Auro.app/Contents/MacOS/Electron .';
  const cachedHelper =
    '/workspace/auro/node_modules/.cache/auro-dev/Auro.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper';
  assert.ok(patterns.some((p) => new RegExp(p).test(cachedMain)));
  assert.ok(!patterns.some((p) => new RegExp(p).test(cachedHelper)));
});

test('P3: tts-service caches audio/flac as .flac via atomic rename and passes Windows SAPI args via env vars', async () => {
  assert.equal(cacheExtForMime('audio/flac'), 'flac');
  assert.equal(cacheExtForMime('audio/x-flac'), 'flac');
  assert.equal(mimeForExt('.flac'), 'audio/flac');

  clearTtsMemoryCache();
  const fakeFlac = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(128, 0x42)]);
  let fetchCount = 0;
  const flacFetch = (async () => {
    fetchCount += 1;
    return new Response(new Uint8Array(fakeFlac), {
      status: 200,
      headers: { 'Content-Type': 'audio/flac' },
    });
  }) as typeof fetch;

  const ttsReq = {
    text: '测试 FLAC 缓存原子落盘',
    provider: 'openai' as const,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini-tts',
    voice: 'coral',
    apiKey: 'test-flac-key',
  };
  const first = await synthesizeScriptSpeech(ttsReq, { fetchImpl: flacFetch });
  assert.equal(first.mimeType, 'audio/flac');
  assert.equal(first.cached, false);
  assert.equal(fetchCount, 1);

  const cacheFiles = await readdir(process.env.TTS_CACHE_TEST_ROOT!);
  assert.equal(cacheFiles.filter((f) => f.endsWith('.tmp')).length, 0);
  assert.equal(cacheFiles.filter((f) => f.endsWith('.flac')).length, 1);

  clearTtsMemoryCache();
  const second = await synthesizeScriptSpeech(ttsReq, { fetchImpl: flacFetch });
  assert.equal(second.cached, true);
  assert.equal(second.mimeType, 'audio/flac');
  assert.equal(second.audioDataUrl, first.audioDataUrl);
  assert.equal(fetchCount, 1);

  const curlyPath = 'C:\\Users\\O\u2019Brien\u2018\u201a\u201b; calc.exe\\tts.txt';
  const escapedCurly = escapePowerShellSingleQuoted(curlyPath);
  assert.ok(escapedCurly.includes('\u2019\u2019'));
  assert.ok(escapedCurly.includes('\u2018\u2018'));
  assert.ok(escapedCurly.includes('\u201a\u201a'));
  assert.ok(escapedCurly.includes('\u201b\u201b'));

  const envInv = buildWindowsSapiEnvInvocation({
    textFilePath: curlyPath,
    outputWavPath: 'C:\\Users\\O\u2019Brien\\out.wav',
    voice: 'Microsoft Huihui Desktop',
  });
  assert.ok(!envInv.script.includes('O\u2019Brien'));
  assert.ok(!envInv.script.includes('calc.exe'));
  assert.ok(!envInv.script.includes('Microsoft Huihui Desktop'));
  assert.match(envInv.script, /\$env:AURO_TTS_TEXT_PATH/);
  assert.match(envInv.script, /\$env:AURO_TTS_WAV_PATH/);
  assert.match(envInv.script, /\$env:AURO_TTS_VOICE/);
  assert.equal(envInv.env[WINDOWS_SAPI_ENV_KEYS.textPath], curlyPath);
  assert.equal(envInv.env[WINDOWS_SAPI_ENV_KEYS.voice], 'Microsoft Huihui Desktop');

  const curlyTempDir = path.join(tmpRoot, 'win-tts-O\u2019Brien');
  await mkdir(curlyTempDir, { recursive: true });
  const fakeWav = pcm16ToWav(Buffer.alloc(320, 5), 24_000, 1);
  let capturedScript = '';
  let capturedEnv: NodeJS.ProcessEnv | undefined;
  const sapiRes = await synthesizeViaWindowsSapi(
    { text: '你好 Windows 语音', voice: 'Microsoft Huihui Desktop' },
    {
      tempDir: curlyTempDir,
      execFileImpl: async (_file, args, opts) => {
        const b64 = args[args.indexOf('-EncodedCommand') + 1];
        capturedScript = Buffer.from(b64, 'base64').toString('utf16le');
        capturedEnv = opts.env;
        const txtIn = opts.env[WINDOWS_SAPI_ENV_KEYS.textPath]!;
        const wavOut = opts.env[WINDOWS_SAPI_ENV_KEYS.wavPath]!;
        assert.equal(await readFile(txtIn, 'utf8'), '你好 Windows 语音');
        await writeFile(wavOut, fakeWav);
      },
    },
  );
  assert.equal(sapiRes.mimeType, 'audio/wav');
  assert.deepEqual(sapiRes.buffer, fakeWav);
  assert.ok(!capturedScript.includes('O\u2019Brien'));
  assert.ok(capturedEnv?.[WINDOWS_SAPI_ENV_KEYS.textPath]?.includes('O\u2019Brien'));
  assert.equal(capturedEnv?.[WINDOWS_SAPI_ENV_KEYS.voice], 'Microsoft Huihui Desktop');
});

// ── Section 4: PrepService, Deck Store, DeckScriptService, Card Generator & Data Manager ──

test('deck-sync matchSlides never double-pairs duplicate sid values to the same old slide', () => {
  const beforeSlides = [
    { index: 1, title: 'Intro', text: 'Alpha', notes: '', hidden: false, sid: 101 },
    { index: 2, title: 'Detail', text: 'Beta', notes: '', hidden: false, sid: 102 },
  ];
  const afterSlides = [
    { index: 1, title: 'Intro', text: 'Alpha', notes: '', hidden: false, sid: 101 },
    { index: 2, title: 'Intro Copy', text: 'Alpha Copy', notes: '', hidden: false, sid: 101 },
    { index: 3, title: 'Detail', text: 'Beta', notes: '', hidden: false, sid: 102 },
  ];
  const plan = matchSlides(beforeSlides, afterSlides);
  const usedFrom = plan.rows.map((r) => r.from).filter((f): f is number => f !== null);
  assert.equal(new Set(usedFrom).size, usedFrom.length);
  assert.equal(plan.rows[0].from, 1);
  assert.equal(plan.rows[1].from, null);
  assert.equal(plan.rows[2].from, 2);
});

test('P1-3: PrepService.updateCards snapshots deck/slidePos/slideId before save so deck switch mid-save never writes into another Studio project', async () => {
  await withTempRoots('prep-writeback-race-', async () => {
    let gateSave = false;
    let failSave = false;
    let releaseSave!: () => void;
    let saveStarted!: () => void;
    const savedDeckIds: string[] = [];

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './deck-store') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./deck-store');
        return {
          ...actual,
          saveDeck: async (deck: Deck) => {
            savedDeckIds.push(deck.id);
            if (failSave) throw new Error('disk full');
            if (gateSave) {
              saveStarted();
              await new Promise<void>((resolve) => {
                releaseSave = resolve;
              });
            }
            return actual.saveDeck(deck);
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService: IsoPrep } = require('./prep-service') as typeof import('./prep-service');
      const prep = new IsoPrep();
      const writebacks: Array<{ studioId: string; patch: PrepToStudioPatch }> = [];
      prep.setStudioWriteback(async (studioId, patch) => {
        writebacks.push({ studioId, patch });
      });
      const changedEvents: Array<string | null> = [];
      prep.on('changed', (state: { deck: Deck | null }) => {
        changedEvents.push(state.deck?.id ?? null);
      });

      const makeStudioDeck = (id: string, studioId: string, slideIds: string[]): Deck => ({
        id,
        name: `${id}.html`,
        sourcePath: `/nonexistent/${id}.html`,
        model: 'test-model',
        updatedAt: '',
        studio: { studioId, htmlPath: `/nonexistent/${id}.html`, slideIds, syncedAt: new Date().toISOString() },
        slides: slideIds.map((sid, idx) => ({
          index: idx + 1,
          title: `Slide ${sid}`,
          text: `Body ${sid}`,
          notes: '',
          hidden: false,
          status: 'done' as const,
          cards: makeCards(`旧稿 ${sid}`, `Old ${sid}`),
        })),
      });

      const deckA = makeStudioDeck('deck_a', 'studio-aaa', ['slide-a1', 'slide-a2']);
      const deckB = makeStudioDeck('deck_b', 'studio-bbb', ['slide-b1', 'slide-b2']);
      prep.deck = deckA;

      gateSave = true;
      const startedPromise = new Promise<void>((resolve) => {
        saveStarted = resolve;
      });
      const updatePromise = prep.updateCards(2, makeCards('Deck A 新口播稿', 'Deck A Updated'));
      await startedPromise;

      prep.deck = deckB;
      const eventsBeforeRelease = changedEvents.length;
      releaseSave();
      await updatePromise;

      assert.equal(writebacks.length, 1);
      assert.equal(writebacks[0].studioId, 'studio-aaa');
      assert.equal(writebacks[0].patch.slideId, 'slide-a2');
      assert.equal(writebacks[0].patch.slideIndex, 1);
      assert.equal(writebacks[0].patch.cards?.guidance.headline, 'Deck A Updated');
      assert.equal(writebacks[0].patch.cardsEdited, true);
      assert.equal(changedEvents.length, eventsBeforeRelease);
      assert.equal(deckB.slides[1].cards?.guidance.headline, 'Old slide-b2');

      gateSave = false;
      await prep.updateCards(1, makeCards('Deck B 新口播稿', 'Deck B Updated'));
      assert.equal(writebacks.length, 2);
      assert.equal(writebacks[1].studioId, 'studio-bbb');
      assert.equal(writebacks[1].patch.slideId, 'slide-b1');
      assert.equal(writebacks[1].patch.slideIndex, 0);
      assert.equal(changedEvents.at(-1), 'deck_b');

      failSave = true;
      await assert.rejects(() => prep.updateCards(1, makeCards('不应写入', 'Should Rollback')), /disk full/);
      assert.equal(writebacks.length, 2);
      assert.equal(deckB.slides[0].cards?.guidance.headline, 'Deck B Updated');
      assert.deepEqual(savedDeckIds, ['deck_a', 'deck_b', 'deck_b']);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

test('P1-2 & P1-25: Studio-linked deck is guarded in sync()/reread(), and updateCards/setTrim enforce expectedDeckId', async () => {
  await withTempRoots('prep-studio-guard-', async (dir) => {
    const deckId = 'ab12cd34ef56';
    const pdfPath = path.join(deckDir(deckId), 'slides.pdf');
    await mkdir(deckDir(deckId), { recursive: true });
    const pdfBytes = buildMinimalPdf(1);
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
    await saveDeck(
      {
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
      },
      { allowCreate: true },
    );

    let generatorCalls = 0;
    const prep = new PrepService({
      slideCardsGenerator: async () => {
        generatorCalls += 1;
        return makeCards('重写后的 Studio 第一页讲稿');
      },
    });
    await prep.openDeck(deckId);

    await prep.sync(true);
    assert.equal(prep.deck?.slides.length, 2);
    assert.equal(prep.deck?.slides[1].hidden, true);
    assert.equal(prep.deck?.slides[0].notes, 'STUDIO_ORIGINAL_NOTES');
    assert.match(prep.state().notice?.text ?? '', /PPT 创作坊/);

    await prep.regenerateSlide(1, '更精炼');
    assert.equal(generatorCalls, 1);
    assert.equal(prep.deck?.slides[0].cards?.verbatim.script, '重写后的 Studio 第一页讲稿');
    assert.deepEqual(await readFile(pdfPath), pdfBytes);

    // P1-25: mismatched expectedDeckId safely no-ops; matching deckId persists
    const guardId = 'aabbccddeeff';
    await saveDeck(
      {
        id: guardId,
        name: 'guard.pptx',
        sourcePath: path.join(dir, 'guard.pptx'),
        model: 'm',
        updatedAt: '',
        slides: [{ id: 's1', index: 1, title: 'S1', text: 'text', notes: '', hidden: false, status: 'done', cards: makeCards('初始稿') }],
      },
      { allowCreate: true },
    );
    await prep.openDeck(guardId);
    await prep.updateCards(1, makeCards('错串稿'), 'other-deck-id');
    await prep.setTrim(1, { priority: 'optional', brief: '错串略讲' }, 'other-deck-id');
    assert.equal(prep.deck?.slides[0].cards?.verbatim.script, '初始稿');
    assert.equal(prep.deck?.slides[0].trim, undefined);

    await prep.updateCards(1, makeCards('正确保存稿'), guardId);
    await prep.setTrim(1, { priority: 'optional', brief: '正确略讲' }, guardId);
    assert.equal(prep.state().deck?.slides[0].cards?.verbatim.script, '正确保存稿');
    assert.equal(prep.state().deck?.slides[0].trim?.brief, '正确略讲');
  });
});

test('P1-3: OpenAI vision mode skips per-slide vision for text PDFs with media hash, keeps it for PPTX media slides, and emits monotonic progress', async () => {
  await withTempRoots('prep-vision-routing-', async (dir) => {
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
      if (request === './llm') return { ...realLlm, usesCloudPdfUpload: () => false };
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
            cohesiveCalls.push({ part: params.part, indices: params.targetSlides.map((s) => s.index) });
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
        { id: pdfDeckId, name: 'report.pdf', sourcePath: path.join(dir, 'report.pdf'), model: 'gpt-4o-test', updatedAt: new Date().toISOString(), slides: pdfSlides },
        { allowCreate: true },
      );
      await pdfPrep.openDeck(pdfDeckId);
      await pdfPrep.generateDeckScripts({ mode: 'all', preserveEdited: false });
      assert.equal(pdfPerSlideCalls, 0);
      assert.equal(cohesiveCalls.length, 1);
      assert.equal(cohesiveCalls[0].part, 'cards');
      assert.deepEqual(cohesiveCalls[0].indices, [1, 2, 3]);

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
        { index: 1, title: '架构图页', text: '这一页有超过二十五个字的标题与正文说明，同时包含核心系统架构图表。', notes: '', hidden: false, media: 'pptx-chart-1', status: 'pending' },
        { index: 2, title: '增长曲线页', text: '这一页也有超过二十五个字的说明文字，并且页面内嵌了营收折线图表。', notes: '', hidden: false, media: 'pptx-chart-2', status: 'pending' },
        { index: 3, title: '纯文字结论页', text: '这一页只有清晰的文字结论，没有任何内嵌图片或图表，走纯文本连贯生成。', notes: '', hidden: false, media: '', status: 'pending' },
      ];
      ensureDeckSlideIds(pptxSlides);
      await saveDeck(
        { id: pptxDeckId, name: 'deck.pptx', sourcePath: path.join(dir, 'deck.pptx'), model: 'gpt-4o-test', updatedAt: new Date().toISOString(), slides: pptxSlides },
        { allowCreate: true },
      );
      await pptxPrep.openDeck(pptxDeckId);
      await pptxPrep.generateDeckScripts({ mode: 'all', preserveEdited: false });

      assert.deepEqual([...pptxPerSlideIndices].sort((a, b) => a - b), [1, 2]);
      assert.equal(cohesiveCalls.length, 2);
      assert.deepEqual(cohesiveCalls[0], { part: 'cards', indices: [3] });
      assert.deepEqual(cohesiveCalls[1], { part: 'script', indices: [1, 2, 3] });

      const multiStageEvents = progressEvents.filter((e) => e.total === 5);
      assert.ok(multiStageEvents.length >= 3);
      for (let i = 1; i < multiStageEvents.length; i++) {
        assert.ok(multiStageEvents[i].done >= multiStageEvents[i - 1].done);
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

test('P1-4 & P3: deck tombstones prevent resurrection across deck & script workspace, and sync blocks metadata writes while preserving concurrent updateCards', async () => {
  await withTempRoots('prep-tombstone-sync-', async (dir) => {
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
    await saveDeckScriptWorkspace(id, {
      activeSessionId: 'sess-1',
      sessions: [{ id: 'sess-1', channel: 'script', title: '讲稿优化', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [] }],
      scriptRevisions: {
        'slide-1': [{ revId: 'rev-1', createdAt: new Date().toISOString(), reason: '手动修改', source: 'manual', cards: makeCards('测试讲稿内容') }],
      },
    });
    assert.ok(await loadDeck(id));
    assert.equal((await loadDeckScriptWorkspace(id)).sessions.length, 1);
    assert.ok(await getDeckScriptRevision(id, 'slide-1', 'rev-1'));

    markDeckDeleted(id);
    assert.equal(isDeckDeleted(id), true);
    assert.equal(await loadDeck(id), null);
    assert.equal((await listDecks()).some((d) => d.id === id), false);
    assert.deepEqual(await loadDeckScriptWorkspace(id), { sessions: [], scriptRevisions: {} });
    assert.equal(await getDeckScriptRevision(id, 'slide-1', 'rev-1'), null);
    await assert.rejects(() => saveDeck(deck), /deleted/i);

    await saveDeck(deck, { allowCreate: true });
    assert.equal(isDeckDeleted(id), false);
    assert.ok(await loadDeck(id));
    assert.equal((await loadDeckScriptWorkspace(id)).sessions.length, 1);
    clearDeckDeleted(id);

    // PrepService.deleteDeck detaches & tombstones BEFORE trashItem finishes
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

      assert.equal(prep.deck, null);
      assert.equal(isoStore.isDeckDeleted(d2Id), true);
      await assert.rejects(() => isoStore.saveDeck(d2), /deleted/i);

      releaseTrash();
      assert.equal(await delPromise, true);
      assert.equal(existsSync(isoStore.deckDir(d2Id)), false);
    } finally {
      modAny._load = origLoad;
      if (prevStore) require.cache[storePath] = prevStore;
      else delete require.cache[storePath];
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }

    // Sync concurrency: block setBrief/setTrim while sync is reading, preserve concurrent updateCards
    const syncId = 'fedcba987654';
    const srcPdf = path.join(dir, 'sync-src.pdf');
    await writeFile(srcPdf, buildMinimalPdf(2));
    await saveDeck(
      {
        id: syncId,
        name: 'sync-src.pdf',
        sourcePath: srcPdf,
        model: 'm',
        updatedAt: '',
        slides: [
          { id: 's1', sid: 256, index: 1, title: '第一页架构', text: '旧正文第一页', notes: '', hidden: false, status: 'done', cards: makeCards('旧一页') },
          { id: 's2', sid: 257, index: 2, title: '第二页数据', text: '旧正文第二页', notes: '', hidden: false, status: 'done', cards: makeCards('旧二页') },
        ],
        brief: { background: 'ORIGINAL_BG', notes: '', files: [] },
      },
      { allowCreate: true },
    );

    const prevPrep2 = require.cache[prepPath];
    delete require.cache[prepPath];
    let inSync = false;
    let pausedOnce = false;
    let releaseRead!: () => void;
    const readPaused = new Promise<void>((resolve) => {
      const realPdfSlides = require('./pdf-slides') as typeof import('./pdf-slides');
      const realLlm = require('./llm') as typeof import('./llm');
      const realCardGen = require('./card-generator') as typeof import('./card-generator');
      modAny._load = function (request: string, parent: unknown, isMain: boolean) {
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
        if (request === './llm') return { ...realLlm, usesCloudPdfUpload: () => false };
        if (request === './card-generator') return { ...realCardGen, generateTrims: async () => new Map() };
        return origLoad.call(this, request, parent, isMain);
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

      await prep.setBrief({ background: 'STALE_OVERWRITE', notes: '', files: [] });
      await prep.setTrim(1, { priority: 'optional', brief: 'skip' });
      assert.equal(prep.deck?.brief?.background, 'ORIGINAL_BG');
      assert.equal(prep.deck?.slides[0].trim, undefined);

      await prep.updateCards(1, makeCards('用户手改第一页'));

      releaseRead();
      await syncPromise;

      assert.equal(prep.deck?.slides[0].cards?.verbatim.script, '用户手改第一页');
      assert.equal(prep.deck?.slides[1].cards?.verbatim.script, 'AI重生成-P2');
      assert.deepEqual(generatedIndices, [2]);
    } finally {
      modAny._load = origLoad;
      if (prevPrep2) require.cache[prepPath] = prevPrep2;
      else delete require.cache[prepPath];
    }
  });
});

test('P1-5 & P2-3: DeckScriptService stop() does not latch when idle, busy guards protect activeTurn, and all-failed attachments abort cleanly', async () => {
  await withTempRoots('deck-script-service-', async (dir) => {
    const deckId = '123456abcdef';
    const slides: DeckSlide[] = [
      { id: 's1', index: 1, title: '首页', text: '正文', notes: '', hidden: false, status: 'done', cards: makeCards('原始稿') },
    ];
    await saveDeck(
      { id: deckId, name: 'script-chat.pptx', sourcePath: path.join(dir, 'script-chat.pptx'), model: 'm', updatedAt: '', slides, timing: makeTiming(slides, 120, 0) },
      { allowCreate: true },
    );

    const prep = new PrepService({ slideCardsGenerator: async () => makeCards('重写稿') });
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
        if (agentRunningGate) await agentRunningGate;
        return { id: `msg-${agentRuns}`, role: 'assistant', kind: 'chat', text: `完成第 ${agentRuns} 轮`, createdAt: new Date().toISOString() };
      },
    });

    svc.stop();
    await svc.interject({ text: '请帮我润色首页讲稿' });
    assert.equal(agentRuns, 1);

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
    assert.equal((await svc.getState()).activeTurn?.id, 'turn-2');

    svc.stop();
    releaseAgent!();
    notifyAgentStarted = null;
    agentRunningGate = null;
    await chatPromise;

    await svc.interject({ text: '停止后的新一轮追问' });
    assert.equal(agentRuns, 3);

    const runsBefore = agentRuns;
    const msgCountBefore = (await svc.getState()).messages.length;
    await svc.sendChat({
      prompt: '',
      attachments: [
        { id: 'img-bad', kind: 'image', name: 'vector.svg', filePath: path.join(dir, 'vector.svg') },
        { id: 'doc-missing', kind: 'doc', name: 'gone.txt', filePath: path.join(dir, 'gone.txt') },
      ],
    });
    assert.equal(agentRuns, runsBefore);
    assert.equal((await svc.getState()).messages.length, msgCountBefore);
    assert.equal(prep.state().notice?.kind, 'warning');
    assert.match(prep.state().notice?.text ?? '', /以下附件未能附带/);
  });
});

test('P1-8: data-manager strips session.json per completed dir on partial failure, guards customStyles & appCache, and Pacer exposes boundDeckId', async () => {
  const root = await mkdtemp(path.join(tmpRoot, 'data-mgr-'));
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
  assert.equal(m1Session.hasAudio, false);
  assert.equal(m2Session.hasAudio, true);
  assert.equal(onMeetingsChangedCalls, 1);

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

  await clearStorageCategory('allCaches', {
    roots,
    guards: { decksBusy: () => true },
    getHttpCacheSize: async () => 16,
    clearHttpCache: async () => {},
  });
  assert.equal(existsSync(path.join(roots.ttsCache, 'clip.wav')), false);
  assert.equal(existsSync(path.join(roots.exportDir, 'tmp.pdf')), true);

  const slideList: DeckSlide[] = [{ id: 's1', index: 1, title: 'S1', text: 'text', notes: '', hidden: false, status: 'done' }];
  const deck: Deck = { id: 'pace-deck-1', name: 'demo.pptx', sourcePath: '/tmp/demo.pptx', model: 'm', updatedAt: '', slides: slideList, timing: makeTiming(slideList, 120, 0) };
  const ppt: PptState = { kind: 'edit', slide: 1, total: 1, name: 'demo.pptx', path: '/tmp/demo.pptx' };
  const pacer = new Pacer(() => ({ ppt, deck }));
  pacer.sync();
  assert.equal(pacer.boundDeckId, 'pace-deck-1');
  pacer.forget('pace-deck-1');
  assert.equal(pacer.boundDeckId, null);
  await pacer.close();
});

test('P2-4: card-generator normalizers and cohesive generator clean malformed AI slashes and excess bold spans', async () => {
  const noisy = '业务人员看不懂 / 也很难直接拿来用。**一** **二** **三** **四** **五**。';
  const card = normalizeSlideCardsResponse({ guidance: { headline: '标题' }, verbatim: { script: noisy } }, 2);
  assert.equal(card.verbatim.script.includes(' / '), false);
  assert.ok((card.verbatim.script.match(/\*\*[^*]+\*\*/g) ?? []).length <= 2);

  const scriptOnly = normalizeScriptResponse({ script: noisy }, 2);
  assert.equal(scriptOnly.includes(' / '), false);
  assert.ok((scriptOnly.match(/\*\*[^*]+\*\*/g) ?? []).length <= 2);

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
  assert.equal(typeof generateDeckCardsCohesive, 'function');
});

test('P2-7: PrepService.sync() and prepare() honor stop() across exportPresentationPdf and clean up temp files', async () => {
  await withTempRoots('prep-stop-export-', async (dir) => {
    let exportCalls = 0;
    let generateCalls = 0;
    let onExportStarted: (() => void) | null = null;
    let releaseExport: (() => void) | null = null;

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './ppt-export') {
        return {
          exportPresentationPdf: async (_src: string, dest: string) => {
            exportCalls += 1;
            await writeFile(dest, Buffer.from('%PDF-1.4 NEW-STAGED-EXPORT'));
            onExportStarted?.();
            await new Promise<void>((resolve) => {
              releaseExport = resolve;
            });
          },
          findPresentation: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
          listPresentations: async () => [],
          openInPowerPoint: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
        };
      }
      if (request === './pptx-text') {
        return { readSlides: async () => [{ index: 1, title: '新标题', text: '改动后的正文内容', notes: '', hidden: false }] };
      }
      if (request === './card-generator') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./card-generator');
        return {
          ...actual,
          generateSlideCards: async () => {
            generateCalls += 1;
            return makeCards('s', 'h');
          },
        };
      }
      if (request === './llm') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./llm');
        return { ...actual, usesCloudPdfUpload: () => false };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { deckDir: isoDeckDir, deckIdFor, loadDeck: isoLoadDeck, saveDeck: isoSaveDeck } = require('./deck-store') as typeof import('./deck-store');
      const { PrepService: IsoPrep } = require('./prep-service') as typeof import('./prep-service');

      const fakePptx = path.join(dir, 'demo.pptx');
      await writeFile(fakePptx, Buffer.from('fake-pptx'));
      const deckId = deckIdFor(fakePptx);
      await isoSaveDeck({
        id: deckId,
        name: 'demo.pptx',
        sourcePath: fakePptx,
        model: 'test-model',
        updatedAt: '2026-01-01T00:00:00.000Z',
        pdfExportedAt: 123456,
        slides: [{ index: 1, title: '旧标题', text: '旧正文内容', notes: '', hidden: false, status: 'done', cards: makeCards('旧口播', '旧要点') }],
      });
      const existingPdfPath = path.join(isoDeckDir(deckId), 'slides.pdf');
      await writeFile(existingPdfPath, Buffer.from('%PDF-1.4 ORIGINAL-PDF'));

      const prep = new IsoPrep();
      await prep.openDeck(deckId);

      const syncStarted = new Promise<void>((resolve) => {
        onExportStarted = resolve;
      });
      const syncPromise = prep.sync(true);
      await syncStarted;
      prep.stop();
      releaseExport!();
      await syncPromise;

      assert.equal(exportCalls, 1);
      assert.equal(generateCalls, 0);
      assert.equal(await readFile(existingPdfPath, 'utf8'), '%PDF-1.4 ORIGINAL-PDF');
      assert.equal((await isoLoadDeck(deckId))?.slides[0]?.title, '旧标题');
      assert.equal((await readdir(isoDeckDir(deckId))).some((f) => f.endsWith('.tmp')), false);

      const prepStarted = new Promise<void>((resolve) => {
        onExportStarted = resolve;
      });
      const prepPromise = prep.prepare(fakePptx, 600, 300);
      await prepStarted;
      prep.stop();
      releaseExport!();
      await prepPromise;

      assert.equal(exportCalls, 2);
      assert.equal(generateCalls, 0);
      assert.equal(await readFile(existingPdfPath, 'utf8'), '%PDF-1.4 ORIGINAL-PDF');
      assert.equal((await readdir(isoDeckDir(deckId))).some((f) => f.endsWith('.tmp')), false);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

// ── Section 5: Studio, Wiki & Meeting Core Regressions ───────────────────────

test('StudioService ignores stale updateBrief/updateSectionHtml writes for wrong expectedProjectId and blocks interject after stop', async () => {
  await withTempRoots('studio-stale-interject-', async () => {
    const agentCtrl: { release: (() => void) | null } = { release: null };
    let markStarted!: () => void;
    const agentStarted = new Promise<void>((r) => {
      markStarted = r;
    });
    let agentCalls = 0;
    const svc = new StudioService({
      agentRunner: async (params) => {
        agentCalls += 1;
        markStarted();
        if (!params.signal.aborted) {
          await new Promise<void>((resolve) => {
            agentCtrl.release = resolve;
            params.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return {
          id: `m-${agentCalls}`,
          role: 'assistant',
          createdAt: new Date().toISOString(),
          text: 'done',
        };
      },
    });

    const pA = await svc.createProject('Project A');
    await svc.updateBrief({ background: 'Background A' }, pA.id);
    assert.equal(svc.project?.brief.background, 'Background A');

    const pB = await svc.createProject('Project B');
    assert.equal(svc.project?.id, pB.id);

    await svc.updateBrief({ background: 'Stale A draft' }, pA.id);
    assert.equal(svc.project?.brief.background, '');

    await svc.updateSectionHtml(0, '<section>Stale</section>', 'stale', pA.id);
    assert.equal(svc.project?.slides.length, 0);

    const runPromise = svc.sendChat({ prompt: 'Hello' });
    await agentStarted;
    svc.stop();
    const interjectRes = await svc.interject({ text: 'Should not restart after stop' });
    agentCtrl.release?.();
    await runPromise;
    assert.equal(interjectRes.queued, false);
    assert.equal(agentCalls, 1);
  });
});

test('ppt-styles legacy aliases, cobalt-white empty conclusion, chapter-bar/logo idempotency, and StudioService.applyTweaks alias normalization', async () => {
  await withTempRoots('ppt-styles-aliases-', async () => {
    assert.equal(resolveValidStyleId('custom-tpl-4bba35ef882b'), 'cobalt-white');
    assert.equal(resolveValidStyleId('custom-tpl-5e46b79030e6'), 'obsidian-editorial');
    assert.equal(resolveValidStyleId('custom-tpl-e2df78539a89'), 'teal-paper');
    assert.equal(resolveValidStyleId('custom-tpl-eeb09ed9ab80'), 'ink-grid');
    assert.equal(resolveValidStyleId('non-existent-style'), null);

    const shell = buildStandardPageShell('cobalt-white', 0, 5, {
      chapter: '第一章',
      title: '架构总览',
      conclusion: '',
      brandName: 'Auro',
      projectName: '测试项目',
    });
    assert.doesNotMatch(shell, /data-studio-role="conclusion-bar"/);
    assert.equal((shell.match(/<div\b/gi) ?? []).length, (shell.match(/<\/div>/gi) ?? []).length);

    const chapterHtml = `<section data-layout="chapter"><div data-studio-role="chapter-bar"><div>old1</div><div>old2</div></div></section>`;
    const r1 = reconcileDeckChrome([chapterHtml, chapterHtml], 'cobalt-white', { brandName: 'Auro' });
    const r2 = reconcileDeckChrome(r1, 'cobalt-white', { brandName: 'Auro' });
    assert.equal(r1[0], r2[0]);
    assert.equal((r2[0].match(/<div\b/gi) ?? []).length, (r2[0].match(/<\/div>/gi) ?? []).length);

    for (const styleId of ['cobalt-white', 'obsidian-editorial', 'teal-paper', 'ink-grid'] as const) {
      const s1 = buildStandardPageShell(styleId, 0, 12, {
        chapter: 'Ch1',
        title: 'T1',
        conclusion: 'C1',
        brandName: 'Auro',
        projectName: 'Proj',
      });
      const reconciled = reconcileDeckChrome([s1, s1, s1], styleId, {
        brandName: 'Auro',
        projectName: 'Proj',
        logoAsset: 'assets/custom-logo.png',
      });
      assert.match(reconciled[0], /data-studio-logo="1"[^>]*src="assets\/custom-logo\.png"/);
      if (styleId === 'cobalt-white' || styleId === 'teal-paper') {
        assert.match(reconciled[0], /03/);
      }
    }

    const saved = saveCustomStylePackage({
      styleId: 'custom-tpl-4bba35ef882b',
      name: 'Cobalt Fork',
      vibe: 'Test',
      suitableFor: 'Test',
      accentColor: '#1B1AB4',
      pageBg: '#FFFFFF',
      styleMd: '# Spec',
      shellHtml: '<section data-layout="content"><!-- CONTENT_AREA --></section>',
      layouts: [
        {
          meta: { id: 'cover', name: '封面', usage: '封面', capacity: '1', images: '无' },
          sectionHtml: '<section data-layout="cover"><h1>Hi</h1></section>',
        },
      ],
    });
    assert.notEqual(saved.id, 'custom-tpl-4bba35ef882b');
    assert.notEqual(saved.id, 'cobalt-white');
    assert.equal(saved.source, 'custom');

    const svc = new StudioService();
    await svc.createProject('Legacy Alias Tweak Test', 'azure-white');
    await svc.applyTweaks({ styleId: 'custom-tpl-4bba35ef882b' as never });
    assert.equal(svc.project?.outline?.styleId, 'cobalt-white');
  });
});

test('P3: studio-store rolls project.json.bak and recovers automatically with warning when project.json is corrupted', async () => {
  await withTempRoots('studio-bak-recovery-', async () => {
    const projId = 'bakrecov01';
    const project = await makeAuditStudioProject(projId);
    project.title = '第一版标题';
    await rm(path.join(studioProjectDir(projId), 'project.json.bak'), { force: true });
    await saveStudioProject(project);

    const primaryPath = path.join(studioProjectDir(projId), 'project.json');
    const backupPath = path.join(studioProjectDir(projId), 'project.json.bak');
    assert.equal(existsSync(primaryPath), true);
    assert.equal(existsSync(backupPath), true);

    project.title = '第二版标题';
    await saveStudioProject(project);
    const bakBefore = JSON.parse(await readFile(backupPath, 'utf8')) as StudioProject;
    assert.equal(bakBefore.title, '第一版标题');

    await writeFile(primaryPath, '{"id": "bakrecov01", "slides": [BROKEN', 'utf8');

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    let recovered: StudioProject | null = null;
    try {
      recovered = await loadStudioProject(projId);
    } finally {
      console.warn = origWarn;
    }

    assert.ok(recovered);
    assert.equal(recovered.title, '第一版标题');
    assert.ok(warnings.some((w) => w.includes('project.json.bak') && w.includes(projId)));

    recovered.title = '第三版标题';
    await saveStudioProject(recovered);
    const bakAfter = JSON.parse(await readFile(backupPath, 'utf8')) as StudioProject;
    assert.equal(bakAfter.title, '第一版标题');
    const loadedV3 = await loadStudioProject(projId);
    assert.equal(loadedV3?.title, '第三版标题');
  });
});

test('StudioService writeback, frozen stage snapshot, reorder renumbering, crop cache invalidation, inline attachments & atomic sync rollback', async () => {
  await withTempRoots('studio-sync-audit-', async (dir) => {
    // 1. Deleted slide writeback must never overwrite another slide by index
    const proj1 = await makeAuditStudioProject('audita100001');
    const svc1 = new StudioService();
    svc1.project = proj1;
    svc1.project.slides = svc1.project.slides.filter((s) => s.id !== 's-b');
    await saveStudioProject(svc1.project);
    assert.equal(
      await svc1.applyPrepWriteback(proj1.id, { slideId: 's-b', slideIndex: 0, cards: makeCards('误写覆盖稿', '误写覆盖稿'), cardsEdited: true }),
      false,
    );
    assert.equal(
      await svc1.applyPrepWriteback(proj1.id, { slideId: 's-b', slideIndex: 1, cards: makeCards('误写覆盖稿', '误写覆盖稿'), cardsEdited: true }),
      false,
    );
    assert.equal(svc1.project.slides[0].cards?.guidance.headline, 'A页原稿');
    assert.equal(svc1.project.slides[1].cards?.guidance.headline, 'C页原稿');

    // 2. syncToPrep writes frozen stage snapshot so unsynced Studio reorders never leak into Prep Stage
    const proj2 = await makeAuditStudioProject('audita100002');
    const svc2 = new StudioService({
      pdfExporter: async (_studioId, outPath) => {
        await writeFile(outPath, '%PDF-1.4 synced-snapshot');
      },
    });
    svc2.project = proj2;
    const deckId2 = await svc2.syncToPrep(true);
    assert.ok(deckId2);
    const deck2 = (await loadDeck(deckId2!))!;
    const snapshotHtml = syncedStageHtmlPath(deck2);
    assert.ok(snapshotHtml && existsSync(snapshotHtml));
    const syncedUrl = syncedStageHtmlUrl(deck2);
    assert.ok(syncedUrl && syncedUrl.includes(`/synced/${deckId2}/index.html`));

    const [a2, b2, c2] = svc2.project!.slides;
    svc2.project!.slides = [b2, a2, c2];
    await saveStudioProject(svc2.project!);
    await writeDeckHtmlFromProject(svc2.project!);

    const liveHtml = await readFile(studioDeckHtmlPath(proj2.id), 'utf8');
    assert.ok(liveHtml.indexOf('SLIDE-B-MARKER') < liveHtml.indexOf('SLIDE-A-MARKER'));
    const resolvedStageFile = resolveStudioUrlToFilePath(syncedUrl!);
    assert.equal(resolvedStageFile, realpathSync(snapshotHtml!));
    const frozenHtml = await readFile(resolvedStageFile!, 'utf8');
    assert.ok(frozenHtml.indexOf('SLIDE-A-MARKER') < frozenHtml.indexOf('SLIDE-B-MARKER'));

    await rm(path.join(deckDir(deckId2!), 'synced-stage'), { recursive: true, force: true });
    assert.equal(syncedStageHtmlUrl(deck2), null);

    // 3. Reorder records deck.renumbered so earlier rehearsal durations stay on the moved slide
    const proj3 = await makeAuditStudioProject('audita100003');
    const svc3 = new StudioService({
      pdfExporter: async (_studioId, outPath) => {
        await writeFile(outPath, '%PDF-1.4 reorder-test');
      },
    });
    svc3.project = proj3;
    const deckId3 = await svc3.syncToPrep(true);
    const run: Rehearsal = {
      startedAt: Date.now() - 10_000,
      deckName: '发布前专项回归测试.pdf',
      talkSec: 300,
      talkElapsedSec: 95,
      qaSec: 120,
      qaElapsedSec: 0,
      slides: [
        { index: 1, plannedSec: 80, actualSec: 80, visits: 1 },
        { index: 2, plannedSec: 40, actualSec: 15, visits: 1 },
        { index: 3, plannedSec: 60, actualSec: 0, visits: 0 },
      ],
    };
    const runId = await saveRehearsal(deckId3!, run);
    const [a3, b3, c3] = svc3.project!.slides;
    svc3.project!.slides = [b3, a3, c3];
    await saveStudioProject(svc3.project!);
    await svc3.syncToPrep(true);
    const syncedDeck3 = (await loadDeck(deckId3!))!;
    assert.equal(syncedDeck3.renumbered?.length, 1);
    assert.deepEqual(syncedDeck3.renumbered![0].to, { 1: 2, 2: 1, 3: 3 });
    const loadedRun = (await loadRehearsal(deckId3!, runId, syncedDeck3.renumbered))!;
    const bySlide = new Map(loadedRun.slides.map((s) => [s.index, s.actualSec]));
    assert.equal(bySlide.get(1), 15);
    assert.equal(bySlide.get(2), 80);
    const learned = learnedFrom(renumbered(run, syncedDeck3.renumbered), syncedDeck3.timing!);
    assert.equal(learned[1], 15);
    assert.equal(learned[2], 80);

    // 4. Image crop edit in .image-slots.state.json invalidates PDF cache
    const proj4 = await makeAuditStudioProject('audita100004');
    let pdfExports = 0;
    const svc4 = new StudioService({
      pdfExporter: async (_studioId, outPath) => {
        pdfExports += 1;
        await writeFile(outPath, `%PDF-1.4 crop-v${pdfExports}`);
      },
    });
    svc4.project = proj4;
    await svc4.syncToPrep(true);
    assert.equal(pdfExports, 1);
    await svc4.syncToPrep(true);
    assert.equal(pdfExports, 1);
    await writeDeckSidecar(proj4.id, '.image-slots.state.json', JSON.stringify({ hero: { u: 'assets/hero.png', ox: 35, oy: 60, z: 1.4 } }));
    assert.ok((await svc4.previewSyncToPrep()).changedCount >= 1);
    await svc4.syncToPrep(true);
    assert.equal(pdfExports, 2);

    // 5. sendChat ingests inline image & doc attachments directly
    const proj5 = await makeAuditStudioProject('audita100009');
    const notePath = path.join(dir, 'direct-note.md');
    await writeFile(notePath, '# 直接附加文档\n核心结论：Q4 转化率提升 38%', 'utf8');
    let capturedPrompt = '';
    const svc5 = new StudioService({
      agentRunner: async (params) => {
        capturedPrompt = params.userPrompt;
        return { id: 'm-reply-att', role: 'assistant', createdAt: new Date().toISOString(), text: '已收到图片与文档。', runStatus: 'done' };
      },
    });
    svc5.project = proj5;
    const tinyPngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    await svc5.sendChat({
      prompt: '',
      attachments: [
        { id: 'att-img-1', kind: 'image', name: 'architecture.png', dataUrl: tinyPngDataUrl },
        { id: 'att-doc-1', kind: 'doc', name: 'direct-note.md', filePath: notePath },
      ],
    });
    assert.ok(svc5.project!.brief.files.some((f) => f.name === 'direct-note.md'));
    assert.ok(svc5.project!.uploadedImages?.some((img) => img.name === 'architecture.png'));
    const userMsg = svc5.project!.messages.find((m) => m.role === 'user');
    assert.equal(userMsg?.attachments?.length, 2);
    assert.ok(userMsg?.attachments?.[0].assetRelPath?.startsWith('assets/'));
    assert.ok(capturedPrompt.includes('architecture.png') && capturedPrompt.includes('direct-note.md'));

    // 6. P2 #6 polish writeback aligns sync fingerprints; P2 #8 failed saveDeck rolls back PDF & synced-stage
    const proj6 = await makeAuditStudioProject('st_polish_atomic');
    const polishedCards = makeCards('去 AI 腔后的自然口播稿内容。', '精修开头');
    let failDeckSave = false;
    let pdfVersion = 'V1_PDF_BYTES';
    const svc6 = new StudioService({
      pdfExporter: async (_pid, outPdfPath) => {
        await writeFile(outPdfPath, Buffer.from(pdfVersion));
      },
      deckSaver: async (deck: Deck, opts) => {
        if (failDeckSave) throw new Error('ENOSPC: simulated disk full');
        return saveDeck(deck, opts);
      },
    });
    await svc6.openProject(proj6.id);
    const deckId6 = (await svc6.syncToPrep())!;
    assert.equal(
      await svc6.applyPrepWriteback(proj6.id, { cardsBySlideId: { 's-a': { cards: polishedCards, edited: false } } }),
      true,
    );
    await svc6.syncToPrep();
    assert.equal((await loadDeck(deckId6))?.slides[0].cards?.verbatim.script, polishedCards.verbatim.script);
    assert.equal((await loadStudioProject(proj6.id))?.slides[0].cards?.verbatim.script, polishedCards.verbatim.script);

    const pdfPath6 = path.join(deckDir(deckId6), 'slides.pdf');
    const stageHtmlPath6 = path.join(deckDir(deckId6), 'synced-stage', 'index.html');
    assert.equal(await readFile(pdfPath6, 'utf8'), 'V1_PDF_BYTES');
    assert.match(await readFile(stageHtmlPath6, 'utf8'), /SLIDE-A-MARKER/);

    const loadedProj6 = (await loadStudioProject(proj6.id))!;
    loadedProj6.slides[0].sectionHtml = '<section><h1>V2_VISUAL_MARKER</h1></section>';
    loadedProj6.slides[0].cards = makeCards('第二版讲稿', 'V2 要点');
    await saveStudioProject(loadedProj6);
    await writeDeckHtmlFromProject(loadedProj6);
    await svc6.openProject(proj6.id);
    pdfVersion = 'V2_PDF_BYTES';
    failDeckSave = true;
    assert.equal(await svc6.syncToPrep(), undefined);
    assert.equal(await readFile(pdfPath6, 'utf8'), 'V1_PDF_BYTES');
    assert.match(await readFile(stageHtmlPath6, 'utf8'), /SLIDE-A-MARKER/);
    assert.doesNotMatch(await readFile(stageHtmlPath6, 'utf8'), /V2_VISUAL_MARKER/);
    assert.equal((await loadDeck(deckId6))?.slides[0].cards?.verbatim.script, polishedCards.verbatim.script);
  });
});

test('WikiService lifecycle: open:false, archive/pin guard, init protection, delete rollback, QA gaps, conflict guard & session isolation', async () => {
  await withTempRoots('wiki-core-regressions-', async () => {
    // 1. open:false, archive blocks pinning, captureQaDraftsIntoWiki keeps question-only gaps
    const ws = new WikiService();
    const w1 = await ws.create({ name: 'Alpha Space' });
    assert.equal(ws.state().activeWiki?.id, w1.id);
    const w2 = await ws.create({ name: 'Beta Space', open: false });
    assert.equal(ws.state().activeWiki?.id, w1.id);
    await ws.updateMeta(w2.id, { archived: true });
    const afterPin = await ws.updateMeta(w2.id, { pinned: true });
    assert.equal(afterPin?.archived, true);
    assert.equal(afterPin?.pinned, undefined);

    const captureRes = await captureQaDraftsIntoWiki(w1, [
      { question: '300 路并发下主备机房容灾切换耗时多少？', lead: '', items: [], badge: '待补方案' },
    ]);
    assert.equal(captureRes.created, 1);
    assert.match(captureRes.items[0].question, /300 路并发/);

    // 2. P1-1: wiki.init preserves startup page edits and does not resurrect deleted wikis
    await ws.updatePage(w1.id, 'stance-and-redlines', '# 最新立场\n不可松口底线：必须私有化部署。');
    await ws.delete(w2.id);
    await ws.init();
    assert.equal(ws.state().wikis.some((w) => w.id === w1.id), true);
    assert.equal(ws.state().wikis.some((w) => w.id === w2.id), false);
    const reloadedW1 = await loadWiki(w1.id);
    assert.match(reloadedW1?.pages.find((p) => p.slug === 'stance-and-redlines')?.markdown ?? '', /不可松口底线/);
    assert.equal(await loadWiki(w2.id), null);

    // 3. P2 #7: sendChat rejects invalid/deleted explicit sessionId without cross-session pollution
    const storeBefore = await loadWikiChatStore(w1.id);
    const validSessionId = storeBefore.sessions[0].id;
    await assert.rejects(
      () => ws.chat({ wikiId: w1.id, prompt: '发给已删除会话的消息', sessionId: 'chat_deleted_does_not_exist' }),
      /不存在或已被删除/,
    );
    const storeAfter = await loadWikiChatStore(w1.id);
    assert.equal(storeAfter.sessions.find((s) => s.id === validSessionId)?.messages.length, 0);

    // 4. P1 #4: WikiService.delete rolls back deletedIds on trash failure
    const failingDelSvc = new WikiService(undefined, undefined, async () => {
      throw new Error('EPERM: failed to move to trash');
    });
    const protectedWiki = await failingDelSvc.create({ name: '不可删保护项目' });
    await assert.rejects(() => failingDelSvc.delete(protectedWiki.id), /EPERM/);
    const reopened = await failingDelSvc.openWiki(protectedWiki.id);
    assert.equal(reopened?.id, protectedWiki.id);
    await failingDelSvc.updatePage(protectedWiki.id, 'facts-and-metrics', '# 核心数据与事实\n\n- 99.95%\n');
    assert.match((await loadWiki(protectedWiki.id))?.pages.find((p) => p.slug === 'facts-and-metrics')?.markdown ?? '', /99\.95%/);

    // 5. P2 #5: applyConflictResolution rejects destructive single-sentence LLM overwrite
    const existingBody = [
      '# 核心数据与事实',
      '',
      '- 某三甲医院上线 6 个月，日均处理影像 1800 例，医生采纳率 91.2% [来源: 医院试点报告]',
      '- 支持全院私有化国产算力部署，平均首字延迟低于 420ms，通过三级等保测评 [来源: 安全架构白皮书]',
      '- 上线周期原表述为 8 周完成全流程对接与培训交付 [来源: 历史商务方案]',
    ].join('\n');
    const conflictWiki: WikiDetail = {
      id: 'wiki_conflict_guard',
      name: '冲突防覆盖测试',
      description: '',
      accentColor: '#1a56c2',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      pages: [
        { slug: 'stance-and-redlines', title: '立场与底线红线', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
        { slug: 'facts-and-metrics', title: '核心数据与事实', summary: '', updatedAt: new Date().toISOString(), markdown: existingBody },
        { slug: 'product-and-tech', title: '产品与技术架构', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
        { slug: 'objections-and-comp', title: '竞品与异议拆解', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
      ],
      rawSources: [],
      qaItems: [],
      conflicts: [
        {
          id: 'cf_1',
          pageSlug: 'facts-and-metrics',
          topic: '上线周期',
          existingClaim: '上线周期 8 周',
          existingSource: '历史商务方案',
          incomingClaim: '上线周期缩短至 4 周',
          incomingSource: '2026 最新交付口径',
          createdAt: new Date().toISOString(),
        },
      ],
      chatMessages: [],
      chatSessions: [],
      activeChatSessionId: '',
      logTail: '',
    };
    const destructiveLlm: WikiLlmCaller = async () =>
      ({ markdown: '- 上线周期缩短至 4 周 [来源: 2026 最新交付口径]' }) as never;
    const resolved = await applyConflictResolution(conflictWiki, 'cf_1', 'adopt', destructiveLlm);
    assert.ok(resolved);
    const factsPage = conflictWiki.pages.find((p) => p.slug === 'facts-and-metrics')!;
    assert.match(factsPage.markdown, /1800 例/);
    assert.match(factsPage.markdown, /医院试点报告/);
    assert.match(factsPage.markdown, /上线周期缩短至 4 周/);
  });
});

test('P1-5, P1-6, P1-7 & P2-6: Wiki chat store freshness, turn concurrency, history normalization, and strict scope enforcement', async () => {
  await withTempRoots('wiki-chat-core-', async () => {
    // 1. P1-5: saveWikiDetail returns fresh chatStore state
    const simpleRunner: WikiChatTurnRunner = async () => ({ text: '实时对话回复内容', thinking: '', toolCalls: [], hadReasoningField: false });
    const svc1 = new WikiService(undefined, simpleRunner);
    const created1 = await svc1.create({ name: '实时聊天不回退测试' });
    const staleBeforeChat = (await loadWiki(created1.id))!;
    await svc1.chat({ wikiId: created1.id, prompt: '编译期间的新问题' });
    await svc1.setChatModelSelection(created1.id, { engine: 'claude-cli', model: 'claude-sonnet-4-5' });
    const afterChat = (await loadWiki(created1.id))!;
    staleBeforeChat.pages[0].markdown = '# 更新后的立场页\n编译完成。';
    const saved1 = await saveWikiDetail(staleBeforeChat);
    assert.equal(saved1.chatMessages?.length, 2);
    assert.equal(saved1.chatMessages?.[1]?.text, '实时对话回复内容');
    assert.equal(saved1.chatModelSelection?.engine, 'claude-cli');
    assert.equal(saved1.activeChatSessionId, afterChat.activeChatSessionId);

    // 2. P1-6: synchronous turn ownership, savedToQa preservation, and delete non-resurrection
    let callIdx = 0;
    let releaseTurn2!: () => void;
    let turn2Started!: () => void;
    const turn2StartedPromise = new Promise<void>((r) => {
      turn2Started = r;
    });
    const raceRunner: WikiChatTurnRunner = async (_sys, _msgs, _tools, opts) => {
      callIdx += 1;
      const myCall = callIdx;
      if (myCall === 1) return { text: '第一轮答复', thinking: '', toolCalls: [], hadReasoningField: false };
      if (myCall === 2) {
        turn2Started();
        await new Promise<void>((resolve, reject) => {
          releaseTurn2 = resolve;
          opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
        });
        return { text: '第二轮答复', thinking: '', toolCalls: [], hadReasoningField: false };
      }
      return { text: `第${myCall}轮答复`, thinking: '', toolCalls: [], hadReasoningField: false };
    };
    const svc2 = new WikiService(undefined, raceRunner);
    const wiki2 = await svc2.create({ name: '并发竞态测试项目' });
    const afterTurn1 = await svc2.chat({ wikiId: wiki2.id, prompt: '第一轮提问' });
    const firstAssistantId = afterTurn1?.chatMessages?.find((m) => m.role === 'assistant')?.id!;
    const turn2Promise = svc2.chat({ wikiId: wiki2.id, prompt: '第二轮提问' });
    await turn2StartedPromise;
    await svc2.markChatMessageSavedQa(wiki2.id, firstAssistantId);
    releaseTurn2();
    const afterTurn2 = await turn2Promise;
    const persistedStore = await loadWikiChatStore(wiki2.id);
    const activeSession = persistedStore.sessions.find((s) => s.id === persistedStore.activeSessionId)!;
    assert.equal(activeSession.messages.find((m) => m.id === firstAssistantId)?.savedToQa, true);
    assert.equal(activeSession.messages.at(-1)?.text, '第二轮答复');
    assert.equal(afterTurn2?.chatMessages?.find((m) => m.id === firstAssistantId)?.savedToQa, true);

    const racedChat = svc2.chat({ wikiId: wiki2.id, prompt: '会被立刻清空抢占的提问' });
    const clearPromise = svc2.clearChat(wiki2.id);
    await Promise.all([racedChat, clearPromise]);
    const storeAfterClear = await loadWikiChatStore(wiki2.id);
    assert.equal(storeAfterClear.sessions.find((s) => s.id === storeAfterClear.activeSessionId)?.messages.length, 0);

    const wikiToDelete = await svc2.create({ name: '待删除防复活项目' });
    const dirPath = wikiDir(wikiToDelete.id);
    await Promise.all([
      svc2.renameChatSession(wikiToDelete.id, wikiToDelete.activeChatSessionId!, '不应复活目录的标题'),
      svc2.delete(wikiToDelete.id),
      svc2.setChatModelSelection(wikiToDelete.id, { engine: 'codex-cli' }),
    ]);
    assert.equal(existsSync(dirPath), false);

    // 3. P1-7: buildNormalizedWikiChatMessages
    const mkMsg = (id: string, role: 'user' | 'assistant', text: string, runStatus?: WikiChatMessage['runStatus']): WikiChatMessage => ({
      id,
      role,
      text,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...(runStatus ? { runStatus } : {}),
    });
    const historyStartsAssistant: WikiChatMessage[] = [
      mkMsg('u0', 'user', '问题0'),
      mkMsg('a0', 'assistant', '回答0'),
      mkMsg('u1', 'user', '问题1'),
      mkMsg('a1', 'assistant', '报错', 'error'),
      mkMsg('u2', 'user', '问题2'),
      mkMsg('a2', 'assistant', '回答2'),
      mkMsg('u3', 'user', '问题3'),
      mkMsg('a3', 'assistant', '回答3'),
      mkMsg('u4', 'user', '问题4'),
      mkMsg('a4', 'assistant', '回答4'),
    ];
    const msgs1 = buildNormalizedWikiChatMessages(historyStartsAssistant, 'STATIC_PREFIX', 'CURRENT_Q');
    assert.equal(msgs1[0].role, 'user');
    assert.equal(msgs1[0].role === 'user' ? msgs1[0].staticPrefix : undefined, 'STATIC_PREFIX');
    for (let i = 0; i < msgs1.length; i += 1) {
      assert.equal(msgs1[i].role, i % 2 === 0 ? 'user' : 'assistant');
    }
    const msgs2 = buildNormalizedWikiChatMessages(
      [mkMsg('u1', 'user', '第一问'), mkMsg('a1', 'assistant', '第一答'), mkMsg('u2', 'user', '失败的那一问'), mkMsg('a2', 'assistant', '请求失败', 'error')],
      'STATIC_PREFIX',
      '追问内容',
    );
    assert.deepEqual(msgs2.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.match(msgs2[2].role === 'user' ? msgs2[2].text : '', /失败的那一问[\s\S]*追问内容/);
    const msgs3 = buildNormalizedWikiChatMessages([mkMsg('a-only', 'assistant', '孤立回复')], 'STATIC_PREFIX', '新问题');
    assert.equal(msgs3.length, 1);
    assert.equal(msgs3[0].role, 'user');

    // 4. P2-6: wiki-chat-agent scope filtering & honest CLI image handling
    const scopeWiki = await svc1.create({ name: 'Scope 边界测试项目' });
    const rawRel = await writeWikiRawFile(scopeWiki.id, 'docs', 'secret-spec.md', '机密原始文档内容 9999');
    const detail = (await loadWiki(scopeWiki.id))!;
    detail.pages[0].markdown = '# 立场与底线\n红线秘密内容 ALPHA';
    detail.rawSources = [
      { id: 'raw-secret01', kind: 'doc', name: 'secret-spec.md', relPath: rawRel, chars: 20, summary: '机密文档摘要', addedAt: '2026-01-01T00:00:00.000Z' } satisfies WikiRawSource,
    ];
    detail.qaItems = [
      { id: 'qa-item0001', badge: '高频真题', question: '私有化 SLA 怎么保障？', variants: [], lead: '99.95% 可用性承诺', items: ['双活容灾'], hits: 3, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } satisfies WikiQaItem,
    ];
    detail.conflicts = [
      { id: 'cf-00001111', pageSlug: 'facts-and-metrics', topic: '交付周期冲突', existingClaim: '6 周', existingSource: '旧文档', incomingClaim: '4 周', incomingSource: '新文档', createdAt: '2026-01-01T00:00:00.000Z' } satisfies WikiConflictItem,
    ];
    const savedScope = await saveWikiDetail(detail);
    const bundle = buildWikiRecallBundle(savedScope);

    const qaOnlyScope = { wiki: false, raw: false, qa: true };
    const qaPrefix = buildStaticPrefix(savedScope, bundle, qaOnlyScope);
    assert.doesNotMatch(qaPrefix, /红线秘密内容 ALPHA/);
    assert.doesNotMatch(qaPrefix, /交付周期冲突/);
    assert.doesNotMatch(qaPrefix, /raw-secret01/);
    assert.match(qaPrefix, /私有化 SLA 怎么保障/);

    const qaTools = buildScopedWikiTools(qaOnlyScope);
    assert.deepEqual(qaTools.map((t) => t.name), ['search_wiki', 'read_wiki_page']);
    assert.deepEqual(qaTools[0].parameters.properties?.kinds?.items?.enum, ['qa']);
    assert.deepEqual(qaTools[1].parameters.properties?.slug?.enum, ['qa-bank', 'index']);
    assert.deepEqual(buildScopedWikiTools({ wiki: false, raw: false, qa: false }), []);

    const seenTools: AgentToolSpec[][] = [];
    const seenMessages: AgentMessage[][] = [];
    let round = 0;
    const msg = await runWikiChatTurn({
      wiki: savedScope,
      bundle,
      sessionId: 'cs-scope',
      history: [],
      userPrompt: '查询信息',
      scope: qaOnlyScope,
      turnRunner: async (_sys, msgs, tools) => {
        round += 1;
        seenTools.push(tools);
        seenMessages.push(msgs.map((m) => ({ ...m })));
        if (round === 1) {
          return {
            text: '',
            thinking: '',
            hadReasoningField: false,
            toolCalls: [
              { id: 'tc-1', name: 'read_raw_source', args: { sourceId: 'raw-secret01' } },
              { id: 'tc-2', name: 'read_wiki_page', args: { slug: 'stance-and-redlines' } },
              { id: 'tc-3', name: 'search_wiki', args: { query: '红线', kinds: ['wiki', 'raw'] } },
            ],
          };
        }
        return { text: '仅基于真题库回答完成。', thinking: '', hadReasoningField: false, toolCalls: [] };
      },
    });
    assert.equal(msg.runStatus, 'done');
    assert.deepEqual(seenTools[0].map((t) => t.name), ['search_wiki', 'read_wiki_page']);
    const toolResultMsg = seenMessages[1].find((m) => m.role === 'tool');
    assert.ok(toolResultMsg && toolResultMsg.role === 'tool');
    assert.equal((toolResultMsg.results[0].output as { ok: boolean }).ok, false);
    assert.equal((toolResultMsg.results[1].output as { ok: boolean }).ok, false);
    assert.equal((toolResultMsg.results[2].output as { ok: boolean }).ok, false);

    const cliNote = await resolveAttachmentTextBlock(
      [{ id: 'img-1', kind: 'image', name: 'architecture.png' }],
      { supportsImages: false, engineLabel: 'Claude CLI', loadedImageNames: [] },
    );
    assert.doesNotMatch(cliNote, /已附带图片：architecture\.png（请结合图片画面与项目资料回答）/);
    assert.match(cliNote, /不支持传图|未向模型传入图片/);
    const builtinNote = await resolveAttachmentTextBlock(
      [{ id: 'img-1', kind: 'image', name: 'architecture.png' }],
      { supportsImages: true, loadedImageNames: ['architecture.png'] },
    );
    assert.match(builtinNote, /已附带图片：architecture\.png（请结合图片画面与项目资料回答）/);
  });
});

test('Meeting recovery, hydrateSession raw PCM, crashed listener destroy, and lossless stereo archive', async () => {
  await withTempRoots('meeting-recovery-core-', async (dir) => {
    // 1. P1-1: recoverInterruptedMeetings excludes active sessions
    const active = await createMeeting({ mode: 'offline', status: 'recording', title: '正在录的新会议' });
    const crashed = await createMeeting({ mode: 'offline', status: 'recording', title: '上次崩溃的会议' });
    await writeFile(meetingRawPcmPath(crashed.id, 'mic'), Buffer.alloc(3200, 1));
    assert.equal(await recoverInterruptedMeetings({ excludeIds: [active.id] }), 1);
    assert.equal((await loadMeeting(active.id))?.status, 'recording');
    assert.equal((await loadMeeting(crashed.id))?.status, 'failed');
    assert.equal((await loadMeeting(crashed.id))?.recoveredPcm, true);

    // 2. P1-2: hydrateSession dynamically surfaces raw PCM and clears once audio.m4a exists
    const m = await createMeeting({ mode: 'offline', status: 'failed', title: '转码失败的会议' });
    m.error = '处理失败：afconvert timeout';
    m.recoveredPcm = undefined;
    await saveMeeting(m);
    assert.equal((await loadMeeting(m.id))?.recoveredPcm, undefined);
    await writeFile(meetingRawPcmPath(m.id, 'mic'), Buffer.alloc(6400, 7));
    const withPcm = (await loadMeeting(m.id))!;
    assert.equal(withPcm.hasAudio, false);
    assert.equal(withPcm.recoveredPcm, true);
    await writeFile(meetingAudioPath(m.id, 'audio.m4a'), Buffer.from('fake-m4a-bytes'));
    withPcm.audioFileName = 'audio.m4a';
    await saveMeeting(withPcm);
    const withAudio = await loadMeeting(m.id);
    assert.equal(withAudio?.hasAudio, true);
    assert.equal(withAudio?.recoveredPcm, undefined);

    // 3. P1-2 & P1-3: MeetingService destroys crashed listener on render-process-gone and preserves recoveredPcm on transcode failure
    const createdWindows: FakeMeetingWindow[] = [];
    class FakeMeetingWindow extends EventEmitter {
      webContents: EventEmitter & { id: number; mainFrame: object; session: { setDisplayMediaRequestHandler: (fn: unknown) => void } };
      destroyed = false;
      destroyCalls = 0;
      constructor() {
        super();
        this.webContents = Object.assign(new EventEmitter(), {
          id: createdWindows.length + 1,
          mainFrame: {},
          session: { setDisplayMediaRequestHandler: () => {} },
        });
        createdWindows.push(this);
      }
      isDestroyed() {
        return this.destroyed;
      }
      destroy() {
        this.destroyCalls += 1;
        this.destroyed = true;
        this.emit('closed');
      }
      close() {
        this.destroy();
      }
    }

    const modAny = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
    const origLoad = modAny._load;
    const svcPath = require.resolve('./meeting-service');
    const prevSvc = require.cache[svcPath];
    delete require.cache[svcPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          BrowserWindow: FakeMeetingWindow,
          systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
          app: { getPath: () => dir },
          shell: { trashItem: async () => {} },
        };
      }
      if (request === './pages') return { loadPage: async () => {} };
      if (request === './meeting-audio') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./meeting-audio');
        return {
          ...actual,
          encodePcm16ToM4a: async () => {
            throw new Error('afconvert timed out after 120s');
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { MeetingService: IsoMeetingService } = require('./meeting-service') as typeof import('./meeting-service');
      const wikiSvc = new WikiService();
      const svc = new IsoMeetingService({ preload: '/fake/preload.js', page: 'listen' }, wikiSvc);
      const session = (await svc.startRecording({ mode: 'offline', title: '崩溃与转码失败回归' }))!;
      const win = createdWindows[0];
      svc.onPcmChunk({ channel: 'mic', pcm: new Int16Array(3200).fill(500).buffer, sampleRate: 16000, startedAt: Date.now() });
      win.webContents.emit('render-process-gone');
      assert.equal(win.destroyed, true);
      assert.equal(win.destroyCalls, 1);

      const deadline = Date.now() + 3000;
      let latest = await loadMeeting(session.id);
      while (Date.now() < deadline && latest?.status !== 'failed') {
        await new Promise((r) => setTimeout(r, 30));
        latest = await loadMeeting(session.id);
      }
      assert.equal(latest?.status, 'failed');
      assert.equal(latest?.hasAudio, false);
      assert.equal(latest?.recoveredPcm, true);
      assert.equal(existsSync(meetingRawPcmPath(session.id, 'mic')), true);
      await svc.shutdown();
    } finally {
      modAny._load = origLoad;
      if (prevSvc) require.cache[svcPath] = prevSvc;
      else delete require.cache[svcPath];
    }

    // 4. v0.1.1: stereo online meeting archive preserves L=mic and R=remote losslessly across deinterleave
    const micPath = path.join(dir, 'recording.mic.pcm');
    const remotePath = path.join(dir, 'recording.remote.pcm');
    const stereoWavPath = path.join(dir, 'stereo.wav');
    const leftWavPath = path.join(dir, 'left.wav');
    const rightWavPath = path.join(dir, 'right.wav');
    const micSamples = new Int16Array([1000, 2000, 3000, 4000, -1000, -2000, -3000, -4000]);
    const remoteSamples = new Int16Array([500, -500, 1500, -1500, 2500, -2500, 3500, -3500]);
    await writeFile(micPath, Buffer.from(micSamples.buffer));
    await writeFile(remotePath, Buffer.from(remoteSamples.buffer));
    const wav = await mixRawPcmFilesToWav({ micPath, remotePath, outWavPath: stereoWavPath, sampleRate: 16000, stereo: true });
    assert.ok(wav && wav.channels === 2 && wav.totalSamples === 8);
    const inspected = await inspectWavFile(stereoWavPath);
    const { left, right } = await deinterleaveStereoWavFile(inspected, leftWavPath, rightWavPath);
    const leftBuf = await readPcmSliceRange(left, 0, 8);
    const rightBuf = await readPcmSliceRange(right, 0, 8);
    assert.deepEqual([...new Int16Array(leftBuf.buffer, leftBuf.byteOffset, 8)], [...micSamples]);
    assert.deepEqual([...new Int16Array(rightBuf.buffer, rightBuf.byteOffset, 8)], [...remoteSamples]);
  });
});

test('Meeting retranscribe preservation, targeted failed-range retry, and selective/batch memory commit', async () => {
  const dummyMeetingLlm = (async () => ({
    summary: { headline: '完整纪要', keyPoints: ['要点1'], decisions: [], actionItems: [] },
    facts: [],
    questions: [],
  })) as import('./meeting-processor').MeetingLlmCaller;
  const dummyWin = { preload: '', page: 'prep' as const };

  const makeSpeechPcm = (seconds: number): Int16Array => {
    const pcm = new Int16Array(Math.floor(seconds * MEETING_SAMPLE_RATE));
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin(i * 0.12) * 11000);
    return pcm;
  };

  const waitForMeetingStatus = async (
    id: string,
    targetStatuses: Array<MeetingSession['status']>,
    timeoutMs = 8000,
  ): Promise<MeetingSession> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const loaded = await loadMeeting(id);
      if (loaded && targetStatuses.includes(loaded.status)) return loaded;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for meeting ${id}`);
  };

  // 1. P1 #1: full retranscribe failure preserves previous segments & stars
  await withTempRoots('meeting-retranscribe-keep-', async () => {
    await updateSettings({ coach: { hotwords: '' } });
    const wikiService = new WikiService();
    const meetingService = new MeetingService(
      dummyWin,
      wikiService,
      dummyMeetingLlm,
      async () => {
        throw new Error('503 Service Unavailable');
      },
      5,
    );
    const session = await createMeeting({ title: '客户评审会', mode: 'offline' });
    const wavBuf = encodeWav(makeSpeechPcm(3).buffer as ArrayBuffer, MEETING_SAMPLE_RATE);
    const audioFile = meetingAudioPath(session.id, 'audio.wav');
    await writeFile(audioFile, wavBuf);
    session.audioFileName = path.basename(audioFile);
    session.durationMs = 3000;
    session.status = 'ready';
    session.segments = [
      { id: 'seg_keep_1', speaker: 'other', startMs: 0, endMs: 2800, text: '这是原有的重要会议转写记录，绝不能被失败的重转清空。', starred: true },
    ];
    await saveMeeting(session);
    await meetingService.retranscribe(session.id, { onlyFailed: false });
    const afterFail = await waitForMeetingStatus(session.id, ['failed', 'ready']);
    assert.equal(afterFail.segments.length, 1);
    assert.equal(afterFail.segments[0].id, 'seg_keep_1');
    assert.equal(afterFail.segments[0].starred, true);
    assert.match(afterFail.error ?? '', /已保留原有转写记录/);
    assert.ok(existsSync(audioFile));
  });

  // 2. Partial transcription failure preserves failedRanges and supports targeted onlyFailed retry (streaming path)
  await withTempRoots('meeting-partial-retry-', async () => {
    await updateSettings({ coach: { hotwords: '' } });
    const wiki = new WikiService();
    const totalSec = 74;
    const pcm = new Int16Array(totalSec * MEETING_SAMPLE_RATE);
    for (let i = 0; i < pcm.length; i++) {
      const sec = i / MEETING_SAMPLE_RATE;
      const inValley = sec >= 35.5 && sec <= 37.5;
      pcm[i] = inValley ? 0 : Math.round(Math.sin(i * 0.08) * 12000);
    }
    const session = await createMeeting({ id: '20261204-150000-partial', title: '74秒部分失败样例', mode: 'offline', status: 'transcribing' });
    const m4aPath = meetingAudioPath(session.id, 'audio.m4a');
    await encodePcm16ToM4a(pcm, m4aPath, MEETING_SAMPLE_RATE);
    session.hasAudio = true;
    session.audioFileName = 'audio.m4a';
    session.audioUrl = meetingAudioUrl(session.id, 'audio.m4a');
    session.durationMs = totalSec * 1000;
    await saveMeeting(session);

    let failSecondSlice = true;
    let transcribeCalls = 0;
    let llmCalls = 0;
    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wiki,
      (async () => {
        llmCalls += 1;
        return { summary: { headline: '完整纪要', keyPoints: ['要点1'], decisions: [], actionItems: [] }, facts: [], questions: [] };
      }) as import('./meeting-processor').MeetingLlmCaller,
      async () => {
        transcribeCalls += 1;
        if (failSecondSlice && transcribeCalls >= 2) throw new Error('ASR 503 upstream timeout');
        return `第 ${transcribeCalls} 次转写内容`;
      },
      1,
    );

    const afterFail = (await svc.retranscribe(session.id))!;
    assert.equal(afterFail.status, 'failed');
    assert.match(afterFail.error ?? '', /部分语音转写失败/);
    assert.equal(afterFail.segments.length, 1);
    const failedCount = afterFail.failedRanges?.length ?? 0;
    assert.ok(failedCount >= 1);
    assert.equal(afterFail.summary, null);
    assert.equal(llmCalls, 0);

    failSecondSlice = false;
    const callsBeforeRetry = transcribeCalls;
    const afterRetry = (await svc.retranscribe(session.id, { onlyFailed: true }))!;
    assert.equal(transcribeCalls - callsBeforeRetry, failedCount);
    assert.equal(afterRetry.status, 'ready');
    assert.equal(afterRetry.error, null);
    assert.equal(afterRetry.failedRanges, undefined);
    assert.equal(afterRetry.segments.length, 1 + failedCount);
    assert.equal(afterRetry.summary?.headline, '完整纪要');
    assert.equal(llmCalls, 1);
  });

  // 3. Deleted project rejection, selective archive privacy, zero-update retry & 12-fact offline batch commit
  await withTempRoots('meeting-commit-memories-', async () => {
    const wikiLlm: WikiLlmCaller = async (_sys, parts, schema: any) => {
      if (schema?.properties?.pageUpdates) {
        const promptText = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
        if (promptText.includes('内部机密底价')) {
          return { summary: '写入立场底线', factCount: 1, pageUpdates: [{ slug: 'stance-and-redlines', markdown: '# 立场\n- 38 万\n' }], conflicts: [] } as any;
        }
        return { summary: '写入已勾选事实', factCount: 1, pageUpdates: [{ slug: 'facts-and-metrics', markdown: '# 事实\n- Q3 末\n' }], conflicts: [] } as any;
      }
      return { operations: [] } as any;
    };
    const wikiService = new WikiService(wikiLlm);
    const meetingService = new MeetingService(dummyWin, wikiService, dummyMeetingLlm);
    const wiki = await wikiService.create({ name: '医院专项' });

    // Deleted target project rejected without marking committed
    const delSession = await createMeeting({ id: '20261204-150100-delwiki', title: '项目已删除会议', mode: 'offline', status: 'ready', projectId: 'deleted-project-id' });
    delSession.candidates = [{ id: 'cand-1', kind: 'fact', status: 'pending', targetSlug: 'facts-and-metrics', title: '关键指标', content: '交付周期缩短至 2 周' }];
    await saveMeeting(delSession);
    await assert.rejects(() => meetingService.commitMemories(delSession.id, { projectId: 'deleted-project-id', candidateIds: ['cand-1'] }), /不存在或已被删除/);
    assert.equal((await loadMeeting(delSession.id))?.candidates[0].status, 'pending');

    // Selective memory commit does not archive unchecked transcript by default; includeFullTranscript opts in
    const selSession = await createMeeting({ title: '商务对齐会', mode: 'offline', projectId: wiki.id });
    selSession.status = 'ready';
    selSession.segments = [
      { id: 's1', speaker: 'other', startMs: 0, endMs: 5000, text: '客户验收节点定在 Q3 末。' },
      { id: 's2', speaker: 'self', startMs: 5000, endMs: 12000, text: '内部机密底价是 38 万，绝对不要对外提。' },
    ];
    selSession.candidates = [
      { id: 'cand_checked', kind: 'fact', status: 'pending', targetSlug: 'facts-and-metrics', title: '验收时间', content: '客户验收节点定在 Q3 末' },
      { id: 'cand_ignored', kind: 'fact', status: 'pending', targetSlug: 'stance-and-redlines', title: '内部机密底价', content: '内部机密底价是 38 万' },
    ];
    await saveMeeting(selSession);
    const selRes = await meetingService.commitMemories(selSession.id, { projectId: wiki.id, candidateIds: ['cand_checked'] });
    assert.equal(selRes.factCount, 1);
    const archiveEntry = (await loadWiki(wiki.id))!.rawSources.find((r) => r.id === `mtg-${selSession.id}`)!;
    const archiveText = await readWikiRawFile(wiki.id, archiveEntry.relPath);
    assert.match(archiveText, /客户验收节点定在 Q3 末/);
    assert.doesNotMatch(archiveText, /内部机密底价|38 万/);

    const fullRes = await meetingService.commitMemories(selSession.id, { projectId: wiki.id, candidateIds: ['cand_ignored'], includeFullTranscript: true });
    assert.equal(fullRes.factCount, 1);
    const fullArchiveEntry = (await loadWiki(wiki.id))!.rawSources.find((r) => r.id === `mtg-${selSession.id}`)!;
    assert.match(await readWikiRawFile(wiki.id, fullArchiveEntry.relPath), /## 完整转写/);

    // P1 #3a: LLM returning 0 page updates leaves candidates pending
    const zeroWikiSvc = new WikiService(async () => ({ summary: '未产生更新', factCount: 0, pageUpdates: [], conflicts: [] }) as any);
    const zeroMtgSvc = new MeetingService(dummyWin, zeroWikiSvc, dummyMeetingLlm);
    const zeroWiki = await zeroWikiSvc.create({ name: '空更新校验项目' });
    const zeroSession = await createMeeting({ title: '需求会', mode: 'offline', projectId: zeroWiki.id });
    zeroSession.status = 'ready';
    zeroSession.candidates = [{ id: 'fact_zero', kind: 'fact', status: 'pending', targetSlug: 'facts-and-metrics', title: '核心指标', content: '2000 QPS' }];
    await saveMeeting(zeroSession);
    const zeroRes = await zeroMtgSvc.commitMemories(zeroSession.id, { projectId: zeroWiki.id, candidateIds: ['fact_zero'] });
    assert.equal(zeroRes.factCount, 0);
    assert.deepEqual(zeroRes.appliedFactIds, []);
    assert.equal(zeroRes.skippedFactCount, 1);
    assert.equal((await loadMeeting(zeroSession.id))?.candidates[0].status, 'pending');

    // P1 #3b: offline batch commit of 12 facts writes all 12 intact without truncation
    const offlineWikiSvc = new WikiService();
    const offlineMtgSvc = new MeetingService(dummyWin, offlineWikiSvc, dummyMeetingLlm);
    const offlineWiki = await offlineWikiSvc.create({ name: '离线批量项目' });
    const batchSession = await createMeeting({ title: '长会纪要', mode: 'offline', projectId: offlineWiki.id });
    batchSession.status = 'ready';
    const targets = ['facts-and-metrics', 'product-and-tech', 'objections-and-comp'] as const;
    batchSession.candidates = Array.from({ length: 12 }, (_, idx) => ({
      id: `fact_batch_${idx + 1}`,
      kind: 'fact' as const,
      status: 'pending' as const,
      targetSlug: targets[idx % targets.length],
      title: `批量事实第${idx + 1}条`,
      content: `MARKER_FACT_${String(idx + 1).padStart(2, '0')}：${'详细业务验证数据与交付约束说明'.repeat(8)}`,
    }));
    await saveMeeting(batchSession);
    const batchRes = await offlineMtgSvc.commitMemories(batchSession.id, {
      projectId: offlineWiki.id,
      candidateIds: batchSession.candidates.map((c) => c.id),
    });
    assert.equal(batchRes.factCount, 12);
    assert.equal(batchRes.appliedFactIds.length, 12);
    assert.equal(batchRes.skippedFactCount, 0);
    const allPagesText = (await loadWiki(offlineWiki.id))!.pages.map((p) => p.markdown).join('\n');
    for (let i = 1; i <= 12; i++) {
      assert.match(allPagesText, new RegExp(`MARKER_FACT_${String(i).padStart(2, '0')}`));
    }
    assert.ok((await loadMeeting(batchSession.id))!.candidates.every((c) => c.status === 'committed'));
  });
});
