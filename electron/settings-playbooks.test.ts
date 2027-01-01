import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { BUILTIN_PLAYBOOK_IDS } from './types';

const REPO_ROOT = path.resolve(__dirname, '..');

async function readSrc(relPath: string): Promise<string> {
  return readFile(path.join(REPO_ROOT, relPath), 'utf8');
}

async function withIsolatedSettings(
  fn: (ctx: {
    dir: string;
    settings: typeof import('./settings');
    safeStorageCalls: { isAsyncAvailable: number };
  }) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-settings-playbooks-'));
  const prevTestRoot = process.env.SETTINGS_TEST_ROOT;
  delete process.env.SETTINGS_TEST_ROOT;

  const safeStorageCalls = { isAsyncAvailable: 0 };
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
            safeStorageCalls.isAsyncAvailable += 1;
            return true;
          },
          encryptStringAsync: async (plain: string) => Buffer.from(plain, 'utf8'),
          decryptStringAsync: async (buf: Buffer) => ({ result: buf.toString('utf8'), shouldReEncrypt: false }),
          decryptString: (buf: Buffer) => buf.toString('utf8'),
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const isolated = require('./settings') as typeof import('./settings');
    await fn({ dir, settings: isolated, safeStorageCalls });
  } finally {
    modAny._load = origLoad;
    if (prevCache) require.cache[settingsPath] = prevCache;
    else delete require.cache[settingsPath];
    if (prevTestRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevTestRoot;
    await rm(dir, { recursive: true, force: true });
  }
}

interface PlaybooksSectionModule {
  DELIVERY_MODE_LABELS: Record<string, string>;
  CHROME_MODE_LABELS: Record<string, string>;
  formatDeliveryModeLabel(mode: string): string;
  formatChromeModeLabel(mode: string): string;
  parseInlineMarkdown(
    text: string,
    depth?: number,
  ): Array<
    | { kind: 'text'; text: string }
    | { kind: 'code'; text: string }
    | { kind: 'bold'; children: unknown[] }
  >;
  parsePlaybookMarkdown(
    source: string,
  ): Array<
    | { kind: 'heading'; level: 1 | 2 | 3; text: string }
    | { kind: 'ol'; items: Array<{ text: string; subItems: string[] }> }
    | { kind: 'ul'; items: Array<{ text: string; subItems: string[] }> }
    | { kind: 'quote'; text: string }
    | { kind: 'paragraph'; text: string }
  >;
}

async function loadPlaybooksSectionModule(): Promise<PlaybooksSectionModule> {
  const source = await readSrc('src/prep/settings/PlaybooksSettingsSection.tsx');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  const stubRequire = (id: string): unknown => {
    if (id === 'react') {
      return {
        Fragment: 'fragment',
        useCallback: <T extends Function>(fn: T) => fn,
        useEffect: () => {},
        useMemo: <T>(fn: () => T) => fn(),
        useRef: <T>(initial: T) => ({ current: initial }),
        useState: <T>(initial: T | (() => T)) => [
          typeof initial === 'function' ? (initial as () => T)() : initial,
          () => {},
        ],
      };
    }
    if (id === 'react/jsx-runtime') {
      return { jsx: () => null, jsxs: () => null, Fragment: 'fragment' };
    }
    if (id === '@remixicon/react') {
      return new Proxy({}, { get: () => () => null });
    }
    if (id === 'antd') {
      return {
        App: { useApp: () => ({ message: {}, modal: {} }) },
        Button: () => null,
        Input: () => null,
        Modal: () => null,
        Switch: () => null,
        Tooltip: () => null,
      };
    }
    if (
      id === '../../api' ||
      id === '../../shared/clipboard' ||
      id === '../shared/ApiKeyNotice' ||
      id === '../shared/cleanRpcError' ||
      id === '../studio/playbookCommands'
    ) {
      return {};
    }
    return require(id);
  };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, rendererRequire(stubRequire), modObj);
  return modObj.exports as unknown as PlaybooksSectionModule;
}

// ── 1. Backend persistence for extractPlaybookWithTemplate ──

