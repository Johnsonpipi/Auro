import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  geminiEffortsForModel,
  generateJson as generateGeminiJson,
  resetGeminiJsonCacheCapsForTest,
} from './gemini';
import {
  ensureGeminiExplicitCache,
  resetGeminiExplicitCacheForTest,
} from './gemini-cache';
import { buildOpenAiJsonBody } from './llm';
import {
  resetAgentCapabilityCachesForTest,
  runAgentTurn,
} from './llm-agent';
import {
  currentSettings,
  imageGenKeyInfo,
  loadSettings,
  openaiApiKey,
  qwenApiKey,
  resolveLlmProfileAuth,
  settingsView,
  studioAgentSettings,
  updateSettings,
} from './settings';

let tmpRoot = '';
let prevSettingsRoot: string | undefined;
let prevGeminiKey: string | undefined;
let prevGeminiModel: string | undefined;
let prevOpenAiKey: string | undefined;
let prevDashScopeKey: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-review-regressions-'));
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  prevGeminiKey = process.env.GEMINI_API_KEY;
  prevGeminiModel = process.env.GEMINI_MODEL;
  prevOpenAiKey = process.env.OPENAI_API_KEY;
  prevDashScopeKey = process.env.DASHSCOPE_API_KEY;
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_MODEL;
  delete process.env.OPENAI_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
});

after(async () => {
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = prevGeminiKey;
  if (prevGeminiModel === undefined) delete process.env.GEMINI_MODEL;
  else process.env.GEMINI_MODEL = prevGeminiModel;
  if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = prevOpenAiKey;
  if (prevDashScopeKey === undefined) delete process.env.DASHSCOPE_API_KEY;
  else process.env.DASHSCOPE_API_KEY = prevDashScopeKey;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function resetSettingsFile(raw: Record<string, unknown> = {}) {
  await writeFile(path.join(tmpRoot, 'settings.json'), JSON.stringify(raw, null, 2), 'utf8');
  await loadSettings();
}

// ── P1-1: New keyless profile must NEVER inherit global Gemini key ───────────

test('P1-1: new OpenAI profile without apiKey stays keySource=none and never inherits global Gemini key', async () => {
  await resetSettingsFile({
    apiKey: { encrypted: false, value: 'fixture-g-secret-gemini-key-9999' },
    model: 'gemini-2.5-pro',
  });

  await updateSettings({
    upsertLlmProfile: {
      id: 'openai-custom',
      name: '自建中转站',
      provider: 'openai',
      baseUrl: 'https://relay.example.com/v1',
      model: 'gpt-5',
      activate: false,
    },
  });

  const view = settingsView();
  const openaiProfile = (view.llmProfiles ?? []).find((p) => p.id === 'openai-custom');
  assert.ok(openaiProfile);
  assert.equal(openaiProfile.keySource, 'none');
  assert.equal(openaiProfile.keyHint, '');
  assert.equal(openaiProfile.hasOwnKey, false);

  const auth = resolveLlmProfileAuth('openai-custom');
  assert.ok(auth);
  assert.equal(auth.key, '');
  assert.equal(auth.keySource, 'none');
});

// ── P1-2: Switching provider or origin clears bound apiKey ───────────────────

test('P1-2: switching provider or baseUrl origin on an existing profile clears its bound apiKey', async () => {
  await resetSettingsFile();

  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      name: 'Gateway A',
      provider: 'openai',
      baseUrl: 'https://api-a.example.com/v1',
      model: 'gpt-5',
      apiKey: 'fixture-k-secret-gateway-a-1234',
      activate: true,
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, 'fixture-k-secret-gateway-a-1234');

  // Same origin, only model/name change -> key MUST be preserved
  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      name: 'Gateway A Renamed',
      model: 'gpt-5-mini',
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, 'fixture-k-secret-gateway-a-1234');

  // Origin changes -> old key MUST be cleared so it is never sent to a different host
  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      baseUrl: 'https://api-b.attacker.example/v1',
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, '');
  assert.equal(resolveLlmProfileAuth('gateway-a')?.keySource, 'none');

  // Re-bind key, then switch provider openai -> gemini -> old OpenAI key MUST be cleared
  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      apiKey: 'fixture-k-gateway-b-5678',
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, 'fixture-k-gateway-b-5678');

  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      provider: 'gemini',
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, '');
  assert.equal(resolveLlmProfileAuth('gateway-a')?.keySource, 'none');
});

// ── P1-3: Deleting last Gemini profile clears legacy stored.apiKey ───────────

