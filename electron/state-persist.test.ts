import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface StatePersistModule {
  STORAGE_PREFIX: string;
  DEFAULT_LRU_MAX: number;
  SESSION_DEFAULT_MAX_ENTRIES: number;
  SESSION_MAX_IMAGE_BYTES: number;
  STUDIO_HUB_NO_PROJECT_SCOPE: string;
  PERSIST_KEYS: Record<string, string>;
  SESSION_KEYS: Record<string, string>;
  studioHubDraftKey(wikiId: string | null | undefined): string;
  setStorageForTests(storage: StorageLike | null): void;
  resetSessionCacheForTests(): void;
  getSessionImageBytesForTests(): number;
  readLocal<T>(key: string, fallback: T, validate?: (raw: unknown) => raw is T): T;
  writeLocal<T>(key: string, value: T): void;
  removeLocal(key: string): void;
  subscribeLocal(key: string, listener: (next: unknown) => void): () => void;
  readLru<T>(mapKey: string, entityId: string, validate?: (raw: unknown) => raw is T): T | undefined;
  writeLru<T>(mapKey: string, entityId: string, value: T, maxEntries?: number): void;
  deleteLru(mapKey: string, entityId: string): void;
  pruneLru(mapKey: string, validIds: ReadonlySet<string>): void;
  hasSession(key: string): boolean;
  getSession<T>(key: string, fallback: T): T;
  setSession<T>(
    key: string,
    value: T,
    opts?: { group?: string; maxEntries?: number; maxImageBytes?: number },
  ): void;
  deleteSession(key: string): void;
  subscribeSession(key: string, listener: (next: unknown) => void): () => void;
  clearEntitySession(prefix: string, entityId: string): void;
  isNonEmptyString(v: unknown): v is string;
  isNullableString(v: unknown): v is string | null;
  isBoolean(v: unknown): v is boolean;
  oneOf<const T extends readonly string[]>(allowed: T): (v: unknown) => v is T[number];
  clearStudioProjectPersistence(projectId: string): void;
  clearWikiPersistence(wikiId: string): void;
  clearAllWikisPersistence(): void;
  clearDeckPersistence(deckId: string): void;
  clearMeetingPersistence(meetingId: string): void;
  clearCustomStylePersistence(styleId: string): void;
  clearPersistenceForStorageCategory(category: string): void;
}

async function loadStatePersist(): Promise<StatePersistModule> {
  const srcPath = path.resolve(__dirname, '../src/prep/statePersist.ts');
  const source = await readFile(srcPath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  const stubRequire = (id: string): unknown => {
    if (id === 'react') {
      return {
        useCallback: <T extends Function>(fn: T) => fn,
        useEffect: () => {},
        useRef: <T>(initial: T) => ({ current: initial }),
        useState: <T>(initial: T | (() => T)) => [
          typeof initial === 'function' ? (initial as () => T)() : initial,
          () => {},
        ],
      };
    }
    return require(id);
  };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, stubRequire, { exports: exportsObj });
  return exportsObj as unknown as StatePersistModule;
}