test('extractPlaybookWithTemplate defaults to false, persists across loadSettings reloads, and avoids Keychain probes', async () => {
  await withIsolatedSettings(async ({ dir, settings, safeStorageCalls }) => {
    await settings.loadSettings();
    assert.equal(settings.extractPlaybookWithTemplateEnabled(), false);
    assert.equal(settings.settingsView().extractPlaybookWithTemplate, false);

    // Enable and verify disk persistence + reload round-trip
    await settings.updateSettings({ extractPlaybookWithTemplate: true });
    assert.equal(settings.extractPlaybookWithTemplateEnabled(), true);
    assert.equal(settings.settingsView().extractPlaybookWithTemplate, true);

    const savedJson = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as {
      extractPlaybookWithTemplate?: unknown;
    };
    assert.equal(savedJson.extractPlaybookWithTemplate, true);

    await settings.loadSettings();
    assert.equal(settings.extractPlaybookWithTemplateEnabled(), true);
    assert.equal(settings.settingsView().extractPlaybookWithTemplate, true);

    // Toggle back to false and reload
    await settings.updateSettings({ extractPlaybookWithTemplate: false });
    await settings.loadSettings();
    assert.equal(settings.extractPlaybookWithTemplateEnabled(), false);
    assert.equal(settings.settingsView().extractPlaybookWithTemplate, false);

    // Corrupt non-boolean values fall back safely to false
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ extractPlaybookWithTemplate: 'yes' }),
      'utf8',
    );
    await settings.loadSettings();
    assert.equal(settings.extractPlaybookWithTemplateEnabled(), false);
    assert.equal(settings.settingsView().extractPlaybookWithTemplate, false);

    // Pure boolean preference never wakes macOS Keychain / safeStorage
    assert.equal(safeStorageCalls.isAsyncAvailable, 0);
  });
});

// ── 2. PlaybooksSettingsSection localization & pure JSX Markdown parser ──

test('PlaybooksSettingsSection localizes delivery/chrome modes and parses all 8 built-in playbook markdown files cleanly', async () => {
  const mod = await loadPlaybooksSectionModule();

  assert.equal(mod.formatDeliveryModeLabel('live-talk'), '现场主讲');
  assert.equal(mod.formatDeliveryModeLabel('training'), '实操带教');
  assert.equal(mod.formatDeliveryModeLabel('handout'), '外发传阅');

  assert.equal(mod.formatChromeModeLabel('standard'), '标准结论栏');
  assert.equal(mod.formatChromeModeLabel('no-conclusion'), '全高无结论栏');
  assert.equal(mod.formatChromeModeLabel('compact'), '紧凑大图');

  // Inline parser handles bold wrapping inline code, e.g. **严禁把 `title` 换词复述一遍**
  const inline = mod.parseInlineMarkdown('前置 **严禁把 `title` 换词复述一遍** 与 `chromeMode`');
  assert.equal(inline.length, 4);
  assert.deepEqual(inline[0], { kind: 'text', text: '前置 ' });
  assert.deepEqual(inline[1], {
    kind: 'bold',
    children: [
      { kind: 'text', text: '严禁把 ' },
      { kind: 'code', text: 'title' },
      { kind: 'text', text: ' 换词复述一遍' },
    ],
  });
  assert.deepEqual(inline[2], { kind: 'text', text: ' 与 ' });
  assert.deepEqual(inline[3], { kind: 'code', text: 'chromeMode' });

  // Block parser parses headings, ordered lists with nested bullets, unordered lists, quotes, and paragraphs
  const sampleMd = [
    '## 体裁规范',
    '',
    '1. **首章**：',
    '   - 子项一含 `code`',
    '   - 子项二',
    '2. **次章**：说明',
    '',
    '> 提示语',
    '',
    '- 无序条目',
    '',
    '普通段落正文',
  ].join('\n');
  const blocks = mod.parsePlaybookMarkdown(sampleMd);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'ol', 'quote', 'ul', 'paragraph'],
  );
  assert.equal(blocks[0].kind === 'heading' && blocks[0].level, 2);
  assert.equal(blocks[1].kind === 'ol' && blocks[1].items.length, 2);
  assert.equal(blocks[1].kind === 'ol' && blocks[1].items[0].subItems.length, 2);

  // Every built-in playbook.md parses cleanly into heading + list blocks without leaking raw heading hashes
  for (const id of BUILTIN_PLAYBOOK_IDS) {
    const md = await readSrc(`resources/ppt-studio/playbooks/${id}/playbook.md`);
    const parsed = mod.parsePlaybookMarkdown(md);
    assert.ok(parsed.length >= 2, `${id}/playbook.md should parse into at least 2 blocks`);
    assert.equal(parsed[0].kind, 'heading', `${id}/playbook.md should start with a heading`);
    for (const blk of parsed) {
      if (blk.kind === 'heading') {
        assert.doesNotMatch(blk.text, /^#+/, `${id} heading text must not retain raw # markers`);
      }
    }
  }
});