test('P1-3: deleting the last Gemini profile clears legacy stored.apiKey and prevents resurrection after reload', async () => {
  await resetSettingsFile({
    apiKey: { encrypted: false, value: 'fixture-g-legacy-gemini-key-4321' },
    model: 'gemini-2.5-pro',
  });

  await updateSettings({
    upsertLlmProfile: {
      id: 'openai-only',
      name: 'OpenAI Only',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
      apiKey: 'fixture-k-openai-only-8888',
      activate: true,
    },
  });

  const beforeDelete = settingsView();
  const geminiProf = (beforeDelete.llmProfiles ?? []).find((p) => p.provider === 'gemini');
  assert.ok(geminiProf);

  await updateSettings({ deleteLlmProfileId: geminiProf.id });

  // In-memory state must have no Gemini key left
  assert.equal(currentSettings().apiKey, '');
  assert.equal(settingsView().geminiKeySource, 'none');
  assert.equal(settingsView().geminiKeyHint, '');

  // Disk file must have removed legacy stored.apiKey
  const persisted = JSON.parse(await readFile(path.join(tmpRoot, 'settings.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(persisted.apiKey, undefined);

  // Reloading from disk must still not resurrect the deleted Gemini key
  await loadSettings();
  assert.equal(currentSettings().apiKey, '');
  assert.equal(settingsView().geminiKeySource, 'none');
});

// ── Finding 8 (Backend): Per-profile favorites isolation + deletion cleanup ──

test('Finding 8: favoriteModels.profiles isolates per profileId and cleans up on profile deletion', async () => {
  await resetSettingsFile();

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
    studioAgent: {
      favoriteModels: {
        profiles: {
          'prof-a': ['model-a', 'model-a-2'],
          'prof-b': ['model-b'],
        },
      },
    },
  });

  assert.deepEqual(studioAgentSettings().favoriteModels?.profiles, {
    'prof-a': ['model-a', 'model-a-2'],
    'prof-b': ['model-b'],
  });

  await updateSettings({ deleteLlmProfileId: 'prof-b' });
  assert.deepEqual(studioAgentSettings().favoriteModels?.profiles, {
    'prof-a': ['model-a', 'model-a-2'],
  });
});

// ── Finding 13: GEMINI_MODEL env var respected during legacy migration ───────

test('Finding 13: legacy profile migration preserves GEMINI_MODEL env var when stored.model is absent', async () => {
  process.env.GEMINI_MODEL = 'gemini-2.5-flash';
  try {
    await resetSettingsFile({
      apiKey: { encrypted: false, value: 'fixture-g-env-model-test' },
    });
    const view = settingsView();
    const geminiProf = (view.llmProfiles ?? []).find((p) => p.provider === 'gemini');
    assert.ok(geminiProf);
    assert.equal(geminiProf.model, 'gemini-2.5-flash');
  } finally {
    delete process.env.GEMINI_MODEL;
  }
});

// ── Finding 6: Gemini 3 Pro effort levels + no poisoning on unrelated 400 ────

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
      // Unrelated 400 error (not about thinkingConfig)
      return new Response(JSON.stringify({ error: { message: 'Invalid image payload format' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] })}\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as unknown as typeof fetch;

  // Turn 1 fails with unrelated 400 — should throw immediately without stripping or poisoning thinkingEffort
  await assert.rejects(
    () =>
      runAgentTurn(
        'sys',
        [{ role: 'user', text: 'hello' }],
        [],
        {
          provider: 'gemini',
          model: 'gemini-3.1-pro-preview',
          apiKey: 'AIza-test-6',
          thinkingEffort: 'high',
          fetchImpl: mockFetch,
        },
      ),
    /Invalid image payload format/,
  );
  assert.equal(callCount, 1);

  // Turn 2 with the same model & effort MUST STILL send thinkingLevel: 'high'
  const res = await runAgentTurn(
    'sys',
    [{ role: 'user', text: 'hello again' }],
    [],
    {
      provider: 'gemini',
      model: 'gemini-3.1-pro-preview',
      apiKey: 'AIza-test-6',
      thinkingEffort: 'high',
      fetchImpl: mockFetch,
    },
  );
  assert.equal(res.text, 'ok');
  const genCfg = (seenBodies[1] as { generationConfig?: { thinkingConfig?: Record<string, unknown> } }).generationConfig;
  assert.equal(genCfg?.thinkingConfig?.thinkingLevel, 'high');
});

// ── Finding 7: Structured JSON paths pass thinkingEffort when !options.fast ──

