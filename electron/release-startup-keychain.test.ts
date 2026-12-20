import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

interface SafeStorageSpy {
  available: boolean;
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
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-keychain-startup-'));
  const prevTestRoot = process.env.SETTINGS_TEST_ROOT;
  delete process.env.SETTINGS_TEST_ROOT;

  let seq = 0;
  const decryptedMap = new Map<string, string>();
  const spy: SafeStorageSpy = {
    available: true,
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
    if (prevTestRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevTestRoot;
    await rm(dir, { recursive: true, force: true });
  }
}

test('loadSettings on empty userData dir does not touch safeStorage / macOS Keychain', async () => {
  await withIsolatedSettings(async ({ settings, spy }) => {
    await settings.loadSettings();

    assert.equal(spy.isAsyncAvailableCalls, 0, 'empty install must not probe Keychain on cold start');
    assert.equal(spy.decryptAsyncCalls, 0);
    assert.equal(spy.decryptSyncCalls, 0);
    assert.equal(spy.encryptCalls, 0);

    // Reading views and updating non-secret preferences also avoids Keychain
    const view = settings.settingsView();
    assert.equal(view.keychainEncrypted, true);
    assert.equal(view.hasSessionOnlyKeys, false);

    await settings.updateSettings({ concurrency: 6, tone: 'concise', pace: { autoStart: false } });
    assert.equal(settings.currentSettings().concurrency, 6);
    assert.equal(settings.paceSettings().autoStart, false);
    assert.equal(spy.isAsyncAvailableCalls, 0, 'non-secret setting updates must not probe Keychain');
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
          // Empty or session-only stubs should not wake Keychain either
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

    assert.equal(spy.isAsyncAvailableCalls, 0, 'non-secret settings.json must not probe Keychain');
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
    const encLlm = spy.seedCiphertext('fixture-k-enc-llm-1111');
    const encImage = spy.seedCiphertext('fixture-k-enc-img-2222');
    const encOpenAi = spy.seedCiphertext('fixture-k-enc-asr-3333');
    const encQwen = spy.seedCiphertext('fixture-k-enc-qwen-4444');
    const encProfile = spy.seedCiphertext('fixture-k-enc-prof-5555');

    // 1. Encrypted top-level & profile keys trigger safeStorage probe + async decryption
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify(
        {
          apiKey: { encrypted: false, value: 'fixture-g-legacy-plain-0000' },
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
              apiKey: { encrypted: false, value: 'fixture-g-profile-plain-6666' },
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

    assert.equal(spy.isAsyncAvailableCalls, 1, 'stored keys must probe Keychain once on loadSettings');
    assert.equal(spy.decryptAsyncCalls, 5, 'all 5 encrypted keys must be decrypted asynchronously');
    assert.equal(spy.encryptCalls, 2, 'both legacy plaintext keys must be migrated to encrypted storage');
    assert.equal(spy.decryptSyncCalls, 0, 'cached decrypted keys must not fall back to sync decryptString');

    assert.equal(settings.resolveLlmProfileAuth('gemini-default')?.key, 'fixture-g-profile-plain-6666');
    assert.equal(settings.resolveLlmProfileAuth('custom-openai')?.key, 'fixture-k-enc-prof-5555');
    assert.equal(settings.imageGenKeyInfo().key, 'fixture-k-enc-img-2222');
    assert.equal(settings.openaiApiKey(), 'fixture-k-enc-asr-3333');
    assert.equal(settings.qwenApiKey(), 'fixture-k-enc-qwen-4444');

    const persisted = await readFile(path.join(dir, 'settings.json'), 'utf8');
    assert.equal(persisted.includes('fixture-g-legacy-plain-0000'), false, 'migrated key must not remain plaintext on disk');
    assert.equal(persisted.includes('fixture-g-profile-plain-6666'), false, 'migrated profile key must not remain plaintext on disk');

    // 2. Verify each individual secret field alone triggers safeStorage probing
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
      assert.equal(
        spy.isAsyncAvailableCalls,
        beforeCalls + 1,
        `settings.json containing only ${tc.label} must probe safeStorage`,
      );
    }
  });
});

test('saving a key lazily probes safeStorage after an empty-install startup (both available and unavailable)', async () => {
  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    // Cold start on empty install: 0 safeStorage probes
    await settings.loadSettings();
    assert.equal(spy.isAsyncAvailableCalls, 0);

    // User later saves an API key -> lazily probes safeStorage and encrypts
    await settings.updateSettings({ apiKey: 'fixture-g-lazy-saved-7777' });
    assert.equal(spy.isAsyncAvailableCalls, 1, 'encrypt() must lazily probe safeStorage when saving first key');
    assert.equal(spy.encryptCalls, 1);
    assert.equal(settings.currentSettings().apiKey, 'fixture-g-lazy-saved-7777');
    assert.equal(settings.settingsView().keychainEncrypted, true);

    const diskRaw = await readFile(path.join(dir, 'settings.json'), 'utf8');
    assert.equal(diskRaw.includes('fixture-g-lazy-saved-7777'), false, 'saved key must be encrypted on disk');

    // Simulated restart: settings.json now holds an encrypted key -> loadSettings probes and decrypts
    await settings.loadSettings();
    assert.equal(spy.isAsyncAvailableCalls, 2);
    assert.equal(settings.currentSettings().apiKey, 'fixture-g-lazy-saved-7777');
    assert.equal(spy.decryptSyncCalls, 0);
  });

  // Also verify lazy probe when Keychain is unavailable after empty-install cold start
  await withIsolatedSettings(async ({ dir, settings, spy }) => {
    spy.available = false;
    await settings.loadSettings();
    assert.equal(spy.isAsyncAvailableCalls, 0);

    await settings.updateSettings({ apiKey: 'fixture-g-session-lazy-8888' });
    assert.equal(spy.isAsyncAvailableCalls, 1);
    assert.equal(spy.encryptCalls, 0);
    assert.equal(settings.currentSettings().apiKey, 'fixture-g-session-lazy-8888');
    assert.equal(settings.settingsView().keychainEncrypted, false);
    assert.equal(settings.settingsView().hasSessionOnlyKeys, true);

    const diskRaw = await readFile(path.join(dir, 'settings.json'), 'utf8');
    assert.equal(diskRaw.includes('fixture-g-session-lazy-8888'), false, 'session-only key must never be written to disk');
  });
});

test('scripts/test-startup.cjs passes --use-mock-keychain when spawning Electron', async () => {
  const scriptPath = path.resolve(__dirname, '..', 'scripts', 'test-startup.cjs');
  const source = await readFile(scriptPath, 'utf8');
  assert.ok(source.includes('--use-mock-keychain'), 'startup test harness must pass --use-mock-keychain');
});