class MemoryStorage implements StorageLike {
  readonly map = new Map<string, string>();
  setCalls = 0;

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1;
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

test('Tier 1 readLocal/writeLocal: namespace prefix, corrupt JSON fallback, validator rejection & quota safety', async () => {
  const mod = await loadStatePersist();
  const store = new MemoryStorage();
  mod.setStorageForTests(store);
  mod.resetSessionCacheForTests();

  try {
    // 1. Writes are namespaced under `auro.ui.v1.` and never touch legacy keys
    mod.writeLocal('studio.preferredStyle', 'ocean-vermilion');
    assert.equal(store.getItem('auro.ui.v1.studio.preferredStyle'), '"ocean-vermilion"');
    assert.equal(store.getItem('studio.preferredStyle'), null);
    assert.equal(mod.readLocal('studio.preferredStyle', 'azure-white', mod.isNonEmptyString), 'ocean-vermilion');

    // 2. Corrupt JSON falls back cleanly without throwing
    store.map.set('auro.ui.v1.broken', '{not valid json');
    assert.equal(mod.readLocal('broken', 'fallback-val'), 'fallback-val');

    // 3. Validator rejection returns fallback
    const isTab = mod.oneOf(['hud', 'ai', 'voice'] as const);
    mod.writeLocal('settings.lastTab', 'nonexistent-tab');
    assert.equal(mod.readLocal('settings.lastTab', 'hud', isTab), 'hud');
    mod.writeLocal('settings.lastTab', 'ai');
    assert.equal(mod.readLocal('settings.lastTab', 'hud', isTab), 'ai');

    // 4. Explicit null vs undefined
    mod.writeLocal<string | null>('studioHub.wikiId', null);
    assert.equal(mod.readLocal<string | null>('studioHub.wikiId', 'default-id', mod.isNullableString), null);
    mod.writeLocal('studioHub.wikiId', undefined as unknown as string);
    assert.equal(store.getItem('auro.ui.v1.studioHub.wikiId'), null);

    // 5. Storage quota / security error safety: never throws, subscribers still notified
    const throwingStorage: StorageLike = {
      getItem() {
        throw new Error('SecurityError: storage denied');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
      removeItem() {
        throw new Error('SecurityError');
      },
    };
    mod.setStorageForTests(throwingStorage);

    const received: unknown[] = [];
    const unsub = mod.subscribeLocal('studio.preferredStyle', (next) => received.push(next));
    assert.doesNotThrow(() => mod.writeLocal('studio.preferredStyle', 'ink-grid'));
    assert.deepEqual(received, ['ink-grid']);
    assert.equal(mod.readLocal('studio.preferredStyle', 'azure-white'), 'azure-white');
    assert.doesNotThrow(() => mod.removeLocal('studio.preferredStyle'));
    unsub();
  } finally {
    mod.setStorageForTests(null);
    mod.resetSessionCacheForTests();
  }
});

test('Tier 1 pub/sub sync across multiple subscribers and error isolation', async () => {
  const mod = await loadStatePersist();
  const store = new MemoryStorage();
  mod.setStorageForTests(store);
  mod.resetSessionCacheForTests();

  try {
    const a: unknown[] = [];
    const b: unknown[] = [];
    const unsubBad = mod.subscribeLocal('shared.key', () => {
      throw new Error('subscriber crash');
    });
    const unsubA = mod.subscribeLocal('shared.key', (v) => a.push(v));
    const unsubB = mod.subscribeLocal('shared.key', (v) => b.push(v));

    mod.writeLocal('shared.key', 'v1');
    mod.writeLocal('shared.key', 'v2');
    assert.deepEqual(a, ['v1', 'v2']);
    assert.deepEqual(b, ['v1', 'v2']);

    unsubA();
    mod.writeLocal('shared.key', 'v3');
    assert.deepEqual(a, ['v1', 'v2']);
    assert.deepEqual(b, ['v1', 'v2', 'v3']);

    unsubBad();
    unsubB();
  } finally {
    mod.setStorageForTests(null);
    mod.resetSessionCacheForTests();
  }
});

test('Tier 1 bounded LRU map: deterministic eviction, recency refresh, deleteLru & pruneLru', async () => {
  const mod = await loadStatePersist();
  const store = new MemoryStorage();
  mod.setStorageForTests(store);
  mod.resetSessionCacheForTests();

  try {
    const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

    // Insert 3 entries with maxEntries=3
    mod.writeLru('desk.lastSlideByDeck', 'd1', 1, 3);
    mod.writeLru('desk.lastSlideByDeck', 'd2', 2, 3);
    mod.writeLru('desk.lastSlideByDeck', 'd3', 3, 3);
    // Refresh d1 so d2 becomes the oldest
    mod.writeLru('desk.lastSlideByDeck', 'd1', 10, 3);
    // Insert d4 -> must evict d2 (oldest)
    mod.writeLru('desk.lastSlideByDeck', 'd4', 4, 3);

    assert.equal(mod.readLru('desk.lastSlideByDeck', 'd2', isNum), undefined);
    assert.equal(mod.readLru('desk.lastSlideByDeck', 'd1', isNum), 10);
    assert.equal(mod.readLru('desk.lastSlideByDeck', 'd3', isNum), 3);
    assert.equal(mod.readLru('desk.lastSlideByDeck', 'd4', isNum), 4);

    // Corrupt storage value returns undefined cleanly
    store.map.set('auro.ui.v1.corrupt.lru', 'not-json');
    assert.equal(mod.readLru('corrupt.lru', 'x', isNum), undefined);

    // pruneLru removes missing IDs and skips write when nothing changed
    const callsBeforeNoop = store.setCalls;
    mod.pruneLru('desk.lastSlideByDeck', new Set(['d1', 'd3', 'd4']));
    assert.equal(store.setCalls, callsBeforeNoop);

    mod.pruneLru('desk.lastSlideByDeck', new Set(['d1', 'd4']));
    assert.equal(mod.readLru('desk.lastSlideByDeck', 'd3', isNum), undefined);
    assert.equal(mod.readLru('desk.lastSlideByDeck', 'd1', isNum), 10);
    assert.equal(mod.readLru('desk.lastSlideByDeck', 'd4', isNum), 4);

    // deleteLru removes individual entry and removes key when last entry deleted
    mod.deleteLru('desk.lastSlideByDeck', 'd1');
    assert.equal(mod.readLru('desk.lastSlideByDeck', 'd1', isNum), undefined);
    mod.deleteLru('desk.lastSlideByDeck', 'd4');
    assert.equal(store.getItem('auro.ui.v1.desk.lastSlideByDeck'), null);
  } finally {
    mod.setStorageForTests(null);
    mod.resetSessionCacheForTests();
  }
});

test('Tier 2 in-memory session cache: per-group LRU, clearEntitySession & 25 MB pasted-image dataUrl cap', async () => {
  const mod = await loadStatePersist();
  mod.resetSessionCacheForTests();

  try {
    // 1. Auto-grouped LRU eviction on `<prefix>:<id>` keys
    mod.setSession('studio.composerDraft:p1', { text: 'one', attachments: [] }, { maxEntries: 2 });
    mod.setSession('studio.composerDraft:p2', { text: 'two', attachments: [] }, { maxEntries: 2 });
    mod.setSession('studio.composerDraft:p3', { text: 'three', attachments: [] }, { maxEntries: 2 });
    assert.equal(mod.hasSession('studio.composerDraft:p1'), false);
    assert.equal(mod.hasSession('studio.composerDraft:p2'), true);
    assert.equal(mod.hasSession('studio.composerDraft:p3'), true);

    // 2. clearEntitySession removes exact and nested keys without affecting sibling IDs
    mod.setSession('studio.projectUi:proj1', { rightTab: 'chat' });
    mod.setSession('studio.projectUi:proj1:storyboardFilter', 'stale');
    mod.setSession('studio.projectUi:proj10', { rightTab: 'inspector' });
    mod.clearEntitySession('studio.projectUi', 'proj1');
    assert.equal(mod.hasSession('studio.projectUi:proj1'), false);
    assert.equal(mod.hasSession('studio.projectUi:proj1:storyboardFilter'), false);
    assert.equal(mod.hasSession('studio.projectUi:proj10'), true);

    // 3. 25 MB aggregate pasted-image dataUrl cap: evicts oldest draft's pasted images
    //    while keeping its text prompt and disk-backed filePath attachments intact!
    mod.resetSessionCacheForTests();
    assert.equal(mod.SESSION_MAX_IMAGE_BYTES, 25 * 1024 * 1024);

    const tenMbDataUrl = `data:image/png;base64,${'A'.repeat(10 * 1024 * 1024)}`;
    mod.setSession('studio.composerDraft:old', {
      text: 'keep my old prompt',
      attachments: [
        { id: 'doc-1', kind: 'doc', name: 'brief.pdf', filePath: '/tmp/brief.pdf' },
        { id: 'paste-1', kind: 'image', name: 'shot1.png', dataUrl: tenMbDataUrl },
      ],
    });
    mod.setSession('studio.composerDraft:mid', {
      text: 'keep my mid prompt',
      attachments: [{ id: 'paste-2', kind: 'image', name: 'shot2.png', dataUrl: tenMbDataUrl }],
    });
    // Still 20 MB <= 25 MB -> both drafts retain pasted images
    assert.equal(
      mod.getSession<{ attachments: unknown[] }>('studio.composerDraft:old', { attachments: [] }).attachments.length,
      2,
    );

    // Adding a 3rd 10 MB pasted image crosses 25 MB (30 MB > 25 MB) -> evicts `old`'s dataUrl only!
    mod.setSession('studio.composerDraft:new', {
      text: 'new prompt',
      attachments: [{ id: 'paste-3', kind: 'image', name: 'shot3.png', dataUrl: tenMbDataUrl }],
    });

    const oldDraft = mod.getSession<{ text: string; attachments: Array<{ id: string; filePath?: string; dataUrl?: string }> }>(
      'studio.composerDraft:old',
      { text: '', attachments: [] },
    );
    assert.equal(oldDraft.text, 'keep my old prompt');
    assert.equal(oldDraft.attachments.length, 1);
    assert.equal(oldDraft.attachments[0].id, 'doc-1');
    assert.equal(oldDraft.attachments[0].filePath, '/tmp/brief.pdf');

    const midDraft = mod.getSession<{ attachments: unknown[] }>('studio.composerDraft:mid', { attachments: [] });
    const newDraft = mod.getSession<{ attachments: unknown[] }>('studio.composerDraft:new', { attachments: [] });
    assert.equal(midDraft.attachments.length, 1);
    assert.equal(newDraft.attachments.length, 1);
    assert.ok(mod.getSessionImageBytesForTests() <= mod.SESSION_MAX_IMAGE_BYTES);

    // 4. Single entry alone exceeding cap trims its oldest dataUrl image(s) while keeping newest + text
    mod.resetSessionCacheForTests();
    const img1 = `data:image/png;base64,${'B'.repeat(2000)}`;
    const img2 = `data:image/png;base64,${'C'.repeat(2000)}`;
    mod.setSession(
      'studioHub.draft',
      {
        prompt: 'single huge draft',
        attachments: [
          { id: 'img-oldest', kind: 'image', dataUrl: img1 },
          { id: 'img-newest', kind: 'image', dataUrl: img2 },
        ],
      },
      { maxImageBytes: 2500 },
    );
    const trimmed = mod.getSession<{ prompt: string; attachments: Array<{ id: string }> }>('studioHub.draft', {
      prompt: '',
      attachments: [],
    });
    assert.equal(trimmed.prompt, 'single huge draft');
    assert.deepEqual(
      trimmed.attachments.map((a) => a.id),
      ['img-newest'],
    );
    assert.ok(mod.getSessionImageBytesForTests() <= 2500);
  } finally {
    mod.resetSessionCacheForTests();
  }
});

test('Domain deletion cleanup helpers wipe per-entity Tier 1 + Tier 2 keys and heal dangling references', async () => {
  const mod = await loadStatePersist();
  const store = new MemoryStorage();
  mod.setStorageForTests(store);
  mod.resetSessionCacheForTests();

  try {
    // Studio project cleanup (including channel-isolated :deck and :script composer drafts)
    mod.writeLru(mod.PERSIST_KEYS.studioProjectState, 's1', { activeSlideIndex: 4, step: 'script' });
    mod.setSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s1`, { text: 'legacy-draft', attachments: [] });
    mod.setSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s1:deck`, { text: 'deck-draft', attachments: [] });
    mod.setSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s1:script`, { text: 'script-draft', attachments: [] });
    mod.setSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s2:script`, { text: 'other-project-script', attachments: [] });
    mod.setSession(`${mod.SESSION_KEYS.studioProjectUiPrefix}:s1`, { rightTab: 'inspector', editScope: 'active-slide', scriptEditScope: 'all-slides' });
    mod.setSession(`${mod.SESSION_KEYS.studioProjectUiPrefix}:s1:storyboardFilter`, 'stale');
    assert.deepEqual(mod.getSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s1:deck`, null), { text: 'deck-draft', attachments: [] });
    assert.deepEqual(mod.getSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s1:script`, null), { text: 'script-draft', attachments: [] });
    mod.clearStudioProjectPersistence('s1');
    assert.equal(mod.readLru(mod.PERSIST_KEYS.studioProjectState, 's1'), undefined);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s1`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s1:deck`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s1:script`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:s2:script`), true);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioProjectUiPrefix}:s1`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioProjectUiPrefix}:s1:storyboardFilter`), false);

    // Wiki deletion cleanup heals StudioHub & LivePage selectors only if pointing to deleted wiki
    mod.writeLocal(mod.PERSIST_KEYS.studioHubWikiId, 'w1');
    mod.writeLocal(mod.PERSIST_KEYS.liveLaunchProjectId, 'w2');
    mod.writeLru(mod.PERSIST_KEYS.wikiChatGrounding, 'w1', { scope: { wiki: true, raw: false, qa: true }, strictGrounding: true });
    mod.writeLru(mod.PERSIST_KEYS.wikiKnowledgeTab, 'w1', 'qa');
    mod.setSession(`${mod.SESSION_KEYS.wikiChatDraftPrefix}:w1`, { input: 'hello', attachments: [] });
    mod.setSession(`${mod.SESSION_KEYS.wikiDrawerFiltersPrefix}:w1`, { pageFilter: 'all', qaBadgeFilter: 'all', qaQuery: 'q' });
    mod.setSession(`${mod.SESSION_KEYS.wikiPptComposerDraftPrefix}:w1`, { prompt: 'deck', attachments: [] });

    mod.clearWikiPersistence('w1');
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioHubWikiId, 'fallback', mod.isNullableString), null);
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.liveLaunchProjectId, null, mod.isNullableString), 'w2');
    assert.equal(mod.readLru(mod.PERSIST_KEYS.wikiChatGrounding, 'w1'), undefined);
    assert.equal(mod.readLru(mod.PERSIST_KEYS.wikiKnowledgeTab, 'w1'), undefined);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.wikiChatDraftPrefix}:w1`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.wikiDrawerFiltersPrefix}:w1`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.wikiPptComposerDraftPrefix}:w1`), false);

    // Deck, Meeting, and Custom Style cleanup
    mod.writeLru(mod.PERSIST_KEYS.deskLastSlideByDeck, 'deck-1', 5);
    mod.writeLru(mod.PERSIST_KEYS.deckWorkbenchState, 'deck-1', { viewTab: 'browse', rightTab: 'script-history' });
    mod.setSession(`${mod.SESSION_KEYS.deckComposerDraftPrefix}:deck-1:script`, { text: 'deck-script-draft', attachments: [] });
    mod.setSession(`${mod.SESSION_KEYS.deckComposerDraftPrefix}:deck-2:script`, { text: 'other-deck-draft', attachments: [] });
    mod.setSession(`${mod.SESSION_KEYS.deckWorkbenchUiPrefix}:deck-1`, { rightTab: 'chat', editScope: 'all-slides' });
    mod.setSession(`${mod.SESSION_KEYS.deckWorkbenchUiPrefix}:deck-1:storyboardFilter`, 'missing');
    mod.clearDeckPersistence('deck-1');
    assert.equal(mod.readLru(mod.PERSIST_KEYS.deskLastSlideByDeck, 'deck-1'), undefined);
    assert.equal(mod.readLru(mod.PERSIST_KEYS.deckWorkbenchState, 'deck-1'), undefined);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.deckComposerDraftPrefix}:deck-1:script`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.deckComposerDraftPrefix}:deck-2:script`), true);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.deckWorkbenchUiPrefix}:deck-1`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.deckWorkbenchUiPrefix}:deck-1:storyboardFilter`), false);

    mod.setSession(mod.SESSION_KEYS.liveNav, { inDetail: true, meetingId: 'm1' });
    mod.setSession(`${mod.SESSION_KEYS.liveDetailPrefix}:m1`, { detailTab: 'transcript' });
    mod.clearMeetingPersistence('m1');
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.liveDetailPrefix}:m1`), false);
    assert.deepEqual(mod.getSession(mod.SESSION_KEYS.liveNav, null), { inDetail: false, meetingId: null });

    mod.writeLocal(mod.PERSIST_KEYS.studioPreferredStyle, 'custom-brand');
    mod.setSession(mod.SESSION_KEYS.templatesUi, {
      searchQuery: '',
      sheetPreviewIds: { 'custom-brand': true, 'cobalt-white': true },
      scrollTop: 120,
      detailTab: 'spec',
    });
    mod.clearCustomStylePersistence('custom-brand');
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioPreferredStyle, 'cobalt-white'), 'cobalt-white');
    const tplUi = mod.getSession<{ sheetPreviewIds: Record<string, boolean> }>(mod.SESSION_KEYS.templatesUi, {
      sheetPreviewIds: {},
    });
    assert.deepEqual(tplUi.sheetPreviewIds, { 'cobalt-white': true });
  } finally {
    mod.setStorageForTests(null);
    mod.resetSessionCacheForTests();
  }
});