test('Finding 7: structured JSON generation passes thinkingEffort on Gemini and OpenAI paths when not fast', async () => {
  // 1. OpenAI structured JSON body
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

  // Fast mode must still disable thinking, never send reasoning_effort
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

  // 2. Gemini structured JSON (tool-JSON path)
  resetGeminiJsonCacheCapsForTest();
  resetGeminiExplicitCacheForTest();
  let capturedBody: Record<string, unknown> | null = null;
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const sse = `data: ${JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: {
                  name: 'submit_result',
                  args: { title: '结论标题' },
                },
              },
            ],
          },
        },
      ],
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
      minChars: 999_999, // skip explicit cache creation in this test
      fetchImpl: mockFetch,
    },
  );
  assert.equal(out.title, '结论标题');
  const genCfg = (capturedBody as { generationConfig?: { thinkingConfig?: Record<string, unknown> } } | null)?.generationConfig;
  assert.equal(genCfg?.thinkingConfig?.thinkingLevel, 'high');
  assert.equal(genCfg?.thinkingConfig?.includeThoughts, true);
});

// ── Finding 9: Gemini Explicit Cache isolates by API key & falls back on 403 ─

test('Finding 9: Gemini Explicit Cache isolates handles per API key and falls back inline on HTTP 403', async () => {
  resetGeminiExplicitCacheForTest();
  resetAgentCapabilityCachesForTest();

  let createCount = 0;
  const createFetch = (async () => {
    createCount += 1;
    return new Response(
      JSON.stringify({
        name: `cachedContents/cache-${createCount}`,
        expireTime: new Date(Date.now() + 1800_000).toISOString(),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const bigPrefix = 'A'.repeat(200);
  const handle1 = await ensureGeminiExplicitCache({
    apiKey: 'fixture-g-project-one',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: bigPrefix,
    minChars: 100,
    fetchImpl: createFetch,
  });
  const handle2 = await ensureGeminiExplicitCache({
    apiKey: 'fixture-g-project-two',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: bigPrefix,
    minChars: 100,
    fetchImpl: createFetch,
  });
  // Two different API keys on identical content MUST NOT collide
  assert.equal(handle1, 'cachedContents/cache-1');
  assert.equal(handle2, 'cachedContents/cache-2');
  assert.equal(createCount, 2);

  // HTTP 403 on cachedContent during runAgentTurn must invalidate cache and retry inline
  let turnCalls = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const turnFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/cachedContents')) {
      return new Response(
        JSON.stringify({
          name: 'cachedContents/forbidden-handle',
          expireTime: new Date(Date.now() + 1800_000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    turnCalls += 1;
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    bodies.push(parsed);
    if (turnCalls === 1) {
      return new Response(JSON.stringify({ error: { message: 'Permission denied on cachedContent' } }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'inline-ok' }] } }] })}\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as unknown as typeof fetch;

  const turnRes = await runAgentTurn(
    'sys',
    [{ role: 'user', text: `${bigPrefix}\ndynamic`, staticPrefix: bigPrefix, dynamicSuffix: 'dynamic' }],
    [],
    {
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      apiKey: 'fixture-g-project-three',
      geminiExplicitCacheMinChars: 100,
      fetchImpl: turnFetch,
    },
  );
  assert.equal(turnRes.text, 'inline-ok');
  assert.equal(turnCalls, 2);
  assert.equal(bodies[0].cachedContent, 'cachedContents/forbidden-handle');
  assert.equal(bodies[1].cachedContent, undefined);
});

// ── P2-5: Multi-profile shared key resolution for Qwen ASR / OpenAI / ImageGen ──

test('P2-5: qwenApiKey and imageGenKeyInfo still resolve DashScope profile key when active LLM profile switches to DeepSeek', async () => {
  await resetSettingsFile();

  await updateSettings({
    upsertLlmProfile: {
      id: 'bailian-profile',
      name: '阿里云百炼',
      provider: 'openai',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      apiKey: 'fixture-k-dashscope-shared-9999',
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
      apiKey: 'fixture-k-deepseek-active-1111',
      activate: true,
    },
  });

  // Active profile is now DeepSeek, yet Qwen ASR & DashScope imageGen must still find the saved DashScope profile key!
  assert.equal(qwenApiKey(), 'fixture-k-dashscope-shared-9999');
  const imgInfo = imageGenKeyInfo({
    provider: 'openai',
    codexBin: '',
    geminiModel: 'gemini-2.5-flash-image',
    openaiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    openaiModel: 'wanx2.1-t2i-turbo',
  });
  assert.equal(imgInfo.key, 'fixture-k-dashscope-shared-9999');
  assert.equal(imgInfo.source, 'shared');

  // Coach OpenAI STT pointing at DeepSeek URL finds DeepSeek profile key
  await updateSettings({
    coach: { openaiBaseUrl: 'https://api.deepseek.com/v1' },
  });
  assert.equal(openaiApiKey(), 'fixture-k-deepseek-active-1111');
});
