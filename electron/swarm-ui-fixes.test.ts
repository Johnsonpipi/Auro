import { setUiLocale } from './i18n';
import { rendererRequire } from './test-support/renderer-locale';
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

class MemoryStorage implements StorageLike {
  readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

const REPO_ROOT = path.resolve(__dirname, '..');

async function readSrc(relPath: string): Promise<string> {
  return readFile(path.join(REPO_ROOT, relPath), 'utf8');
}

async function transpileAndLoad<T>(
  relPath: string,
  stubRequire: (id: string) => unknown,
  jsx = false,
): Promise<T> {
  const source = await readSrc(relPath);
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: jsx ? ts.JsxEmit.ReactJSX : undefined,
    },
  }).outputText;
  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, rendererRequire(stubRequire), modObj);
  return modObj.exports as T;
}

const REACT_STUB = {
  memo: <T>(c: T) => c,
  forwardRef: <T>(c: T) => c,
  useCallback: <T extends Function>(fn: T) => fn,
  useEffect: () => {},
  useMemo: <T>(fn: () => T) => fn(),
  useRef: <T>(initial: T) => ({ current: initial }),
  useState: <T>(initial: T | (() => T)) => [
    typeof initial === 'function' ? (initial as () => T)() : initial,
    () => {},
  ],
};

// ── 1. Runtime test: P1-30 category-level persistence cleanup in statePersist.ts ──

interface StatePersistBulkModule {
  PERSIST_KEYS: Record<string, string>;
  SESSION_KEYS: Record<string, string>;
  setStorageForTests(storage: StorageLike | null): void;
  resetSessionCacheForTests(): void;
  getSessionImageBytesForTests(): number;
  readLocal<T>(key: string, fallback: T, validate?: (raw: unknown) => raw is T): T;
  writeLocal<T>(key: string, value: T): void;
  readLru<T>(mapKey: string, entityId: string): T | undefined;
  writeLru<T>(mapKey: string, entityId: string, value: T): void;
  hasSession(key: string): boolean;
  getSession<T>(key: string, fallback: T): T;
  setSession<T>(key: string, value: T): void;
  isNullableString(v: unknown): v is string | null;
  clearPersistenceForStorageCategory(category: string): void;
}

