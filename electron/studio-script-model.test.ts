import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import ts from 'typescript';
import { DeckScriptService } from './deck-script-service';
import { saveDeck } from './deck-store';
import type { GenerateOptions, Part } from './llm';
import type { AgentTurnOptions, AgentTurnResult } from './llm-agent';
import { makeTiming } from './pace';
import { PrepService } from './prep-service';
import {
  activeCardModel,
  currentSettings,
  loadSettings,
  resolveStudioAgentForChannel,
  settingsView,
  studioAgentSettings,
  studioBatchConcurrency,
  updateSettings,
} from './settings';
import {
  createMcpCliAgentDriver,
  getStudioAgentDriver,
  invalidateStudioAgentSession,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import { generateStudioDeckScripts } from './studio-ai';
import type {
  AgyEffortLevel,
  Deck,
  LlmProfileView,
  LlmSettingsView,
  StudioAgentSettingsView,
  StudioOutline,
  StudioProject,
} from './types';

let tmpRoot = '';
let prevSettingsRoot: string | undefined;
let prevStudioRoot: string | undefined;
let prevDeckRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-script-model-test-'));
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevDeckRoot = process.env.DECK_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  await loadSettings();
});

after(async () => {
  invalidateStudioAgentSession();
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  if (prevDeckRoot === undefined) delete process.env.DECK_TEST_ROOT;
  else process.env.DECK_TEST_ROOT = prevDeckRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

interface SafeStorageSpy {
  available: boolean;
  isAsyncAvailableCalls: number;
  encryptCalls: number;
  decryptAsyncCalls: number;
  decryptSyncCalls: number;
}

async function withIsolatedSettingsAndKeychainSpy(
  fn: (ctx: {
    dir: string;
    settings: typeof import('./settings');
    spy: SafeStorageSpy;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-script-model-kc-'));
  const savedTestRoot = process.env.SETTINGS_TEST_ROOT;
  delete process.env.SETTINGS_TEST_ROOT;

  let seq = 0;
  const decryptedMap = new Map<string, string>();
  const spy: SafeStorageSpy = {
    available: true,
    isAsyncAvailableCalls: 0,
    encryptCalls: 0,
    decryptAsyncCalls: 0,
    decryptSyncCalls: 0,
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
            spy.encryptCalls += 1;
            const buf = Buffer.from(`enc#${++seq}:${plain}`, 'utf8');
            decryptedMap.set(buf.toString('base64'), plain);
            return buf;
          },
          decryptStringAsync: async (buf: Buffer) => {
            spy.decryptAsyncCalls += 1;
            const plain = decryptedMap.get(buf.toString('base64'));
            if (plain === undefined) throw new Error('Unknown ciphertext');
            return { result: plain, shouldReEncrypt: false };
          },
          decryptString: (buf: Buffer) => {
            spy.decryptSyncCalls += 1;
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
    if (savedTestRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = savedTestRoot;
    await rm(dir, { recursive: true, force: true });
  }
}

function makeDeckProject(id: string): StudioProject {
  const now = '2026-12-30T00:00:00.000Z';
  const outline: StudioOutline = {
    projectName: '通道独立模型测试方案',
    brandName: 'Auro',
    audience: '企业评审组',
    positioning: '演示与口播双通道模型解耦',
    coreBase: 'PPT 与讲稿各记各的',
    boundaries: ['严禁越权改动'],
    styleId: 'cobalt-white',
    talkSec: 600,
    qaSec: 300,
    slides: [
      {
        id: 's1',
        chapter: '开场',
        title: '总体定调',
        layoutId: 'cover',
        conclusion: '聚焦核心价值',
        pointsMarkdown: '- 价值一\n- 价值二',
        visualBrief: '封面主视觉',
        speakerIntent: '开场 45 秒直奔主题',
        budgetSec: 45,
      },
      {
        id: 's2',
        chapter: '方案',
        title: '系统架构设计',
        layoutId: 'cards-2',
        conclusion: '双通道独立记忆与执行',
        pointsMarkdown: '- PPT 页面通道\n- 讲稿润色通道',
        visualBrief: '双栏架构图',
        speakerIntent: '讲清解耦价值',
        budgetSec: 60,
      },
    ],
  };

  return {
    id,
    title: '通道独立模型测试方案',
    phase: 'ready',
    createdAt: now,
    updatedAt: now,
    deckVersion: 1,
    brief: { background: '面向企业架构师', notes: '', files: [] },
    outline,
    slides: outline.slides.map((s, idx) => ({
      id: s.id,
      layoutId: s.layoutId,
      chapter: s.chapter,
      title: s.title,
      conclusion: s.conclusion,
      status: 'done',
      budgetSec: s.budgetSec,
      sectionHtml: `<section data-page="${idx + 1}"><h1>${s.title}</h1><p>画布内容 ${idx + 1}</p></section>`,
      cards: {
        guidance: {
          headline: `定调 ${idx + 1}`,
          flow: ['要点A', '要点B'],
          keyFacts: ['99.9%'],
          transition: `衔接下一页 ${idx + 1}`,
        },
        verbatim: {
          script: `这是第 ${idx + 1} 页初始口播稿内容。`,
        },
      },
    })),
    messages: [],
    revisions: {},
  };
}

function makeMockHost(project: StudioProject): StudioAgentHost {
  return {
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    inspectDeck: async () => ({
      report: {
        checkedAt: new Date().toISOString(),
        total: project.slides.length,
        ok: true,
        problems: [],
        residue: [],
        warnings: [],
      },
      slotSizes: {},
    }),
    captureSlideScreenshot: async (slideIndex) => ({
      slideIndex,
      slideLabel: `P${String(slideIndex + 1).padStart(2, '0')}`,
      width: 1280,
      height: 720,
      mimeType: 'image/jpeg',
      base64Jpeg: '',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({
      sectionHtml: '<section><h1>mock</h1></section>',
    }),
  };
}

// ── 1. Settings persistence, deletion fallback & zero Keychain probe ──────────

test('Settings: scriptModel persists, resets via null, cleans up on profile delete, and never triggers Keychain probe', async () => {
  await withIsolatedSettingsAndKeychainSpy(async ({ dir, settings, spy }) => {
    await settings.loadSettings();
    assert.equal(spy.isAsyncAvailableCalls, 0);
    assert.equal(settings.studioAgentSettings().scriptModel, null);

    // 1. Save PPT deck model (Neon High) and independent scriptModel (Carbon Low)
    await settings.updateSettings({
      studioAgent: {
        engine: 'antigravity-cli',
        agyModel: 'gemini-4-neon',
        agyEffort: 'high',
        scriptModel: {
          engine: 'antigravity-cli',
          model: 'gemini-4-carbon',
          thinkingEffort: 'low',
        },
      },
    });

    assert.equal(spy.isAsyncAvailableCalls, 0, 'updating scriptModel must NOT probe Keychain');
    assert.equal(spy.encryptCalls, 0);
    assert.equal(spy.decryptAsyncCalls, 0);
    assert.equal(spy.decryptSyncCalls, 0);

    const deckResolved = settings.resolveStudioAgentForChannel('deck');
    const scriptResolved = settings.resolveStudioAgentForChannel('script');
    const scriptOnlyResolved = settings.resolveStudioAgentForChannel(undefined, true);

    assert.equal(deckResolved.engine, 'antigravity-cli');
    assert.equal(deckResolved.agyModel, 'gemini-4-neon');
    assert.equal(deckResolved.agyEffort, 'high');
    assert.equal(deckResolved.isScriptOverride, false);

    assert.equal(scriptResolved.engine, 'antigravity-cli');
    assert.equal(scriptResolved.agyModel, 'gemini-4-carbon');
    assert.equal(scriptResolved.agyEffort, 'low');
    assert.equal(scriptResolved.isScriptOverride, true);
    assert.deepEqual(scriptOnlyResolved, scriptResolved);

    // Reload from disk preserves both independently without waking Keychain
    await settings.loadSettings();
    assert.equal(spy.isAsyncAvailableCalls, 0);
    assert.deepEqual(settings.studioAgentSettings().scriptModel, {
      engine: 'antigravity-cli',
      model: 'gemini-4-carbon',
      thinkingEffort: 'low',
    });

    // 2. Selecting default model & effort on scriptModel MUST NOT leak deck's agyModel/agyEffort
    await settings.updateSettings({
      studioAgent: {
        scriptModel: { engine: 'antigravity-cli', model: '', thinkingEffort: '' },
      },
    });
    const scriptDefaultAgy = settings.resolveStudioAgentForChannel('script');
    assert.equal(scriptDefaultAgy.isScriptOverride, true);
    assert.equal(scriptDefaultAgy.agyModel, '', 'empty script model must not inherit deck agyModel');
    assert.equal(scriptDefaultAgy.agyEffort, '', 'empty script effort must not inherit deck agyEffort');

    // 3. Concurrency is channel-aware (antigravity-cli serializes to 1; builtin uses user concurrency)
    await settings.updateSettings({
      concurrency: 4,
      studioAgent: {
        engine: 'antigravity-cli',
        scriptModel: { engine: 'builtin', model: 'gemini-2.5-flash' },
      },
    });
    assert.equal(settings.studioBatchConcurrency(4, 'deck'), 1);
    assert.equal(settings.studioBatchConcurrency(4, 'script'), 4);

    await settings.updateSettings({
      studioAgent: {
        engine: 'builtin',
        scriptModel: { engine: 'antigravity-cli', model: 'gemini-4-carbon' },
      },
    });
    assert.equal(settings.studioBatchConcurrency(4, 'deck'), 4);
    assert.equal(settings.studioBatchConcurrency(4, 'script'), 1);

    // 4. Passing null resets scriptModel to follow PPT deck model and omits key on disk
    await settings.updateSettings({ studioAgent: { scriptModel: null } });
    assert.equal(settings.studioAgentSettings().scriptModel, null);
    assert.equal(settings.resolveStudioAgentForChannel('script').isScriptOverride, false);
    assert.equal(settings.resolveStudioAgentForChannel('script').engine, 'builtin');
    const diskAfterReset = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal('scriptModel' in (diskAfterReset.studioAgent ?? {}), false);
    assert.equal(spy.isAsyncAvailableCalls, 0, 'resetting scriptModel to null must NOT probe Keychain');

    // 5. Deleting an llmProfile bound by scriptModel cleanly clears scriptModel (unrelated delete preserves it)
    await settings.updateSettings({
      upsertLlmProfile: {
        id: 'prof-deck',
        name: 'Deck Gemini',
        provider: 'gemini',
        model: 'gemini-3.1-pro-preview',
        activate: true,
      },
    });
    await settings.updateSettings({
      upsertLlmProfile: {
        id: 'prof-script-ds',
        name: 'Script DeepSeek',
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'deepseek-chat',
        thinkingEffort: 'low',
        activate: false,
      },
    });
    await settings.updateSettings({
      upsertLlmProfile: {
        id: 'prof-extra',
        name: 'Extra',
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:11435/v1',
        model: 'qwen-plus',
        activate: false,
      },
    });
    await settings.updateSettings({
      studioAgent: {
        scriptModel: {
          engine: 'builtin',
          profileId: 'prof-script-ds',
          model: 'deepseek-reasoner',
          thinkingEffort: 'medium',
        },
      },
    });
    assert.equal(settings.studioAgentSettings().scriptModel?.profileId, 'prof-script-ds');
    assert.equal(settings.resolveStudioAgentForChannel('script').builtinProfileId, 'prof-script-ds');
    assert.equal(settings.resolveStudioAgentForChannel('script').builtinModel, 'deepseek-reasoner');
    assert.equal(settings.resolveStudioAgentForChannel('script').builtinThinkingEffort, 'medium');

    // Deleting unrelated profile preserves scriptModel
    await settings.updateSettings({ deleteLlmProfileId: 'prof-extra' });
    assert.equal(settings.studioAgentSettings().scriptModel?.profileId, 'prof-script-ds');

    // Deleting bound profile clears scriptModel cleanly without leaving dangling profileId
    await settings.updateSettings({ deleteLlmProfileId: 'prof-script-ds' });
    assert.equal(settings.studioAgentSettings().scriptModel, null);
    assert.equal(settings.resolveStudioAgentForChannel('script').isScriptOverride, false);
    assert.equal(settings.resolveStudioAgentForChannel('script').builtinProfileId, 'prof-deck');
    assert.equal(spy.isAsyncAvailableCalls, 0, 'profile cleanup without secret keys must NOT probe Keychain');

    // 6. Hand-edited dangling profileId on disk falls back safely to active profile (never forwards stale cross-provider model)
    const rawOnDisk = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8'));
    rawOnDisk.studioAgent = {
      ...rawOnDisk.studioAgent,
      scriptModel: {
        engine: 'builtin',
        profileId: 'prof-ghost-deleted',
        model: 'stale-deepseek-model',
        thinkingEffort: 'high',
      },
    };
    await writeFile(path.join(dir, 'settings.json'), JSON.stringify(rawOnDisk, null, 2), 'utf8');
    await settings.loadSettings();
    const healed = settings.resolveStudioAgentForChannel('script');
    assert.equal(healed.builtinProfileId, 'prof-deck');
    assert.equal(healed.builtinModel, 'gemini-3.1-pro-preview');
  });
});

// ── 2. Studio Agent real channel routing, builtin profile override & session isolation ──

test('Studio Agent: getStudioAgentDriver and builtinAgentDriver route deck vs script independently without mutating activeLlmProfileId', async () => {
  const project = makeDeckProject('split_builtin_routing');
  invalidateStudioAgentSession(project.id);

  // Set up two distinct profiles: active Deck Gemini (high) + non-active Script OpenAI/DeepSeek (low/medium)
  await updateSettings({
    upsertLlmProfile: {
      id: 'deck-gemini-prof',
      name: 'Deck Gemini',
      provider: 'gemini',
      model: 'gemini-3.1-pro-preview',
      thinkingEffort: 'high',
      apiKey: 'AIza-deck-gemini-test-key',
      activate: true,
    },
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'script-openai-prof',
      name: 'Script DeepSeek',
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      thinkingEffort: 'low',
      apiKey: 'sk-script-deepseek-test-key',
      activate: false,
    },
  });
  await updateSettings({
    studioAgent: {
      engine: 'antigravity-cli',
      agyModel: 'gemini-4-neon',
      agyEffort: 'high',
      scriptModel: {
        engine: 'builtin',
        profileId: 'script-openai-prof',
        model: 'deepseek-reasoner',
        thinkingEffort: 'medium',
      },
    },
  });

  // Verify driver selection by channel and explicit engine override
  assert.equal(getStudioAgentDriver(undefined, { chatChannel: 'deck' }).id, 'antigravity-cli');
  assert.equal(getStudioAgentDriver(undefined, { chatChannel: 'script' }).id, 'builtin');
  assert.equal(getStudioAgentDriver(undefined, { scriptOnlyMode: true }).id, 'builtin');
  assert.equal(getStudioAgentDriver('codex-cli', { chatChannel: 'script' }).id, 'codex-cli');

  // Switch deck engine to builtin so both deck & script run via builtinAgentDriver with our turnRunner spy
  await updateSettings({
    studioAgent: {
      engine: 'builtin',
    },
  });

  const captured: Array<{
    channel: string;
    msgCount: number;
    opts: AgentTurnOptions;
  }> = [];

  const runDeckTurn = async (prompt: string) =>
    runStudioAgent({
      host: makeMockHost(project),
      mode: 'chat',
      chatChannel: 'deck',
      userPrompt: prompt,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_sys, msgs, _tools, opts): Promise<AgentTurnResult> => {
        captured.push({ channel: 'deck', msgCount: msgs.length, opts });
        return { text: `deck-ok:${prompt}`, thinking: '', toolCalls: [] };
      },
    });

  const runScriptTurn = async (prompt: string) =>
    runStudioAgent({
      host: makeMockHost(project),
      mode: 'chat',
      chatChannel: 'script',
      userPrompt: prompt,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_sys, msgs, _tools, opts): Promise<AgentTurnResult> => {
        captured.push({ channel: 'script', msgCount: msgs.length, opts });
        return { text: `script-ok:${prompt}`, thinking: '', toolCalls: [] };
      },
    });

  // Turn 1 on deck (uses active global Gemini profile without override)
  await runDeckTurn('把封面大标题再精简一点');
  // Turn 1 on script (uses Script DeepSeek profile explicitly, without mutating activeLlmProfileId)
  await runScriptTurn('把第一页开场白改得更口语');

  assert.equal(settingsView().activeLlmProfileId, 'deck-gemini-prof', 'script run must NEVER mutate global activeLlmProfileId');
  assert.equal(currentSettings().model, 'gemini-3.1-pro-preview');

  assert.equal(captured[0].channel, 'deck');
  assert.equal(captured[0].msgCount, 1);
  assert.equal(captured[0].opts.provider, undefined, 'deck default run should not inject script override');

  assert.equal(captured[1].channel, 'script');
  assert.equal(captured[1].msgCount, 1);
  assert.equal(captured[1].opts.provider, 'openai');
  assert.equal(captured[1].opts.model, 'deepseek-reasoner');
  assert.equal(captured[1].opts.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(captured[1].opts.apiKey, 'sk-script-deepseek-test-key');
  assert.equal(captured[1].opts.thinkingEffort, 'medium');

  // Turn 2 on both channels reuses their own warm sessions independently
  await runDeckTurn('再把副标题对齐一下');
  await runScriptTurn('再加一句承上启下的过渡语');
  assert.ok(captured[2].msgCount >= 3, 'deck turn 2 should reuse warm deck session');
  assert.ok(captured[3].msgCount >= 3, 'script turn 2 should reuse warm script session');

  // Changing scriptModel thinkingEffort invalidates ONLY the script session, keeping deck session warm!
  await updateSettings({
    studioAgent: {
      scriptModel: {
        engine: 'builtin',
        profileId: 'script-openai-prof',
        model: 'deepseek-reasoner',
        thinkingEffort: 'low',
      },
    },
  });

  await runScriptTurn('压缩到 40 秒以内');
  await runDeckTurn('检查一下页面留白');

  assert.equal(captured[4].msgCount, 1, 'changing script thinkingEffort must start a fresh script session');
  assert.equal(captured[4].opts.thinkingEffort, 'low');
  assert.ok(captured[5].msgCount >= 5, 'deck warm session must remain intact when scriptModel changes');

  invalidateStudioAgentSession(project.id);
});

test('Studio Agent CLI driver: deck and script resolve independent model/effort, isolate cliSessions, and 400 retry uses channel effort', async () => {
  const project = makeDeckProject('split_cli_sessions');
  invalidateStudioAgentSession(project.id);

  await updateSettings({
    studioAgent: {
      engine: 'antigravity-cli',
      agyModel: 'gemini-4-neon',
      agyEffort: 'high',
      scriptModel: {
        engine: 'antigravity-cli',
        model: 'gemini-4-carbon',
        thinkingEffort: 'low',
      },
    },
  });

  const calls: Array<{
    channel: string;
    model?: string;
    effort?: string;
    effortOverride?: AgyEffortLevel;
    resumeSessionId?: string;
  }> = [];

  let nextId = 0;
  let inject400OnNextScript = false;

  const driver = createMcpCliAgentDriver({
    id: 'antigravity-cli',
    cliLabel: 'Antigravity CLI',
    progressPrefix: 'Antigravity Agent',
    sessionTtlMs: 60_000,
    getModel: (p) =>
      resolveStudioAgentForChannel(p.chatChannel, p.scriptOnlyMode).agyModel || '',
    getEffort: (p) =>
      resolveStudioAgentForChannel(p.chatChannel, p.scriptOnlyMode).agyEffort || '',
    execTurn: async ({ model, effort, effortOverride, resumeSessionId, recorder }) => {
      const channel = calls.length % 2 === 0 ? 'recorded' : 'recorded';
      calls.push({ channel, model, effort, effortOverride, resumeSessionId });
      if (inject400OnNextScript) {
        inject400OnNextScript = false;
        recorder.appendText('⚠ INVALID_ARGUMENT (code 400): payload too large');
        return { sessionId: `sess-400-${++nextId}` };
      }
      recorder.appendText(`ok:${model}:${effortOverride ?? effort}`);
      return { sessionId: resumeSessionId || `sess-${model}-${++nextId}` };
    },
  });

  // 1. Deck turn 1 & Script turn 1 run with separate models/efforts and create separate sessions
  await driver.run({
    host: makeMockHost(project),
    mode: 'chat',
    chatChannel: 'deck',
    userPrompt: '优化第 2 页布局',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  await driver.run({
    host: makeMockHost(project),
    mode: 'chat',
    chatChannel: 'script',
    userPrompt: '润色第 2 页讲稿',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });

  assert.equal(calls[0].model, 'gemini-4-neon');
  assert.equal(calls[0].effort, 'high');
  assert.equal(calls[0].resumeSessionId, undefined);
  assert.equal(calls[1].model, 'gemini-4-carbon');
  assert.equal(calls[1].effort, 'low');
  assert.equal(calls[1].resumeSessionId, undefined);

  // 2. Deck turn 2 & Script turn 2 each resume their OWN session
  await driver.run({
    host: makeMockHost(project),
    mode: 'chat',
    chatChannel: 'deck',
    userPrompt: '标题再放大一号',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  await driver.run({
    host: makeMockHost(project),
    mode: 'chat',
    chatChannel: 'script',
    userPrompt: '结尾加个停顿',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });

  assert.equal(calls[2].resumeSessionId, 'sess-gemini-4-neon-1');
  assert.equal(calls[3].resumeSessionId, 'sess-gemini-4-carbon-2');

  // 3. Updating scriptModel effort invalidates ONLY script session; deck session remains warm!
  await updateSettings({
    studioAgent: {
      scriptModel: {
        engine: 'antigravity-cli',
        model: 'gemini-4-carbon',
        thinkingEffort: 'high',
      },
    },
  });

  await driver.run({
    host: makeMockHost(project),
    mode: 'chat',
    chatChannel: 'script',
    userPrompt: '深度打磨结构',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  await driver.run({
    host: makeMockHost(project),
    mode: 'chat',
    chatChannel: 'deck',
    userPrompt: '调整卡片间距',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });

  assert.equal(calls[4].resumeSessionId, undefined, 'changing script effort must start fresh script CLI session');
  assert.equal(calls[4].effort, 'high');
  assert.equal(calls[5].resumeSessionId, 'sess-gemini-4-neon-1', 'deck CLI session must survive scriptModel change');

  // 4. 400 retry downgrade reads CURRENT channel's effort (not global deck effort):
  //    (a) Deck = high, Script = low -> script 400 retry must NOT override effort to medium
  await updateSettings({
    studioAgent: {
      agyModel: 'gemini-4-neon',
      agyEffort: 'high',
      scriptModel: {
        engine: 'antigravity-cli',
        model: 'gemini-4-carbon',
        thinkingEffort: 'low',
      },
    },
  });
  const callsBeforeLow400 = calls.length;
  inject400OnNextScript = true;
  await driver.run({
    host: makeMockHost(project),
    mode: 'chat',
    chatChannel: 'script',
    userPrompt: '测试低档位400重试',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.equal(calls.length, callsBeforeLow400 + 2);
  assert.equal(calls[callsBeforeLow400 + 1].effortOverride, undefined, 'script low effort must NOT be bumped to medium on 400 retry');

  //    (b) Deck = low, Script = high -> script 400 retry MUST downgrade effort to medium
  await updateSettings({
    studioAgent: {
      agyModel: 'gemini-4-neon',
      agyEffort: 'low',
      scriptModel: {
        engine: 'antigravity-cli',
        model: 'gemini-4-carbon',
        thinkingEffort: 'high',
      },
    },
  });
  const callsBeforeHigh400 = calls.length;
  inject400OnNextScript = true;
  await driver.run({
    host: makeMockHost(project),
    mode: 'chat',
    chatChannel: 'script',
    userPrompt: '测试高档位400降档重试',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.equal(calls.length, callsBeforeHigh400 + 2);
  assert.equal(calls[callsBeforeHigh400 + 1].effortOverride, 'medium', 'script high effort must downgrade to medium on 400 retry');
  assert.equal(studioAgentSettings().scriptModel?.thinkingEffort, 'high', '400 retry must not mutate persisted scriptModel');

  invalidateStudioAgentSession(project.id);
});

test('Studio AI: generateStudioDeckScripts passes script channel model/effort to sessionRunner instead of deck model', async () => {
  const project = makeDeckProject('split_studio_ai_scripts');

  await updateSettings({
    studioAgent: {
      engine: 'antigravity-cli',
      agyModel: 'gemini-4-neon',
      agyEffort: 'high',
      scriptModel: {
        engine: 'antigravity-cli',
        model: 'gemini-4-carbon',
        thinkingEffort: 'low',
      },
    },
  });

  const seenOpts: Array<{ model?: string; effort?: AgyEffortLevel }> = [];
  await generateStudioDeckScripts({
    outline: project.outline!,
    slides: project.slides,
    targetIndices: [0, 1],
    brief: project.brief,
    enablePolish: false,
    jsonSessionRunner: async (_schema, opts, run) => {
      seenOpts.push({ model: opts?.model, effort: opts?.effort });
      return run({
        alive: true,
        async sendTurn<R>(): Promise<R> {
          return {
            narrativeArc: '测试主线',
            slides: [
              {
                slideNumber: 1,
                guidance: { headline: '开场', flow: ['A'], keyFacts: [], transition: '下一页' },
                script: '第一页测试口播稿内容，简洁自然。',
              },
              {
                slideNumber: 2,
                guidance: { headline: '架构', flow: ['B'], keyFacts: [], transition: '' },
                script: '第二页测试口播稿内容，顺承上页。',
              },
            ],
          } as R;
        },
        async close() {},
      });
    },
  });

  assert.equal(seenOpts.length, 1);
  assert.equal(seenOpts[0].model, 'gemini-4-carbon');
  assert.equal(seenOpts[0].effort, 'low');

  // Empty scriptModel model/effort on antigravity-cli passes empty string (never inherits deck Neon High)
  await updateSettings({
    studioAgent: {
      scriptModel: { engine: 'antigravity-cli' },
    },
  });
  await generateStudioDeckScripts({
    outline: project.outline!,
    slides: project.slides,
    targetIndices: [0],
    brief: project.brief,
    enablePolish: false,
    jsonSessionRunner: async (_schema, opts, run) => {
      seenOpts.push({ model: opts?.model, effort: opts?.effort });
      return run({
        alive: true,
        async sendTurn<R>(): Promise<R> {
          return {
            narrativeArc: '测试主线',
            slides: [
              {
                slideNumber: 1,
                guidance: { headline: '开场', flow: ['A'], keyFacts: [], transition: '' },
                script: '第一页默认模型测试口播稿内容。',
              },
            ],
          } as R;
        },
        async close() {},
      });
    },
  });
  assert.equal(seenOpts[1].model, '');
  assert.equal(seenOpts[1].effort, '');
});

// ── 3. Frontend channelModel logic, ApiKeyNotice & static component regressions ──

function loadTranspiledFrontendModule<T>(relPath: string): T {
  const absPath = path.resolve(__dirname, '..', relPath);
  const src = require('node:fs').readFileSync(absPath, 'utf8') as string;
  // Strip CSS side-effect imports and JSX icon imports if testing pure helper exports
  const stripped = src
    .replace(/^\s*import\s+['"][^'"]+\.css['"];?\s*$/gm, '')
    .replace(/^\s*import\s+\{[^}]*\}\s+from\s+['"]@remixicon\/react['"];?\s*$/gm, '');
  const code = ts.transpileModule(stripped, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const mod = { exports: {} as T };
  vm.runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: rendererRequire((id: string) => {
      if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null };
      throw new Error(`Unexpected require in unit harness: ${id}`);
    }),
  });
  return mod.exports;
}

test('Frontend channelModel & describeMissingEngine: readiness and notices are strictly isolated per channel', () => {
  interface ChannelModelExports {
    isChannelModelReady(channel: 'deck' | 'script', ctx: Record<string, unknown>): boolean;
    resolveEffectiveChannelModel(
      channel: 'deck' | 'script',
      ctx: Record<string, unknown>,
    ): { engine: string; profileId?: string; model?: string; thinkingEffort?: string };
  }
  interface NoticeExports {
    describeMissingEngine(
      studioAgent?: StudioAgentSettingsView,
      opts?: { channel?: 'deck' | 'script'; llmProfiles?: LlmProfileView[]; activeLlmProfileId?: string },
    ): { isCli: boolean; title: string; description: string; actionLabel: string; toastText: string };
  }
  const channelMod = loadTranspiledFrontendModule<ChannelModelExports>(
    'src/prep/studio/channelModel.ts',
  );
  const noticeMod = loadTranspiledFrontendModule<NoticeExports>(
    'src/prep/shared/ApiKeyNotice.tsx',
  );

  const profiles: LlmProfileView[] = [
    {
      id: 'prof-empty',
      name: '空配置 Gemini',
      provider: 'gemini',
      baseUrl: '',
      model: 'gemini-3.1-pro-preview',
      assistModel: 'gemini-flash-latest',
      vision: true,
      thinkingEffort: 'high',
      keySource: 'none',
      keyHint: '',
      hasOwnKey: false,
      isActive: true,
    },
    {
      id: 'prof-ready',
      name: 'DeepSeek',
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      assistModel: 'deepseek-chat',
      vision: false,
      thinkingEffort: 'low',
      keySource: 'settings',
      keyHint: '8888',
      hasOwnKey: true,
      isActive: false,
    },
  ];
  const llmSettings: LlmSettingsView = {
    provider: 'gemini',
    baseUrl: '',
    model: 'gemini-3.1-pro-preview',
    assistModel: 'gemini-flash-latest',
    vision: true,
    thinkingEffort: 'high',
    keySource: 'none',
    keyHint: '',
    hasOwnKey: false,
  };

  // Scenario A: Deck uses keyless builtin (not ready), Script uses detected Antigravity CLI (ready!)
  const agentA: StudioAgentSettingsView = {
    engine: 'builtin',
    cliBin: '',
    agyModel: 'gemini-4-neon',
    agyEffort: 'high',
    claudeDetected: false,
    claudePath: '',
    codexDetected: false,
    codexPath: '',
    agyDetected: true,
    agyPath: '/usr/local/bin/agy',
    scriptModel: { engine: 'antigravity-cli', model: 'gemini-4-carbon', thinkingEffort: 'low' },
  };
  const ctxA = {
    studioAgent: agentA,
    llmSettings,
    llmModel: 'gemini-3.1-pro-preview',
    llmProfiles: profiles,
    activeLlmProfileId: 'prof-empty',
    fallbackHasKey: false,
  };
  assert.equal(channelMod.isChannelModelReady('deck', ctxA), false);
  assert.equal(channelMod.isChannelModelReady('script', ctxA), true, 'ready CLI scriptModel must not be blocked by keyless deck');

  // Scenario B: Deck uses detected Antigravity CLI (ready), Script uses undetected Codex CLI (not ready)
  const agentB: StudioAgentSettingsView = {
    ...agentA,
    engine: 'antigravity-cli',
    scriptModel: { engine: 'codex-cli', model: 'gpt-5.4' },
  };
  const ctxB = { ...ctxA, studioAgent: agentB };
  assert.equal(channelMod.isChannelModelReady('deck', ctxB), true);
  assert.equal(channelMod.isChannelModelReady('script', ctxB), false);
  const missingScriptB = noticeMod.describeMissingEngine(agentB, {
    channel: 'script',
    llmProfiles: profiles,
    activeLlmProfileId: 'prof-empty',
  });
  assert.equal(missingScriptB.isCli, true);
  assert.match(missingScriptB.title, /Codex CLI/);

  // Scenario C: Deck uses keyless profile A (not ready), Script uses ready profile B (ready!)
  const agentC: StudioAgentSettingsView = {
    ...agentA,
    engine: 'builtin',
    scriptModel: { engine: 'builtin', profileId: 'prof-ready', model: 'deepseek-chat', thinkingEffort: 'low' },
  };
  const ctxC = { ...ctxA, studioAgent: agentC };
  assert.equal(channelMod.isChannelModelReady('deck', ctxC), false);
  assert.equal(channelMod.isChannelModelReady('script', ctxC), true);

  // Scenario D: Deck uses detected CLI (ready), Script uses keyless profile A (not ready) -> describes profile A
  const agentD: StudioAgentSettingsView = {
    ...agentA,
    engine: 'antigravity-cli',
    scriptModel: { engine: 'builtin', profileId: 'prof-empty', model: 'gemini-3.1-pro-preview' },
  };
  const ctxD = { ...ctxA, studioAgent: agentD };
  assert.equal(channelMod.isChannelModelReady('deck', ctxD), true);
  assert.equal(channelMod.isChannelModelReady('script', ctxD), false);
  const missingScriptD = noticeMod.describeMissingEngine(agentD, {
    channel: 'script',
    llmProfiles: profiles,
    activeLlmProfileId: 'prof-empty',
  });
  assert.equal(missingScriptD.isCli, false);
  assert.match(missingScriptD.title, /空配置 Gemini/);

  // Scenario E: When scriptModel is null, resolveEffectiveChannelModel('script') smoothly derives from PPT deck model
  const agentE: StudioAgentSettingsView = {
    ...agentA,
    engine: 'antigravity-cli',
    agyModel: 'gemini-4-neon',
    agyEffort: 'high',
    scriptModel: null,
  };
  const effE = channelMod.resolveEffectiveChannelModel('script', { ...ctxA, studioAgent: agentE });
  assert.deepEqual(
    { ...effE },
    {
      engine: 'antigravity-cli',
      model: 'gemini-4-neon',
      thinkingEffort: 'high',
    },
  );
});

test('Frontend regressions: StudioModelPicker controlled mode, StudioComposer channel binding, StudioPage/DeckWorkbenchPage guards, and SettingsPage section', async () => {
  const root = path.resolve(__dirname, '..');
  const readSrc = (rel: string) => readFile(path.join(root, rel), 'utf8');

  const [pickerSrc, composerSrc, studioPageSrc, deckPageSrc, settingsPageSrc] = await Promise.all([
    readSrc('src/prep/studio/StudioModelPicker.tsx'),
    readSrc('src/prep/studio/StudioComposer.tsx'),
    readSrc('src/prep/StudioPage.tsx'),
    readSrc('src/prep/DeckWorkbenchPage.tsx'),
    readSrc('src/prep/SettingsPage.tsx'),
  ]);

  // 1. StudioModelPicker: controlled branch handles effort + confirmCacheInvalidation via onControlledChange and NEVER writes global settings
  const controlledBlockStart = pickerSrc.indexOf('if (isControlled && onControlledChange)');
  assert.ok(controlledBlockStart > 0, 'StudioModelPicker must have explicit controlled commit branch');
  const controlledBlockEnd = pickerSrc.indexOf('// Effort-only change on the already-active model:', controlledBlockStart + 200);
  // Look for the uncontrolled section right after the controlled block's final `return;`
  const uncontrolledMarker = pickerSrc.indexOf('if (target.engine === \'antigravity-cli\') {\n          const val = nextEffort as AgyEffortLevel;', controlledBlockStart);
  assert.ok(uncontrolledMarker > controlledBlockStart);
  const controlledBranch = pickerSrc.slice(controlledBlockStart, uncontrolledMarker);
  assert.equal(controlledBranch.includes('api.updateSettings'), false, 'controlled mode must NEVER call api.updateSettings');
  assert.ok(controlledBranch.includes('confirmCacheInvalidation'), 'controlled mode must respect confirmCacheInvalidation');
  assert.ok(controlledBranch.includes('onControlledChange(nextSelection)'), 'controlled mode must commit via onControlledChange');
  assert.ok(pickerSrc.includes('scopeLabel?: string;'), 'StudioModelPicker must accept optional scopeLabel');
  assert.ok(
    pickerSrc.includes('讲稿模型：{0}（与 PPT 页面模型分开记忆') &&
      pickerSrc.includes('PPT 页面模型：{0}（与讲稿模型分开记忆'),
    'StudioModelPicker tooltip must clearly distinguish deck vs script channel memory',
  );

  // 2. StudioComposer: binds script channel to controlledValue + scriptModel-only updateSettings
  assert.ok(composerSrc.includes("resolveEffectiveChannelModel('script'"), 'StudioComposer must derive script controlledValue');
  assert.ok(
    composerSrc.includes('api.updateSettings({ studioAgent: { scriptModel: selection } })'),
    'StudioComposer script model switch must ONLY update studioAgent.scriptModel',
  );
  assert.ok(
    composerSrc.includes("scopeLabel={isScriptStep ? tr('讲稿模型') : tr('PPT 页面模型')}"),
    'StudioComposer must pass channel scopeLabel to StudioModelPicker',
  );
  assert.ok(
    composerSrc.includes('onControlledChange={isScriptStep ? handleScriptModelChange : undefined}'),
    'StudioComposer must keep deck channel uncontrolled and script channel controlled',
  );

  // 3. StudioPage & DeckWorkbenchPage: independent channel readiness checks
  assert.ok(studioPageSrc.includes("isChannelModelReady('deck'"), 'StudioPage must compute deckHasKey via isChannelModelReady');
  assert.ok(studioPageSrc.includes("isChannelModelReady('script'"), 'StudioPage must compute scriptHasKey via isChannelModelReady');
  assert.ok(studioPageSrc.includes("guardKey('script')"), 'StudioPage must guard script actions with channel-scoped guardKey');
  assert.ok(deckPageSrc.includes("isChannelModelReady('script'"), 'DeckWorkbenchPage must compute scriptHasKey via isChannelModelReady');
  assert.ok(deckPageSrc.includes("channel: 'script'"), 'DeckWorkbenchPage must scope describeMissingEngine to script channel');

  // 4. SettingsPage: dedicated 讲稿助手模型 group + Segmented + StudioModelPicker + search index entries
  assert.ok(settingsPageSrc.includes('function StudioScriptModelSection'), 'SettingsPage must define StudioScriptModelSection');
  assert.ok(settingsPageSrc.includes("<Group title={tr('讲稿助手模型')}>"), 'SettingsPage must render 讲稿助手模型 Group');
  assert.ok(
    settingsPageSrc.includes("label: tr('跟随 PPT 页面模型')") && settingsPageSrc.includes("label: tr('单独指定模型')"),
    'SettingsPage must expose Segmented toggle between following PPT deck model and custom script model',
  );
  assert.ok(
    settingsPageSrc.includes("id: 'agent-script-model'") &&
      settingsPageSrc.includes('讲稿模型') &&
      settingsPageSrc.includes('scriptModel') &&
      settingsPageSrc.includes('分开') &&
      settingsPageSrc.includes('独立模型'),
    'SETTINGS_SEARCH_INDEX must index script model search keywords',
  );

  // 5. P1 #3 frontend guard regression: DeckWorkbenchPage & main.tsx must gate ALL external script actions on script channel
  assert.equal(
    deckPageSrc.includes('guardBuiltinKey'),
    false,
    'DeckWorkbenchPage must not check global guardBuiltinKey for external deck script operations',
  );
  assert.match(deckPageSrc, /const handleRewriteSlideCards = useCallback\([\s\S]*?if \(!guardScriptKey\(\)\) return false;/);
  assert.match(deckPageSrc, /const handleRebalanceScripts = useCallback\([\s\S]*?if \(rewriteStale && !guardScriptKey\(\)\) return;/);
  assert.match(deckPageSrc, /const handleGenerateDeckScripts = useCallback\([\s\S]*?if \(!guardScriptKey\(\)\) return \{ generated: 0, skippedEdited: 0 \};/);
  assert.match(deckPageSrc, /if \(!scriptHasKey\) \{\s*const missing = describeMissingEngine\(studioAgent,/);

  const mainSrc = await readSrc('src/prep/main.tsx');
  assert.match(mainSrc, /const scriptChannelReady = useMemo\([\s\S]*?isChannelModelReady\('script'/);
  assert.match(mainSrc, /const requireKey = useCallback\(\(\) => \{\s*if \(scriptChannelReady\) return true;/);
});

// ── 4. P1 #3 Regression: External Deck Generation, Single-Slide Rewrite & Budget Rewrite Honor Independent Script Model ──

function makeExternalDeck(id: string): Deck {
  const slides: Deck['slides'] = [
    {
      id: `ds-${id}-1`,
      index: 1,
      hidden: false,
      title: '总体架构演进',
      text: '多活架构与零停机切换方案，端到端延迟下降 45%。',
      notes: '强调核心 SLA 99.99%',
      status: 'done',
      cards: {
        guidance: {
          headline: '多活架构保障高可用',
          flow: ['现状挑战', '多活落地', '延迟收益'],
          keyFacts: ['延迟下降 45%', 'SLA 99.99%'],
          transition: '接下来看容灾切换机制。',
        },
        verbatim: {
          script: '各位好，第一页我们看总体架构演进，核心收益是延迟下降百分之四十五。',
          forSec: 60,
          forChars: 240,
        },
      },
    },
    {
      id: `ds-${id}-2`,
      index: 2,
      hidden: false,
      title: '灰度发布与回滚',
      text: '按租户分批放量，三分钟完成自动回滚。',
      notes: '举例金融客户灰度案例',
      status: 'done',
      cards: {
        guidance: {
          headline: '分批灰度降低上线风险',
          flow: ['分批放量', '自动回滚'],
          keyFacts: ['三分钟回滚'],
          transition: '以上就是本期方案汇报。',
        },
        verbatim: {
          script: '第二页讲灰度发布与回滚，按租户分批放量，三分钟就能自动回滚。',
          forSec: 60,
          forChars: 240,
        },
      },
    },
  ];
  return {
    id,
    name: '外部文稿模型测试.pptx',
    sourcePath: path.join(tmpRoot, `${id}.pptx`),
    model: 'deck-model',
    updatedAt: '2026-12-30T00:00:00.000Z',
    slides,
    timing: makeTiming(slides, 180, 0),
  };
}

test('P1 #3: External deck generate_deck_scripts, rewriteSlideCards & rewriteScripts route to Codex CLI scriptModel and never leak to deck-model', async () => {
  await updateSettings({
    upsertLlmProfile: {
      id: 'ext-deck-global',
      name: 'Global Deck Gemini',
      provider: 'gemini',
      model: 'deck-model',
      thinkingEffort: 'high',
      apiKey: 'AIza-global-deck-key',
      activate: true,
    },
  });
  await updateSettings({
    studioAgent: {
      engine: 'builtin',
      scriptModel: {
        engine: 'codex-cli',
        model: 'gpt-5.4-codex-script',
        thinkingEffort: 'low',
      },
    },
  });

  assert.equal(activeCardModel(), 'deck-model', 'global active card model must remain deck-model');

  const apiCalls: Array<{ model: string; options?: GenerateOptions }> = [];
  const codexCalls: Array<{ model?: string; effort?: string; sys: string }> = [];

  const mockCardDeps = {
    generateJson: async <T>(
      model: string,
      _sys: string,
      _parts: Part[],
      _schema: object,
      options?: GenerateOptions,
    ): Promise<T> => {
      apiCalls.push({ model, options });
      throw new Error(`Unexpected global builtin API call with model=${model}`);
    },
    generateJsonViaCodexCli: async <T>(
      sys: string,
      _user: string,
      schema: Record<string, unknown>,
      options?: { model?: string; effort?: string },
    ): Promise<T> => {
      codexCalls.push({ model: options?.model, effort: options?.effort, sys });
      const props = (schema.properties ?? {}) as Record<string, unknown>;
      if ('pages' in props) {
        return {
          pages: [
            { index: 1, priority: 'must', brief: '多活架构降延迟 45%' },
            { index: 2, priority: 'normal', brief: '三分钟自动回滚' },
          ],
        } as T;
      }
      if ('slides' in props) {
        return {
          narrativeArc: '先讲多活架构，再讲三分钟回滚保障',
          slides: [
            {
              slideNumber: 1,
              guidance: { headline: '多活架构稳定提速', flow: ['痛点', '架构'], keyFacts: ['45%'], transition: '看灰度机制' },
              script: '第一页我们看多活架构演进，整体延迟直接降了百分之四十五，线上体验更稳。',
            },
            {
              slideNumber: 2,
              guidance: { headline: '灰度三分钟回滚', flow: ['分批', '回滚'], keyFacts: ['3分钟'], transition: '汇报到此结束' },
              script: '第二页讲灰度发布与回滚，按租户逐步放量，发现异常三分钟自动回滚。',
            },
          ],
        } as T;
      }
      if ('guidance' in props && 'verbatim' in props) {
        return {
          guidance: { headline: '单页改写多活亮点', flow: ['结论', '数字'], keyFacts: ['45%'], transition: '切到灰度页' },
          verbatim: {
            script:
              '先抛结论，多活架构上线后整体端到端延迟直接下降百分之四十五，全年核心链路 SLA 稳稳守在四个九以上。' +
              '这套方案把读写流量按地域就近调度，单机房抖动时自动无感切流，业务侧和终端客户完全感知不到中断。' +
              '落地过程里我们也同步补齐了跨区域数据一致性和压测演练，确保高峰期依然从容扛住流量冲击。' +
              '下面我们顺着这个高可用底座，继续看看灰度发布和三分钟回滚是怎么兜底的。',
          },
        } as T;
      }
      if ('script' in props) {
        return {
          script:
            '按新时长重写后的口播稿：先抛核心收益，多活架构上线后延迟直接下降百分之四十五，全年核心 SLA 稳在四个九以上。' +
            '通过就近路由和自动切流机制，单点故障不会影响线上业务连续性，高峰期也能稳定承压。' +
            '同时我们在跨机房一致性校验和全链路压测上做了充分准备，上线前就排除了潜在瓶颈，为后续分批灰度打下了稳固基础。',
        } as T;
      }
      return { edits: [] } as T;
    },
  };

  const deck = makeExternalDeck('ext-codex-script-model');
  await saveDeck(deck);

  const prep = new PrepService({ cardLlmDeps: mockCardDeps });
  await prep.openDeck(deck.id);

  let agentTurn = 0;
  const deckScriptSvc = new DeckScriptService(prep, {
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        engine: 'builtin',
        disableSessionReuse: true,
        turnRunner: async () => {
          agentTurn += 1;
          if (agentTurn === 1) {
            return {
              thinking: '',
              text: '',
              toolCalls: [
                {
                  id: 'tc-gen-1',
                  name: 'generate_deck_scripts',
                  args: { mode: 'all', preserveEdited: false },
                },
              ],
            };
          }
          return { thinking: '', text: '已通过讲稿模型完成全篇口播稿生成。', toolCalls: [] };
        },
      }),
  });

  // 1) DeckScriptService `generate_deck_scripts` tool -> prep.runDeckScriptsInternal -> card-generator
  await deckScriptSvc.sendChat({ prompt: '帮我重新生成全篇口播稿', activeSlideIndex: 0 });
  assert.equal(apiCalls.length, 0, 'global builtin deck-model API must NEVER be called when scriptModel is codex-cli');
  assert.ok(codexCalls.length >= 2, 'generate_deck_scripts + trims should run via Codex CLI');
  for (const call of codexCalls) {
    assert.equal(call.model, 'gpt-5.4-codex-script');
    assert.equal(call.effort, 'low');
  }
  assert.match(prep.deck!.slides[0].cards!.verbatim.script, /多活架构演进/);

  // 2) Single-slide rewrite via DeckScriptService -> prep.rewriteSlideCards
  const beforeRewriteCount = codexCalls.length;
  const rewriteOk = await deckScriptSvc.rewriteSlideCards(0, 'punchy', '结论先行');
  assert.equal(rewriteOk, true);
  assert.equal(apiCalls.length, 0, 'single-slide rewrite must NEVER leak to global deck-model');
  assert.ok(codexCalls.length > beforeRewriteCount);
  assert.equal(codexCalls[beforeRewriteCount].model, 'gpt-5.4-codex-script');
  assert.equal(codexCalls[beforeRewriteCount].effort, 'low');
  assert.match(prep.deck!.slides[0].cards!.verbatim.script, /先抛结论/);

  // 3) Budget script rewrite via prep.rewriteScripts([1])
  const beforeBudgetCount = codexCalls.length;
  await prep.rewriteScripts([1]);
  assert.equal(apiCalls.length, 0, 'budget script rewrite must NEVER leak to global deck-model');
  assert.ok(codexCalls.length > beforeBudgetCount);
  assert.equal(codexCalls[beforeBudgetCount].model, 'gpt-5.4-codex-script');
  assert.equal(codexCalls[beforeBudgetCount].effort, 'low');
  assert.match(prep.deck!.slides[0].cards!.verbatim.script, /按新时长重写/);
});

test('P1 #3: External deck generation & rewrites pass full llmOverride for independent builtin API profile without mutating global deck-model', async () => {
  await updateSettings({
    upsertLlmProfile: {
      id: 'ext-deck-global-2',
      name: 'Global Deck Gemini 2',
      provider: 'gemini',
      model: 'deck-model',
      thinkingEffort: 'high',
      apiKey: 'AIza-global-deck-key-2',
      activate: true,
    },
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'ext-script-openai',
      name: 'Script OpenAI Profile',
      provider: 'openai',
      baseUrl: 'https://script-api.example.com/v1',
      model: 'script-profile-default',
      thinkingEffort: 'low',
      vision: false,
      apiKey: 'sk-independent-script-key',
      activate: false,
    },
  });
  await updateSettings({
    studioAgent: {
      engine: 'builtin',
      scriptModel: {
        engine: 'builtin',
        profileId: 'ext-script-openai',
        model: 'script-custom-model',
        thinkingEffort: 'medium',
      },
    },
  });

  const apiCalls: Array<{ model: string; options?: GenerateOptions }> = [];
  const cliCalls: string[] = [];

  const mockCardDeps = {
    generateJson: async <T>(
      model: string,
      _sys: string,
      _parts: Part[],
      schema: object,
      options?: GenerateOptions,
    ): Promise<T> => {
      apiCalls.push({ model, options });
      const props = ((schema as { properties?: Record<string, unknown> }).properties ?? {});
      if ('pages' in props) {
        return {
          pages: [
            { index: 1, priority: 'must', brief: '核心架构' },
            { index: 2, priority: 'normal', brief: '灰度回滚' },
          ],
        } as T;
      }
      if ('slides' in props) {
        return {
          narrativeArc: '独立 Profile 全篇主线',
          slides: [
            {
              slideNumber: 1,
              guidance: { headline: '独立模型第一页', flow: ['A', 'B'], keyFacts: ['45%'], transition: '下一页' },
              script: '这是独立讲稿模型生成的第一页自然口播稿，把延迟降低百分之四十五讲清楚。',
            },
            {
              slideNumber: 2,
              guidance: { headline: '独立模型第二页', flow: ['C', 'D'], keyFacts: ['3分钟'], transition: '结束' },
              script: '这是独立讲稿模型生成的第二页自然口播稿，三分钟即可完成自动回滚。',
            },
          ],
        } as T;
      }
      if ('guidance' in props && 'verbatim' in props) {
        return {
          guidance: { headline: '独立模型单页改写', flow: ['核心'], keyFacts: ['45%'], transition: '下一页' },
          verbatim: { script: '独立 API 配置单页改写后的口播稿内容，精准贴合业务重点。' },
        } as T;
      }
      if ('script' in props) {
        return { script: '独立 API 配置按时长重写后的口播稿内容。' } as T;
      }
      return { edits: [] } as T;
    },
    generateJsonViaCodexCli: async <T>(): Promise<T> => {
      cliCalls.push('codex');
      throw new Error('Unexpected codex call');
    },
    generateJsonViaClaudeCli: async <T>(): Promise<T> => {
      cliCalls.push('claude');
      throw new Error('Unexpected claude call');
    },
    generateJsonViaAgyCli: async <T>(): Promise<T> => {
      cliCalls.push('agy');
      throw new Error('Unexpected agy call');
    },
  };

  const deck = makeExternalDeck('ext-builtin-profile-model');
  await saveDeck(deck);

  const prep = new PrepService({ cardLlmDeps: mockCardDeps });
  await prep.openDeck(deck.id);

  // 1) Batch generate via runDeckScriptsInternal (same path as generate_deck_scripts tool)
  const batchRes = await prep.generateDeckScripts({ mode: 'all', preserveEdited: false });
  assert.equal(batchRes.generated, 2);

  // 2) Single-slide rewrite
  const rewriteOk = await prep.rewriteSlideCards(0, 'shorten');
  assert.equal(rewriteOk, true);

  // 3) Budget script rewrite
  await prep.rewriteScripts([1]);

  assert.equal(cliCalls.length, 0);
  assert.ok(apiCalls.length >= 4, `expected at least 4 API calls (cohesive, trims, rewrite, script), got ${apiCalls.length}`);
  for (const call of apiCalls) {
    assert.equal(call.model, 'script-custom-model', 'must use scriptModel, never global deck-model');
    assert.notEqual(call.model, 'deck-model');
    assert.equal(call.options?.provider, 'openai');
    assert.equal(call.options?.baseUrl, 'https://script-api.example.com/v1');
    assert.equal(call.options?.apiKey, 'sk-independent-script-key');
    assert.equal(call.options?.thinkingEffort, 'medium');
  }
  assert.equal(activeCardModel(), 'deck-model', 'global activeCardModel must remain unchanged');
  assert.equal(settingsView().activeLlmProfileId, 'ext-deck-global-2');

  // 4) Antigravity CLI & Claude CLI single-slide rewrites also route to their respective CLI executors
  const agyCalls: Array<{ model?: string; effort?: string }> = [];
  const claudeCalls: Array<{ model?: string }> = [];
  const cliPrep = new PrepService({
    cardLlmDeps: {
      generateJson: async () => {
        throw new Error('CLI scriptModel must never invoke builtin generateJson');
      },
      generateJsonViaAgyCli: async <T>(
        _sys: string,
        _user: string,
        schema: Record<string, unknown>,
        opts?: { model?: string; effort?: string },
      ): Promise<T> => {
        agyCalls.push({ model: opts?.model, effort: opts?.effort });
        const props = (schema.properties ?? {}) as Record<string, unknown>;
        if ('pages' in props) return { pages: [] } as T;
        return {
          guidance: { headline: 'Agy 改写', flow: ['A'], keyFacts: [], transition: '' },
          verbatim: { script: '由 Antigravity CLI 改写的外部文稿单页口播稿内容。' },
        } as T;
      },
      generateJsonViaClaudeCli: async <T>(
        _sys: string,
        _user: string,
        schema: Record<string, unknown>,
        opts?: { model?: string },
      ): Promise<T> => {
        claudeCalls.push({ model: opts?.model });
        const props = (schema.properties ?? {}) as Record<string, unknown>;
        if ('pages' in props) return { pages: [] } as T;
        return {
          guidance: { headline: 'Claude 改写', flow: ['A'], keyFacts: [], transition: '' },
          verbatim: { script: '由 Claude CLI 改写的外部文稿单页口播稿内容。' },
        } as T;
      },
    },
  });
  await cliPrep.openDeck(deck.id);

  await updateSettings({
    studioAgent: {
      engine: 'builtin',
      scriptModel: { engine: 'antigravity-cli', model: 'gemini-4-carbon', thinkingEffort: 'low' },
    },
  });
  assert.equal(await cliPrep.rewriteSlideCards(0, 'expand'), true);
  assert.ok(agyCalls.length >= 1);
  assert.equal(agyCalls[0].model, 'gemini-4-carbon');
  assert.equal(agyCalls[0].effort, 'low');

  await updateSettings({
    studioAgent: {
      engine: 'builtin',
      scriptModel: { engine: 'claude-cli', model: 'claude-sonnet-4-5' },
    },
  });
  assert.equal(await cliPrep.rewriteSlideCards(0, 'transition'), true);
  assert.ok(claudeCalls.length >= 1);
  assert.equal(claudeCalls[0].model, 'claude-sonnet-4-5');
});