test('P2 #6: StudioHub drafts are isolated per project in statePersist and cleaned up across storage clears', async () => {
  const mod = await loadStatePersist();
  const mem = new MemoryStorage();
  mod.setStorageForTests(mem);
  mod.resetSessionCacheForTests();

  try {
    const empty = { prompt: '', attachments: [] as Array<{ id: string; name: string }> };
    const keyA = mod.studioHubDraftKey('proj-A');
    const keyB = mod.studioHubDraftKey('proj-B');
    const keyNone = mod.studioHubDraftKey(null);

    assert.equal(keyA, 'studioHub.draft:proj-A');
    assert.equal(keyB, 'studioHub.draft:proj-B');
    assert.equal(keyNone, `studioHub.draft:${mod.STUDIO_HUB_NO_PROJECT_SCOPE}`);
    assert.notEqual(keyA, keyB);
    assert.notEqual(keyA, keyNone);

    // Project A writes prompt + attachment
    mod.setSession(keyA, {
      prompt: '项目 A 机密售前方案',
      attachments: [{ id: 'att-a', name: 'A-secret.pdf' }],
    });

    // Project B and unscoped StudioHub must NOT inherit Project A's draft or attachments
    assert.deepEqual(mod.getSession(keyB, empty), empty);
    assert.deepEqual(mod.getSession(keyNone, empty), empty);

    // Jumping from Project B with an initial prompt only writes to Project B
    mod.setSession(keyB, { prompt: '项目 B 汇报大纲', attachments: [] });
    assert.equal(mod.getSession(keyA, empty).prompt, '项目 A 机密售前方案');
    assert.equal(mod.getSession(keyA, empty).attachments.length, 1);
    assert.equal(mod.getSession(keyB, empty).prompt, '项目 B 汇报大纲');
    assert.equal(mod.getSession(keyB, empty).attachments.length, 0);

    // Unscoped draft remains independent
    mod.setSession(keyNone, { prompt: '通用演讲草稿', attachments: [] });

    // Deleting Project A clears only Project A's StudioHub draft
    mod.clearWikiPersistence('proj-A');
    assert.equal(mod.hasSession(keyA), false);
    assert.equal(mod.hasSession(keyB), true);
    assert.equal(mod.hasSession(keyNone), true);

    // Clearing all wikis clears remaining project-scoped drafts while keeping unscoped draft
    mod.clearAllWikisPersistence();
    assert.equal(mod.hasSession(keyB), false);
    assert.equal(mod.hasSession(keyNone), true);

    // Clearing 'studio' storage category wipes all scoped + unscoped StudioHub drafts
    mod.setSession(keyA, { prompt: 'again', attachments: [] });
    mod.setSession(mod.SESSION_KEYS.studioHubDraft, { prompt: 'legacy', attachments: [] });
    mod.clearPersistenceForStorageCategory('studio');
    assert.equal(mod.hasSession(keyA), false);
    assert.equal(mod.hasSession(keyNone), false);
    assert.equal(mod.hasSession(mod.SESSION_KEYS.studioHubDraft), false);
  } finally {
    mod.resetSessionCacheForTests();
    mod.setStorageForTests(null);
  }
});