test('P1-30: clearPersistenceForStorageCategory wipes category Tier 1 + Tier 2 state without touching sibling domains', async () => {
  const mod = await transpileAndLoad<StatePersistBulkModule>('src/prep/statePersist.ts', (id) => {
    if (id === 'react') return REACT_STUB;
    return require(id);
  });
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
    // Studio/Wiki untouched
    assert.deepEqual(mod.readLru(mod.PERSIST_KEYS.studioProjectState, 'proj-1'), { activeSlideIndex: 2, step: 'deck' });
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioHubWikiId, null, mod.isNullableString), 'wiki-1');

    // 2. Clear studio only
    mod.clearPersistenceForStorageCategory('studio');
    assert.equal(mod.readLru(mod.PERSIST_KEYS.studioProjectState, 'proj-1'), undefined);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioComposerDraftPrefix}:proj-1:deck`), false);
    assert.equal(mod.hasSession(`${mod.SESSION_KEYS.studioProjectUiPrefix}:proj-1`), false);
    assert.equal(mod.hasSession(mod.SESSION_KEYS.studioHubDraft), false);
    assert.equal(mod.hasSession(mod.SESSION_KEYS.studioHubMode), false);
    // Wiki untouched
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

    // Built-in preferred style must be preserved when clearing customStyles
    mod.writeLocal(mod.PERSIST_KEYS.studioPreferredStyle, 'obsidian-editorial');
    mod.clearPersistenceForStorageCategory('customStyles');
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioPreferredStyle, ''), 'obsidian-editorial');

    // allCaches must not clobber built-in preferred style
    mod.clearPersistenceForStorageCategory('allCaches');
    assert.equal(mod.readLocal(mod.PERSIST_KEYS.studioPreferredStyle, ''), 'obsidian-editorial');
  } finally {
    mod.setStorageForTests(null);
    mod.resetSessionCacheForTests();
  }
});

// ── 2. Runtime test: P1-29 TtsBlobLruCache hit promotion & active-key-safe eviction ──

interface UseScriptTtsModule {
  RENDERER_TTS_CACHE_MAX: number;
  TtsBlobLruCache: new (maxEntries?: number, revoke?: (url: string) => void) => {
    readonly size: number;
    get(key: string): string | undefined;
    put(key: string, audioUrl: string, protectedKey?: string | null): void;
    clear(): void;
    keys(): string[];
  };
}

test('P1-29: TtsBlobLruCache promotes hits on get() and skips protected active key during eviction', async () => {
  const mod = await transpileAndLoad<UseScriptTtsModule>('src/prep/studio/useScriptTts.ts', (id) => {
    if (id === 'react') return REACT_STUB;
    if (id === 'antd') return { App: { useApp: () => ({ message: {} }) } };
    if (id === '../../api') return { api: {} };
    return require(id);
  });

  const revoked: string[] = [];
  const cache = new mod.TtsBlobLruCache(3, (url) => revoked.push(url));

  cache.put('k1', 'blob:1');
  cache.put('k2', 'blob:2');
  cache.put('k3', 'blob:3');
  assert.equal(cache.size, 3);
  assert.deepEqual(revoked, []);

  // Touch k1 so LRU order becomes [k2, k3, k1]
  assert.equal(cache.get('k1'), 'blob:1');
  assert.deepEqual(cache.keys(), ['k2', 'k3', 'k1']);

  // Insert k4 -> evicts k2 (oldest), keeping k1 alive
  cache.put('k4', 'blob:4');
  assert.deepEqual(revoked, ['blob:2']);
  assert.deepEqual(cache.keys(), ['k3', 'k1', 'k4']);

  // Protect k3 (even though k3 is currently the oldest entry!) -> inserting k5 must evict k1, NOT k3
  cache.put('k5', 'blob:5', 'k3');
  assert.deepEqual(revoked, ['blob:2', 'blob:1']);
  assert.deepEqual(cache.keys(), ['k3', 'k4', 'k5']);
  assert.equal(cache.get('k3'), 'blob:3'); // k3 still valid and now MRU

  // Re-inserting k4 with same URL must not revoke it; replacing with new URL revokes old URL
  cache.put('k4', 'blob:4', 'k3');
  assert.deepEqual(revoked, ['blob:2', 'blob:1']);
  cache.put('k4', 'blob:4-v2', 'k3');
  assert.deepEqual(revoked, ['blob:2', 'blob:1', 'blob:4']);

  // clear() revokes all remaining URLs
  cache.clear();
  assert.equal(cache.size, 0);
  assert.deepEqual(revoked.sort(), ['blob:1', 'blob:2', 'blob:3', 'blob:4', 'blob:4-v2', 'blob:5'].sort());
});

// ── 3. Runtime test: ChatText streaming citationIndexMap reference stability & chunk-boundary parsing ──

interface ChatTextModule {
  buildBaseCitationLookups(citations?: Array<Record<string, unknown>>): {
    citationMap: Map<string, unknown> | undefined;
    baseIndexMap: Map<string, number> | undefined;
    nextNum: number;
  };
  resolveStreamingCitationIndexMap(
    cache: unknown,
    base: unknown,
    citationStyle: 'pill' | 'numeric',
    text: string,
  ): {
    indexMap: Map<string, number> | undefined;
    nextNum: number;
    prevText: string;
  };
}

test('Perf: ChatText resolveStreamingCitationIndexMap preserves Map identity across streaming deltas and handles split tokens', async () => {
  const mod = await transpileAndLoad<ChatTextModule>(
    'src/prep/studio/ChatText.tsx',
    (id) => {
      if (id === 'react') return REACT_STUB;
      if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'fragment' };
      if (id === '@remixicon/react') return new Proxy({}, { get: () => () => null });
      if (id === 'antd') return { Tooltip: () => null };
      if (id === '../../api') return { api: {} };
      if (id.endsWith('.css')) return {};
      return require(id);
    },
    true,
  );

  const base = mod.buildBaseCitationLookups([
    { kind: 'page', slug: 'overview', label: '项目概览', snippet: '...' },
  ]);
  assert.equal(base.nextNum, 2);
  assert.equal(base.baseIndexMap?.get('page:overview'), 1);

  // Initial streaming chunk with plain prose -> reuses baseIndexMap directly
  let state = mod.resolveStreamingCitationIndexMap(null, base, 'numeric', '首先我们回顾一下核心背景');
  const map0 = state.indexMap;
  assert.equal(map0, base.baseIndexMap);

  // 20 incremental prose deltas without new citation tokens -> Map reference MUST stay identical!
  let text = state.prevText;
  for (let i = 0; i < 20; i += 1) {
    text += `，补充第${i}句分析`;
    state = mod.resolveStreamingCitationIndexMap(state, base, 'numeric', text);
    assert.strictEqual(state.indexMap, map0, `delta ${i} must keep identical Map reference`);
  }

  // Re-mentioning an existing base citation keeps the exact same Map identity
  text += ' 详见 [脉络:overview]。';
  state = mod.resolveStreamingCitationIndexMap(state, base, 'numeric', text);
  assert.strictEqual(state.indexMap, map0);

  // Citation token split across streaming chunk boundaries: "[资料:" then "raw-77]"
  text += ' 另外参考 [资料:';
  state = mod.resolveStreamingCitationIndexMap(state, base, 'numeric', text);
  assert.strictEqual(state.indexMap, map0);

  text += 'raw-77] 的原始数据。';
  state = mod.resolveStreamingCitationIndexMap(state, base, 'numeric', text);
  const map1 = state.indexMap;
  assert.notStrictEqual(map1, map0, 'new citation key must copy-on-write a fresh Map');
  assert.equal(map0?.has('raw:raw-77'), false, 'previously published Map must never be mutated in place');
  assert.equal(map1?.get('page:overview'), 1);
  assert.equal(map1?.get('raw:raw-77'), 2);

  // Subsequent prose after new citation preserves map1 identity
  text += ' 后续结论保持稳定。';
  state = mod.resolveStreamingCitationIndexMap(state, base, 'numeric', text);
  assert.strictEqual(state.indexMap, map1);

  // Non-append replacement with identical citations still preserves map1 identity
  const replacedSame = '精简改写 [脉络:overview] 与 [资料:raw-77]';
  const stateReplaced = mod.resolveStreamingCitationIndexMap(state, base, 'numeric', replacedSame);
  assert.strictEqual(stateReplaced.indexMap, map1);

  // Pill mode preserves baseIndexMap identity across all streaming deltas
  const pill1 = mod.resolveStreamingCitationIndexMap(null, base, 'pill', 'hello');
  const pill2 = mod.resolveStreamingCitationIndexMap(pill1, base, 'pill', 'hello [资料:new-one]');
  assert.strictEqual(pill1.indexMap, base.baseIndexMap);
  assert.strictEqual(pill2.indexMap, base.baseIndexMap);
});

// ── 4. Contract & regression assertions across P1-24 ~ P1-30, P2-7 ~ P2-12, and Perf optimizations ──

test('P1-24: StudioPage flushes pending outline and background draft to previous project ID on switch', async () => {
  const src = await readSrc('src/prep/StudioPage.tsx');
  assert.match(src, /if\s*\(switched\)\s*\{\s*void flushOutlineSave\(\);/);
  assert.match(src, /const flushBgDraft = useCallback\(\(explicitProjectId\?: string \| null\)/);
  assert.match(src, /if\s*\(bgDirtyRef\.current && bgProjectIdRef\.current\)\s*\{\s*flushBgDraft\(bgProjectIdRef\.current\);/);
  assert.match(src, /onBlur=\{\(\) => flushBgDraft\(\)\}/);
});

test('P1-25: API & frontend guard deck/project cross-write races and await script flush before leaving deck', async () => {
  const apiSrc = await readSrc('src/api.ts');
  assert.match(apiSrc, /updateCards\(index: number, cards: SlideCards, expectedDeckId\?: string\): Promise<void>/);
  assert.match(apiSrc, /setTrim\(index: number, trim: SlideTrim, expectedDeckId\?: string\): Promise<void>/);
  assert.match(apiSrc, /studioUpdateSlotPrompt\(slotId: string, prompt: string, expectedProjectId\?: string\): Promise<void>/);

  const mainSrc = await readSrc('src/prep/main.tsx');
  assert.match(
    mainSrc,
    /if\s*\(page === 'deck' && deckWorkbenchRef\.current\)\s*\{[\s\S]*?\.flushDirtyScripts\(\)[\s\S]*?\.finally\(\(\) => \{\s*go\(\);\s*\}\);/,
  );

  const deckSrc = await readSrc('src/prep/DeckWorkbenchPage.tsx');
  assert.match(deckSrc, /await api\.updateCards\(target\.index, cards, deck\.id\)/);
  assert.match(deckSrc, /await api\.setTrim\(target\.index, trim, deck\.id\)/);

  const imgSrc = await readSrc('src/prep/studio/ImageCenter.tsx');
  assert.match(imgSrc, /key=\{`\$\{projectId\}:\$\{slot\.slotId\}`\}/);
  assert.match(imgSrc, /const lockedProjectIdRef = useRef\(projectId\);/);
  assert.match(imgSrc, /await api\.studioUpdateSlotPrompt\(slot\.slotId, prompt, lockedProjectId \|\| undefined\)/);
  assert.match(imgSrc, /if\s*\(map\.get\(slotId\) === flush\)\s*\{\s*map\.delete\(slotId\);\s*\}/);
});

test('P1-26 & P2-11: SettingsPage handles Escape rollback, DraftAutoComplete unmount flush, and openMic onLost', async () => {
  const src = await readSrc('src/prep/SettingsPage.tsx');
  assert.match(src, /if\s*\(e\.key === 'Escape'\)\s*\{\s*if\s*\(e\.defaultPrevented \|\| e\.isComposing \|\| e\.keyCode === 229\)\s*return;/);

  // All 3 draft inputs must call nativeEvent.stopPropagation() on Escape rollback
  const stopPropMatches = src.match(/e\.nativeEvent\.stopPropagation\(\);/g) ?? [];
  assert.ok(stopPropMatches.length >= 4, `expected Escape rollback in DraftAutoComplete, ModelIdInput (2 branches), and DraftInput; got ${stopPropMatches.length}`);

  // DraftAutoComplete has unmount commit
  assert.match(src, /function DraftAutoComplete[\s\S]*?useEffect\(\(\) => \(\) => commit\(draftRef\.current\), \[commit\]\);/);

  // StyleVoiceSampleRecorder & MicTest both pass the 3rd-arg onLost callback to openMic
  const onLostMatches = src.match(/lost = true;\s*stopEarly\(\);/g) ?? [];
  assert.ok(
    onLostMatches.length >= 2,
    `expected openMic onLost disconnect handlers in both StyleVoiceSampleRecorder and MicTest; got ${onLostMatches.length}`,
  );
  const micLostErrMatches = src.match(/麦克风连接已中断/g) ?? [];
  assert.ok(micLostErrMatches.length >= 2, `expected disconnect error feedback in both components; got ${micLostErrMatches.length}`);
});

test('P1-27 & Perf: Stage lazily imports pdfjs-dist and synchronizes keyboard focus across blackout transitions', async () => {
  const src = await readSrc('src/stage/main.tsx');
  assert.doesNotMatch(src, /^import\s+\{[^}]*\}\s+from\s+'pdfjs-dist'/m, 'must not statically import pdfjs-dist values');
  assert.doesNotMatch(src, /^import\s+\w+\s+from\s+'pdfjs-dist\/build\/pdf\.worker\.min\.mjs\?url'/m, 'must not statically import pdf worker');
  assert.match(src, /openPdf\(pdfjs, data\)/);
  const loader = await readSrc('src/shared/pdf-document.ts');
  assert.match(loader, /import\('pdfjs-dist'\)/);
  assert.match(loader, /import\('pdfjs-dist\/build\/pdf\.worker\.min\.mjs\?url'\)/);
  assert.match(src, /blackoutRef\.current\?\.focus\(\)/);
  assert.match(src, /else if\s*\(wasBlackout && isHtmlMode\)\s*\{\s*iframeRef\.current\?\.focus\(\);/);
  assert.match(src, /ref=\{blackoutRef\}\s+tabIndex=\{-1\}/);
});

test('P1-28 & P2-8: WikiPage filters AI clusters to uncategorized proposals only and guards rawPreview with seq + pinned wikiId', async () => {
  const src = await readSrc('src/prep/WikiPage.tsx');
  assert.match(src, /const visibleClusterSuggestions = useMemo\(/);
  assert.match(src, /const validProps = cl\.proposalKeys[\s\S]*?prop && prop\.projectId === null[\s\S]*?if\s*\(validProps\.length === 0\)\s*continue;/);
  assert.match(src, /const \[rawPreview, setRawPreview\] = useState<\{\s*wikiId:\s*string;\s*sourceId:\s*string;\s*name:\s*string;\s*content:\s*string\s*\} \| null>\(null\);/);
  assert.match(src, /handleCopyWikiPath\(\s*rawPreview\.wikiId,\s*\{\s*kind:\s*'raw',\s*sourceId:\s*rawPreview\.sourceId\s*\},/);
  assert.match(src, /rawReqSeqRef\.current \+= 1;\s*setRawPreview\(null\);\s*setRawPreviewExpanded\(false\);\s*setLoadingRawId\(null\);/);
});

test('P1-29 & Perf: useScriptTts guards late responses via mountedRef/cacheEpochRef and isolates playback time via useSyncExternalStore', async () => {
  const hookSrc = await readSrc('src/prep/studio/useScriptTts.ts');
  assert.match(hookSrc, /if\s*\(!mountedRef\.current \|\| cacheEpochRef\.current !== epoch\)\s*\{\s*return '';\s*\}/);
  assert.doesNotMatch(hookSrc, /const \[currentTime,\s*setCurrentTime\] = useState/);
  assert.doesNotMatch(hookSrc, /const \[duration,\s*setDuration\] = useState/);
  assert.match(hookSrc, /subscribePlayback,\s*getPlaybackSnapshot,/);

  const barSrc = await readSrc('src/prep/studio/ScriptTtsPlayerBar.tsx');
  assert.match(barSrc, /useSyncExternalStore\(\s*tts\.subscribePlayback,\s*tts\.getPlaybackSnapshot,/);
});

test('P1-30 & Perf: pdf.tsx lazily imports pdfjs-dist, exposes clearPdfCoverCache, and main.tsx wires onDataChanged cleanup', async () => {
  const pdfSrc = await readSrc('src/prep/pdf.tsx');
  assert.doesNotMatch(pdfSrc, /^import\s+\{[^}]*\}\s+from\s+'pdfjs-dist'/m, 'must not statically import pdfjs-dist values');
  assert.doesNotMatch(pdfSrc, /^import\s+\w+\s+from\s+'pdfjs-dist\/build\/pdf\.worker\.min\.mjs\?url'/m, 'must not statically import pdf worker');
  assert.match(pdfSrc, /openPdf\(pdfjs, data\)/);
  const loader = await readSrc('src/shared/pdf-document.ts');
  assert.match(loader, /import\('pdfjs-dist'\)/);
  assert.match(loader, /import\('pdfjs-dist\/build\/pdf\.worker\.min\.mjs\?url'\)/);
  assert.match(pdfSrc, /export function clearPdfCoverCache\(\): void/);
  assert.match(pdfSrc, /coverCacheEpoch === epoch/);

  const mainSrc = await readSrc('src/prep/main.tsx');
  assert.match(mainSrc, /clearPersistenceForStorageCategory\(cat\);/);
  assert.match(mainSrc, /if\s*\(cat === 'decks' \|\| cat === 'allCaches'\)\s*\{\s*clearPdfCoverCache\(\);/);
  assert.match(mainSrc, /if\s*\(cat === 'decks' && page === 'deck'\)\s*\{\s*setDeckEditing\(false\);\s*setPage\('wiki'\);/);
});

test('P2-7, P2-9, P2-10, P2-12: ProjectChatPane stop FSM, InlineAttachmentEditor prefix remove, TemplatesPage iframe focus, LivePage openMeetingSeqRef', async () => {
  const chatSrc = await readSrc('src/prep/projects/ProjectChatPane.tsx');
  assert.match(chatSrc, /const prevRunningForStopRef = useRef\(running\);/);
  assert.match(chatSrc, /if\s*\(wasRunning && !running\)/);

  const editorSrc = await readSrc('src/prep/studio/InlineAttachmentEditor.tsx');
  assert.match(editorSrc, /const prefixRm = target\?\.closest<HTMLElement>\('\[data-prefix-rm\]'\);/);
  assert.doesNotMatch(editorSrc, /prefixHit\.remove\(\)/);

  const tplSrc = await readSrc('src/prep/studio/TemplatesPage.tsx');
  assert.match(tplSrc, /ref=\{detailIframeRef\}[\s\S]*?tabIndex=\{-1\}/);
  const tplCss = await readSrc('src/prep/studio/templates.css');
  assert.match(tplCss, /\.tpl-stage-frame iframe\s*\{[\s\S]*?pointer-events:\s*none;/);

  const liveSrc = await readSrc('src/prep/LivePage.tsx');
  assert.match(liveSrc, /const openMeetingSeqRef = useRef\(0\);/);
  assert.match(liveSrc, /const handleOpenMeeting = async \(id: string\) => \{\s*const seq = \+\+openMeetingSeqRef\.current;/);
  assert.match(liveSrc, /const handleBackToOverview = \(\) => \{\s*openMeetingSeqRef\.current \+= 1;/);
});

test('English and Chinese source chips both open the original filename', async () => {
  const chips: Array<{ onClick: (event: { stopPropagation(): void }) => void; title: string }> = [];
  const jsx = (type: unknown, props: any) => {
    if (typeof type === 'function') return type(props);
    if (props?.className === 'studio-md__source-chip') chips.push(props);
    return props;
  };
  const { ChatText } = await transpileAndLoad<{
    ChatText(props: { text: string; onClickSourceChip(name: string): void }): void;
  }>('src/prep/studio/ChatText.tsx', id => {
    if (id === 'react') return REACT_STUB;
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' };
    if (id === '../../api' || id.endsWith('.css')) return {};
    return require(id);
  }, true);
  setUiLocale('en');
  try {
    const clicked: string[] = [];
    ChatText({ text: 'See [来源: 资料.pdf] and [Source: Q4 review.md]', onClickSourceChip: name => clicked.push(name) });
    for (const chip of chips) {
      assert.doesNotMatch(chip.title, /点击预览/);
      chip.onClick({ stopPropagation() {} });
    }
    assert.deepEqual(clicked, ['资料.pdf', 'Q4 review.md']);
  } finally {
    setUiLocale('zh-CN');
  }
});