// ── 3. Settings integration, GlobalSearch, design guardrails, and TemplatesPage cleanup ──

test('Playbooks settings integration, design guardrails, GlobalSearch SCOPES immutability, and TemplatesPage cleanup', async () => {
  const [sectionSrc, settingsSrc, settingsCss, mainSrc, globalSearchSrc, templatesSrc] = await Promise.all([
    readSrc('src/prep/settings/PlaybooksSettingsSection.tsx'),
    readSrc('src/prep/SettingsPage.tsx'),
    readSrc('src/prep/settings-modal.css'),
    readSrc('src/prep/main.tsx'),
    readSrc('src/prep/GlobalSearch.tsx'),
    readSrc('src/prep/studio/TemplatesPage.tsx'),
  ]);

  // 3a. PlaybooksSettingsSection design & security guardrails
  assert.doesNotMatch(sectionSrc, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(sectionSrc, /<select\b/);
  assert.doesNotMatch(sectionSrc, /<Tag\b/);
  assert.doesNotMatch(sectionSrc, /rgba\s*\(/);
  assert.doesNotMatch(sectionSrc, /#000000/);
  assert.doesNotMatch(sectionSrc, /navigator\.clipboard/);
  assert.match(sectionSrc, /copyTextToClipboard\(/);
  assert.match(sectionSrc, /id="setting-playbooks-dual-extract"/);
  assert.match(sectionSrc, /id="setting-playbooks-library"/);
  assert.match(sectionSrc, /enqueueSettingsUpdate\(\{\s*extractPlaybookWithTemplate:\s*checked\s*\}\)/);
  assert.match(sectionSrc, /aria-expanded=\{expanded\}/);
  assert.match(sectionSrc, /rootClassName="settings-portal-scope"/);
  assert.match(sectionSrc, /className:\s*'settings-portal-scope'/);
  assert.match(sectionSrc, /playbookCommands\(/);
  assert.match(sectionSrc, /api\.studioChooseTemplateSources\(\{\s*autoRunAgent:\s*true,\s*extractPlaybook:\s*true,\s*\}\)/);

  // Extract new CSS block for Playbooks and ensure semantic token discipline + reduced-motion support
  const pbCssStart = settingsCss.indexOf('/* ── Playbooks (叙事体裁) Settings Section');
  assert.ok(pbCssStart >= 0, 'Playbooks CSS section must exist in settings-modal.css');
  const pbCss = settingsCss.slice(pbCssStart);
  assert.doesNotMatch(pbCss, /rgba\s*\(/);
  assert.doesNotMatch(pbCss, /#000000/);
  assert.doesNotMatch(pbCss, /font-weight:\s*[789]00/);
  assert.match(pbCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(pbCss, /\.settings-portal-scope\s+\.sm-pb-modal-/);

  // 3b. SettingsPage navigation, heads, search index, and props
  assert.match(settingsSrc, /'playbooks'/);
  assert.match(
    settingsSrc,
    /\{\s*id:\s*'image',\s*get label\(\) \{ return tr\('AI 配图'\); \}[\s\S]*?\},\s*\{\s*id:\s*'playbooks',\s*get label\(\) \{ return tr\('叙事体裁'\); \},\s*icon:\s*<RiBookOpenLine size=\{15\} \/>\s*\}/,
  );
  assert.match(
    settingsSrc,
    /get playbooks\(\): \[string, string\] \{ return \[tr\('叙事体裁'\),\s*tr\('管理 PPT 创作的叙事骨架与结构规范，在新建页或对话中键入 \/ 即可调用。'\)\s*\]/,
  );
  assert.match(settingsSrc, /id:\s*'playbooks-dual-extract'/);
  assert.match(settingsSrc, /id:\s*'playbooks-library'/);
  assert.match(settingsSrc, /playbooks\?:\s*DeckPlaybookCatalogItem\[\]/);
  assert.match(settingsSrc, /catalogs\?:\s*StyleCatalog\[\]/);
  assert.match(settingsSrc, /studioRunning\?:\s*boolean/);
  assert.match(settingsSrc, /onOpenTemplateWorkbench\?\(/);
  assert.match(settingsSrc, /onPlaybooksChanged\?\(/);

  // 3c. main.tsx wires persisted tab, real playbooks/catalogs, and TemplatesPage extractPlaybookWithTemplate
  assert.match(mainSrc, /SETTINGS_TABS\s*=\s*\[[^\]]*'playbooks'/);
  assert.match(mainSrc, /playbooks=\{studioPlaybooks\}/);
  assert.match(mainSrc, /onPlaybooksChanged=\{refreshStudioPlaybooks\}/);
  assert.match(mainSrc, /extractPlaybookWithTemplate=\{Boolean\(settings\?\.extractPlaybookWithTemplate\)\}/);

  // 3d. GlobalSearch includes playbooks in SETTINGS_ITEMS while keeping SCOPES order & length intact
  assert.match(globalSearchSrc, /tab:\s*'playbooks'[\s\S]*?get title\(\) \{ return tr\('叙事体裁'\)/);
  const scopesMatch = globalSearchSrc.match(/const SCOPES[\s\S]*?=\s*\[([\s\S]*?)\];/);
  assert.ok(scopesMatch, 'SCOPES array must exist in GlobalSearch.tsx');
  const scopeIds = Array.from(scopesMatch[1].matchAll(/id:\s*'([^']+)'/g), (m) => m[1]);
  assert.deepEqual(scopeIds, ['all', 'deck', 'project', 'asset', 'meeting', 'knowledge', 'action']);

  // 3e. TemplatesPage cleanup preserves drag-and-drop .playbook.zip while removing old modal & local state
  assert.doesNotMatch(templatesSrc, /playbookModalOpen/);
  assert.doesNotMatch(templatesSrc, /叙事体裁技能包（Playbook 库）/);
  assert.doesNotMatch(templatesSrc, /重命名自定义体裁包/);
  assert.doesNotMatch(templatesSrc, /setExtractPlaybookWithTemplate/);
  assert.doesNotMatch(templatesSrc, /<span>体裁库/);
  assert.match(templatesSrc, /extractPlaybookWithTemplate\?:\s*boolean/);
  assert.match(templatesSrc, /设置 → 叙事体裁/);
  assert.match(templatesSrc, /studioDetectZipArchiveKind/);
  assert.match(templatesSrc, /handleImportPlaybookZipPath/);
  assert.match(templatesSrc, /title=\{tr\('本机已存在相同体裁包'\)\}/);
});

// ── 4. P1 #1 Regression: ApiKeyChip / ApiKeyBanner suppress SyntheticEvent & settings tab whitelist ──

interface FakeElement {
  type: unknown;
  props: Record<string, unknown>;
}

function findElements(node: unknown, predicate: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  const el = node as FakeElement;
  if ('type' in el && 'props' in el && el.props && typeof el.props === 'object') {
    if (predicate(el)) out.push(el);
    findElements(el.props.children, predicate, out);
  }
  return out;
}

test('P1 #1: ApiKeyChip/ApiKeyBanner never forward click SyntheticEvent and main/SettingsModal strictly whitelist tabs', async () => {
  const [noticeSrc, mainSrc, settingsSrc] = await Promise.all([
    readSrc('src/prep/shared/ApiKeyNotice.tsx'),
    readSrc('src/prep/main.tsx'),
    readSrc('src/prep/SettingsPage.tsx'),
  ]);

  // 4a. Execute transpiled ApiKeyChip & ApiKeyBanner with fake React SyntheticEvent
  const compiledNotice = ts.transpileModule(
    noticeSrc.replace(/^\s*import\s+['"][^'"]+\.css['"];?\s*$/gm, ''),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;

  const jsxStub = {
    jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
    jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
    Fragment: 'fragment',
  };
  const noticeExports: Record<string, unknown> = {};
  const noticeMod = { exports: noticeExports };
  new Function('exports', 'require', 'module', compiledNotice)(
    noticeExports,
    rendererRequire((id: string) => {
      if (id === 'react/jsx-runtime') return jsxStub;
      if (id === '@remixicon/react') return new Proxy({}, { get: () => () => null });
      throw new Error(`Unexpected require: ${id}`);
    }),
    noticeMod,
  );
  const { ApiKeyChip, ApiKeyBanner } = noticeMod.exports as {
    ApiKeyChip(props: { onClick: (...args: unknown[]) => void }): FakeElement;
    ApiKeyBanner(props: { title: string; onAction: (...args: unknown[]) => void }): FakeElement;
  };

  const fakeSyntheticEvent = {
    type: 'click',
    nativeEvent: { isTrusted: true },
    target: { tagName: 'BUTTON' },
    preventDefault() {},
  };

  const chipCalls: unknown[][] = [];
  const chipTree = ApiKeyChip({
    onClick: (...args: unknown[]) => chipCalls.push(args),
  });
  const chipButtons = findElements(chipTree, (el) => el.type === 'button');
  assert.equal(chipButtons.length, 1);
  (chipButtons[0].props.onClick as (ev: unknown) => void)(fakeSyntheticEvent);
  assert.equal(chipCalls.length, 1);
  assert.deepEqual(chipCalls[0], [], 'ApiKeyChip must invoke onClick() with zero arguments (never SyntheticEvent)');

  const bannerCalls: unknown[][] = [];
  const bannerTree = ApiKeyBanner({
    title: '未配置',
    onAction: (...args: unknown[]) => bannerCalls.push(args),
  });
  const bannerButtons = findElements(bannerTree, (el) => el.type === 'button');
  assert.equal(bannerButtons.length, 1);
  (bannerButtons[0].props.onClick as (ev: unknown) => void)(fakeSyntheticEvent);
  assert.equal(bannerCalls.length, 1);
  assert.deepEqual(bannerCalls[0], [], 'ApiKeyBanner must invoke onAction() with zero arguments (never SyntheticEvent)');

  // 4b. Static & behavioral verification of main.tsx tab whitelists and SettingsModal safeTab guard
  assert.match(mainSrc, /const ENGINE_SETTINGS_TABS = \['agent', 'ai'\] as const;/);
  assert.match(mainSrc, /const isEngineSettingsTab = oneOf\(ENGINE_SETTINGS_TABS\);/);
  assert.match(mainSrc, /if \(isSettingsTab\(nextTab\)\) setSettingsTab\(nextTab\);/);
  assert.match(mainSrc, /openSettings\(isEngineSettingsTab\(preferredTab\) \? preferredTab : engineTab\)/);
  assert.match(mainSrc, /onOpenSettings=\{\(tab\) => openSettings\(isSettingsTab\(tab\) \? tab : 'voice'\)\}/);
  assert.match(mainSrc, /onTab=\{handleSettingsTab\}/);
  assert.match(settingsSrc, /const safeTab: SettingsTab =\s*typeof tab === 'string' && Object\.prototype\.hasOwnProperty\.call\(SETTINGS_HEADS, tab\) \? tab : 'appearance';/);
  assert.match(settingsSrc, /SETTINGS_HEADS\[safeTab\]\[0\]/);

  // Verify the exact runtime whitelist predicate behavior against SyntheticEvent & prototype keys
  const validTabs = new Set([
    'appearance', 'hud', 'pace', 'keys', 'ai', 'agent', 'image', 'playbooks', 'asr', 'tts', 'voice', 'data',
  ]);
  const isSettingsTab = (v: unknown): v is string => typeof v === 'string' && validTabs.has(v);
  const isEngineSettingsTab = (v: unknown): v is 'agent' | 'ai' => v === 'agent' || v === 'ai';
  const resolveOpenEngineTab = (preferredTab: unknown, engineTab: 'agent' | 'ai') =>
    isEngineSettingsTab(preferredTab) ? preferredTab : engineTab;
  const resolveOpenSettingsTab = (nextTab: unknown, currentTab: string, hasKey: boolean) =>
    isSettingsTab(nextTab) ? nextTab : !hasKey ? 'ai' : currentTab;

  assert.equal(resolveOpenEngineTab(fakeSyntheticEvent, 'ai'), 'ai');
  assert.equal(resolveOpenEngineTab(fakeSyntheticEvent, 'agent'), 'agent');
  assert.equal(resolveOpenEngineTab('__proto__', 'agent'), 'agent');
  assert.equal(resolveOpenEngineTab('playbooks', 'ai'), 'ai');
  assert.equal(resolveOpenEngineTab('agent', 'ai'), 'agent');
  assert.equal(resolveOpenSettingsTab(fakeSyntheticEvent, 'appearance', true), 'appearance');
  assert.equal(resolveOpenSettingsTab(fakeSyntheticEvent, 'appearance', false), 'ai');
  assert.equal(resolveOpenSettingsTab('constructor', 'hud', true), 'hud');
  assert.equal(resolveOpenSettingsTab('playbooks', 'hud', true), 'playbooks');
});

// ── 5. P1 #2 Regression: Settings Playbooks "从样稿提取" runs confirmLeave BEFORE file picker ──

test('P1 #2: PlaybooksSettingsSection gates sample extraction with onConfirmLeave before choosing files and main.tsx guards openTemplateWorkbench', async () => {
  const [sectionSrc, settingsSrc, mainSrc] = await Promise.all([
    readSrc('src/prep/settings/PlaybooksSettingsSection.tsx'),
    readSrc('src/prep/SettingsPage.tsx'),
    readSrc('src/prep/main.tsx'),
  ]);

  const compiled = ts.transpileModule(sectionSrc, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

  const events: string[] = [];
  let chooseResult: { projectId: string } | null = { projectId: 'tpl-extracted-1' };
  const chooseMock = async (opts: unknown) => {
    events.push(`choose:${JSON.stringify(opts)}`);
    return chooseResult;
  };

  const jsxStub = {
    jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
    jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
    Fragment: 'fragment',
  };
  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  new Function('exports', 'require', 'module', compiled)(
    exportsObj,
    rendererRequire((id: string) => {
      if (id === 'react') {
        return {
          Fragment: 'fragment',
          useCallback: <T extends Function>(fn: T) => fn,
          useEffect: () => {},
          useMemo: <T>(fn: () => T) => fn(),
          useRef: <T>(initial: T) => ({ current: initial }),
          useState: <T>(initial: T | (() => T)) => [
            typeof initial === 'function' ? (initial as () => T)() : initial,
            () => {},
          ],
        };
      }
      if (id === 'react/jsx-runtime') return jsxStub;
      if (id === '@remixicon/react') return new Proxy({}, { get: () => () => null });
      if (id === 'antd') {
        return {
          App: { useApp: () => ({ message: { warning() {}, error() {} }, modal: {} }) },
          Button: () => null,
          Input: () => null,
          Modal: () => null,
          Switch: () => null,
          Tooltip: () => null,
        };
      }
      if (id === '../../api') {
        return {
          api: {
            studioListPlaybooks: async () => [],
            studioChooseTemplateSources: chooseMock,
          },
        };
      }
      if (id === '../../shared/clipboard') return { copyTextToClipboard: async () => {} };
      if (id === '../shared/ApiKeyNotice') return { describeMissingEngine: () => ({ isCli: false, toastText: '' }) };
      if (id === '../shared/cleanRpcError') return { cleanRpcError: (e: unknown) => String(e) };
      if (id === '../studio/playbookCommands') return { playbookCommands: () => [] };
      return require(id);
    }),
    modObj,
  );

  const { PlaybooksSettingsSection } = modObj.exports as {
    PlaybooksSettingsSection(props: Record<string, unknown>): FakeElement;
  };

  const findExtractButton = (tree: FakeElement) => {
    const buttons = findElements(tree, (el) => {
      if (el.type !== 'button') return false;
      const spans = findElements(el.props.children, (c) => c.type === 'span' && c.props.children === '从样稿提取');
      return spans.length > 0;
    });
    assert.ok(buttons.length >= 1, 'should render 从样稿提取 button');
    return buttons[0];
  };

  const baseProps = {
    settings: { studioAgent: { engine: 'builtin' }, extractPlaybookWithTemplate: false },
    hasKey: true,
    playbooks: [],
    catalogs: [],
    studioRunning: false,
    flashId: null,
    enqueueSettingsUpdate: async () => {},
    onTab: () => {},
  };

  const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

  // Case A: User cancels confirmLeave -> MUST NOT call studioChooseTemplateSources, MUST NOT close settings or navigate
  events.length = 0;
  chooseResult = { projectId: 'tpl-should-not-create' };
  const treeCancel = PlaybooksSettingsSection({
    ...baseProps,
    onConfirmLeave: async () => {
      events.push('confirmLeave:cancel');
      return false;
    },
    onClose: () => events.push('close'),
    onOpenTemplateWorkbench: (pid: string, auto: boolean, opts?: { leaveConfirmed?: boolean }) =>
      events.push(`open:${pid}:${auto}:${Boolean(opts?.leaveConfirmed)}`),
  });
  (findExtractButton(treeCancel).props.onClick as () => void)();
  await flushAsync();
  assert.deepEqual(events, ['confirmLeave:cancel'], 'cancelling leave confirmation must abort before file chooser');

  // Case B: User confirms leave, then cancels OS file picker -> MUST NOT close settings or navigate
  events.length = 0;
  chooseResult = null;
  const treeAbortPicker = PlaybooksSettingsSection({
    ...baseProps,
    onConfirmLeave: async () => {
      events.push('confirmLeave:ok');
      return true;
    },
    onClose: () => events.push('close'),
    onOpenTemplateWorkbench: (pid: string) => events.push(`open:${pid}`),
  });
  (findExtractButton(treeAbortPicker).props.onClick as () => void)();
  await flushAsync();
  assert.deepEqual(events, [
    'confirmLeave:ok',
    'choose:{"autoRunAgent":true,"extractPlaybook":true}',
  ]);

  // Case C: User confirms leave & selects sample -> strict order confirmLeave -> choose -> close -> open(leaveConfirmed:true)
  events.length = 0;
  chooseResult = { projectId: 'tpl-extracted-99' };
  const treeSuccess = PlaybooksSettingsSection({
    ...baseProps,
    onConfirmLeave: async () => {
      events.push('confirmLeave:ok');
      return true;
    },
    onClose: () => events.push('close'),
    onOpenTemplateWorkbench: (pid: string, auto: boolean, opts?: { leaveConfirmed?: boolean }) =>
      events.push(`open:${pid}:${auto}:${Boolean(opts?.leaveConfirmed)}`),
  });
  (findExtractButton(treeSuccess).props.onClick as () => void)();
  await flushAsync();
  assert.deepEqual(events, [
    'confirmLeave:ok',
    'choose:{"autoRunAgent":true,"extractPlaybook":true}',
    'close',
    'open:tpl-extracted-99:true:true',
  ]);

  // Verify SettingsModal & main.tsx wiring for both wikiEditDirty and deckEditing + openTemplateWorkbench guard
  assert.match(settingsSrc, /onConfirmLeave\?\(\): Promise<boolean>;/);
  assert.match(settingsSrc, /onConfirmLeave=\{onConfirmLeave\}/);
  assert.match(mainSrc, /onConfirmLeave=\{confirmLeaveAsync\}/);
  assert.match(mainSrc, /if \(page === 'deck' && deckEditing\)/);
  assert.match(mainSrc, /if \(page === 'wiki' && wikiEditDirtyRef\.current\)/);
  assert.match(mainSrc, /confirmLeave\(\(\) => commitOpenTemplateWorkbench\(projectId, autoStarted\)\);/);
});