test('P1-30: clearPersistenceForStorageCategory wipes category Tier 1 + Tier 2 state without touching sibling domains', async () => {
  const mod = await loadStatePersist();
  const store = new MemoryStorage();
  mod.setStorageForTests(store);
  mod.resetSessionCacheForTests();

  try {
    const pastedImg = `data:image/png;base64,${'A'.repeat(4096)}`;

    // Seed all domains
    mod.writeLru(mod.PERSIST_KEYS.deskLastSlideByDeck, 'deck-a', 3);
    mod.writeLru(mod.PERSIST_KEYS.deckWorkbenchState, 'deck-a', { viewTab: 'browse', rightTab: 'chat' });
    mod.setSession(`${mod.SESSION_KEYS.deckComposerDraftPrefix}:deck-a:script`, {
      text: 'draft',
      attachments: [{ id: 'p1', kind: 'image', dataUrl: pastedImg }],
    });
    mod.setSession(`${mod.SESSION_KEYS.deckWorkbenchUiPrefix}:deck-a`, { rightTab: 'chat' });
    mod.setSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:deck:deck-a`, { text: 'legacy-deck-draft' });

    mod.writeLru(mod.PERSIST_KEYS.studioProjectState, 'proj-1', { activeSlideIndex: 2, step: 'deck' });
    mod.setSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:proj-1:deck`, { text: 'studio draft' });
    mod.setSession(`${mod.SESSION_KEYS.studioProjectUiPrefix}:proj-1`, { rightTab: 'inspector' });
    mod.setSession(mod.SESSION_KEYS.studioHubDraft, { prompt: 'new deck' });
    mod.setSession(mod.SESSION_KEYS.studioHubMode, 'template');

    mod.writeLru(mod.PERSIST_KEYS.wikiChatGrounding, 'wiki-1', { strictGrounding: true });
    mod.writeLru(mod.PERSIST_KEYS.wikiKnowledgeTab, 'wiki-1', 'qa');
    mod.writeLocal(mod.PERSIST_KEYS.studioHubWikiId, 'wiki-1');
    mod.writeLocal(mod.PERSIST_KEYS.liveLaunchProjectId, 'wiki-1');
    mod.setSession(`${mod.SESSION_KEYS.wikiChatDraftPrefix}:wiki-1`, { input: 'question' });
    mod.setSession(`${mod.SESSION_KEYS.wikiDrawerFiltersPrefix}:wiki-1`, { pageFilter: 'all' });
    mod.setSession(`${mod.SESSION_KEYS.wikiPptComposerDraftPrefix}:wiki-1`, { prompt: 'slides' });
    mod.setSession(mod.SESSION_KEYS.wikiOverviewFilters, { query: 'foo' });

    mod.setSession(`${mod.SESSION_KEYS.liveDetailPrefix}:m-1`, { detailTab: 'transcript' });
    mod.setSession(mod.SESSION_KEYS.liveNav, { inDetail: true, meetingId: 'm-1' });
    mod.setSession(mod.SESSION_KEYS.liveOverview, { projectFilter: 'wiki-1' });

    mod.writeLocal(mod.PERSIST_KEYS.studioPreferredStyle, 'custom-style-xyz');
    mod.setSession(mod.SESSION_KEYS.templatesUi, {
      searchQuery: 'foo',
      sheetPreviewIds: { 'custom-style-xyz': true, 'cobalt-white': true, 'obsidian-editorial': true },
      scrollTop: 50,
      detailTab: 'stage',
    });

    assert.ok(mod.getSessionImageBytesForTests() > 0);

    // 1. Clear decks only
    mod.clearPersistenceForStorageCategory('decks');
    assert.equal(mod.readLru(mod.PERSIST_KEYS.deskLastSlideByDeck, 'deck-a'), undefined);
    assert.equal(mod.readLru(mod.PERSIST_KEYS.deckWorkbenchState, 'deck-a'), undefined);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.deckComposerDraftPrefix}:deck-a:script`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.deckWorkbenchUiPrefix}:deck-a`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:deck:deck-a`), false);
    assert.equal(mod.getSessionImageBytesForTests(), 0);
    assert.deepEqual(mod.readLru(mod.PERSIST_KEYS.studioProjectState, 'proj-1'), { activeSlideIndex: 2, step: 'deck' });
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioHubWikiId, null, mod.isNullableString), 'wiki-1');

    // 2. Clear studio only
    mod.clearPersistenceForStorageCategory('studio');
    assert.equal(mod.readLru(mod.PERSIST_KEYS.studioProjectState, 'proj-1'), undefined);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:proj-1:deck`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioProjectUiPrefix}:proj-1`), false);
    assert.equal(mod.hasSession(mod.SESSION_KEYS.studioHubDraft), false);
    assert.equal(mod.hasSession(mod.SESSION_KEYS.studioHubMode), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.wikiChatDraftPrefix}:wiki-1`), true);

    // 3. Clear wikis only
    mod.clearPersistenceForStorageCategory('wikis');
    assert.equal(mod.readLru(mod.PERSIST_KEYS.wikiChatGrounding, 'wiki-1'), undefined);
    assert.equal(mod.readLru(mod.PERSIST_KEYS.wikiKnowledgeTab, 'wiki-1'), undefined);
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioHubWikiId, 'stale', mod.isNullableString), null);
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.liveLaunchProjectId, 'stale', mod.isNullableString), null);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.wikiChatDraftPrefix}:wiki-1`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.wikiDrawerFiltersPrefix}:wiki-1`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.wikiPptComposerDraftPrefix}:wiki-1`), false);
    assert.equal(mod.hasSession(mod.SESSION_KEYS.wikiOverviewFilters), false);

    // 4. Clear meetings only
    mod.clearPersistenceForStorageCategory('meetings');
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.liveDetailPrefix}:m-1`), false);
    assert.deepEqual(mod.getSession(mod.SESSION_KEYS.liveNav, null), { inDetail: false, meetingId: null });
    assert.equal(mod.hasSession(mod.SESSION_KEYS.liveOverview), false);

    // 5. Clear customStyles resets custom preferred style & prunes custom preview IDs while preserving built-ins
    mod.clearPersistenceForStorageCategory('customStyles');
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioPreferredStyle, ''), 'cobalt-white');
    const tplUi = mod.getSession<{ sheetPreviewIds: Record<string, boolean> }>(mod.SESSION_KEYS.templatesUi, {
      sheetPreviewIds: {},
    });
    assert.deepEqual(tplUi.sheetPreviewIds, { 'cobalt-white': true, 'obsidian-editorial': true });

    mod.writeLocal(mod.PERSIST_KEYS.studioPreferredStyle, 'obsidian-editorial');
    mod.clearPersistenceForStorageCategory('customStyles');
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioPreferredStyle, ''), 'obsidian-editorial');

    mod.clearPersistenceForStorageCategory('allCaches');
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioPreferredStyle, ''), 'obsidian-editorial');
  } finally {
    mod.setStorageForTests(null);
    mod.resetSessionCacheForTests();
  }
});
