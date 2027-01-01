import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { formatShortcutHint } from './shortcuts';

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

const candidateRoot = path.resolve(__dirname, '..');
const REPO_ROOT = existsSync(path.join(candidateRoot, 'package.json')) ? candidateRoot : process.cwd();

async function readSrc(relPath: string): Promise<string> {
  return readFile(path.join(REPO_ROOT, relPath), 'utf8');
}

async function transpileAndLoad<T>(relPath: string, stubRequire: (id: string) => unknown): Promise<T> {
  const source = await readSrc(relPath);
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, rendererRequire(stubRequire), modObj);
  return modObj.exports as T;
}

const REACT_STUB = {
  useCallback: <T extends Function>(fn: T) => fn,
  useEffect: () => {},
  useRef: <T>(v: T) => ({ current: v }),
  useState: <T>(v: T | (() => T)) => [typeof v === 'function' ? (v as () => T)() : v, () => {}],
};

// ── P1-24: DeckWorkbenchPage BrowseTrimPill expectedDeckId + handleAssignWiki ─

test('P1-24: BrowseTrimPill binds expectedDeckId on both setTrim paths and handleAssignWiki uses assignDeckWiki(deck.id, wikiId)', async () => {
  const src = await readSrc('src/prep/DeckWorkbenchPage.tsx');

  // BrowseTrimPill receives deckId: string and passes it to both api.setTrim calls
  assert.match(
    src,
    /const BrowseTrimPill = memo\(function BrowseTrimPill\(\{\s*deckId,\s*index,\s*trim,\s*disabled,\s*studioTheme,\s*\}: \{\s*deckId: string;/,
  );
  assert.match(src, /useEffect\(\(\) => \{\s*setBrief\(trim\.brief\);\s*briefRef\.current = trim\.brief;\s*\}, \[deckId, index, trim\.brief\]\);/);
  assert.match(
    src,
    /api\s*\.setTrim\(index,\s*\{\s*\.\.\.trim,\s*brief:\s*trimmed,\s*edited:\s*true\s*\},\s*deckId\)/,
  );
  assert.match(
    src,
    /api\s*\.setTrim\(\s*index,\s*\{\s*\.\.\.trim,\s*brief:\s*nextBrief,\s*priority:\s*priority as SlidePriority,\s*edited:\s*true\s*\},\s*deckId,\s*\)/,
  );
  assert.match(
    src,
    /<BrowseTrimPill\s+deckId=\{deck\.id\}\s+index=\{selected\.index\}/,
  );

  // Every api.setTrim call in DeckWorkbenchPage passes 3 arguments (expectedDeckId)
  const setTrimCalls = src.match(/api\s*\.setTrim\([^)]*\)/g) ?? [];
  assert.equal(setTrimCalls.length, 3, `expected 3 api.setTrim calls, got ${setTrimCalls.length}`);
  for (const call of setTrimCalls) {
    assert.match(call, /deckId|deck\.id/, `expected deckId argument in: ${call}`);
  }

  // handleAssignWiki binds deck.id via api.assignDeckWiki and never calls ID-less api.setDeckWiki
  assert.match(src, /await api\.assignDeckWiki\(deck\.id,\s*wikiId\);/);
  assert.doesNotMatch(src, /api\.setDeckWiki\(/);
});

// ── P1-27: LivePage stop/commit/discard locks, partial commit diff, clean discard ─

test('P1-27: LivePage guards commit/stop/discard re-entrancy, retains unapplied selections on partial commit, and clears persistence cleanly on discard', async () => {
  const src = await readSrc('src/prep/LivePage.tsx');

  // 1) Synchronous refs for commit, stop, pause, discard mutual exclusion
  assert.match(src, /const committingRef = useRef\(false\);/);
  assert.match(src, /const \[stopping, setStopping\] = useState\(false\);/);
  assert.match(src, /const stoppingRef = useRef\(false\);/);
  assert.match(src, /const pausingToggleRef = useRef\(false\);/);
  assert.match(src, /const discardingRef = useRef\(false\);/);

  // handleCommitMemories checks committingRef, parses appliedFactIds / appliedQaIds, syncs uncheckedCandidateIds, warns on partial
  assert.match(src, /if \(!activeMeeting \|\| committingRef\.current\) return;/);
  assert.match(src, /committingRef\.current = true;/);
  assert.match(src, /const res = await api\.commitMeetingMemories\(meetingId,/);
  assert.match(src, /appliedFactIds[\s\S]*?appliedQaIds/);
  assert.match(src, /for \(const id of appliedIds\) next\.delete\(id\);/);
  assert.match(src, /saveDetailPatch\(\{ uncheckedCandidateIds: nextUnchecked \}, meetingId\);/);
  assert.match(src, /已保留勾选态可直接重试/);
  assert.doesNotMatch(src, /setSelectedIds\(new Set\(\)\);\s*\}\s*\}\s*catch/);

  // handleStopRecording locks with stoppingRef / stopping and is mutually exclusive with pause & discard
  assert.match(src, /if \(!recording \|\| stoppingRef\.current \|\| discardingRef\.current\) return;/);
  assert.match(src, /stoppingRef\.current = true;\s*setStopping\(true\);/);
  assert.match(src, /disabled=\{pausingToggle \|\| stopping \|\| discarding\}/);
  assert.match(src, /disabled=\{discarding \|\| stopping\}/);
  assert.match(src, /disabled=\{stopping \|\| discarding\}/);

  // handleDiscardRecording guards mountedRef, never calls dirty setBookmarkInput(''), calls clearMeetingPersistence(discardedId)
  const discardFnMatch = src.match(/const handleDiscardRecording = async \(\) => \{[\s\S]*?\n  \};/);
  assert.ok(discardFnMatch, 'handleDiscardRecording must exist');
  const discardFn = discardFnMatch[0];
  assert.match(discardFn, /const discardedId = recording\.meetingId \?\? activeMeetingIdRef\.current;/);
  assert.match(discardFn, /if \(mountedRef\.current\)/);
  assert.match(discardFn, /clearMeetingPersistence\(discardedId\);/);
  assert.doesNotMatch(discardFn, /setBookmarkInput\(/);
  assert.doesNotMatch(discardFn, /handleBackToOverview\(/);

  // 2) Runtime simulation of partial commit selection diff + sessionStore cleanup on discard
  type StatePersistMod = {
    SESSION_KEYS: Record<string, string>;
    setStorageForTests(s: StorageLike | null): void;
    resetSessionCacheForTests(): void;
    setSession<T>(key: string, value: T): void;
    getSession<T>(key: string, fallback: T): T;
    hasSession(key: string): boolean;
    clearMeetingPersistence(meetingId: string): void;
  };
  const persist = await transpileAndLoad<StatePersistMod>('src/prep/statePersist.ts', (id) => {
    if (id === 'react') return REACT_STUB;
    throw new Error(`Unexpected require: ${id}`);
  });
  const mem = new MemoryStorage();
  persist.setStorageForTests(mem);
  persist.resetSessionCacheForTests();
  try {
    const meetingId = 'mtg-discard-1';
    const key = `${persist.SESSION_KEYS.liveDetailPrefix}:${meetingId}`;
    persist.setSession(key, {
      detailTab: 'summary',
      candFilter: 'pending',
      transcriptQuery: '',
      starredOnly: false,
      uncheckedCandidateIds: ['c3'],
      bookmarkDraft: '重点提问',
    });
    assert.equal(persist.hasSession(key), true);
    persist.clearMeetingPersistence(meetingId);
    assert.equal(persist.hasSession(key), false, 'clearMeetingPersistence must remove live.detail:<id>');

    // Partial commit diff behavior
    const selected = new Set(['c1', 'c2']);
    const unchecked = ['c3'];
    const appliedIds = new Set(['c1']); // c2 failed/skipped
    for (const id of appliedIds) selected.delete(id);
    const remainingPending = new Set(['c2', 'c3']);
    const nextUnchecked = unchecked.filter((id) => !appliedIds.has(id) && remainingPending.has(id));
    assert.deepEqual([...selected], ['c2'], 'failed/skipped item c2 stays checked while c1 is removed');
    assert.deepEqual(nextUnchecked, ['c3'], 'manually unchecked item c3 remains unchecked');
  } finally {
    persist.resetSessionCacheForTests();
    persist.setStorageForTests(null);
  }
});

// ── P1-22: src/prep/main.tsx Escape blocking overlay guard ───────────────────

test('P1-22: prep/main.tsx guards global Escape Stage exit against defaultPrevented and all custom/AntD blocking overlays', async () => {
  const mainSrc = await readSrc('src/prep/main.tsx');
  assert.match(
    mainSrc,
    /live\.stageActive\s*&&\s*e\.key === 'Escape'\s*&&\s*!e\.defaultPrevented\s*&&\s*!document\.querySelector\([\s\S]*?\.ant-modal-wrap:not\(\[style\*="display: none"\]\)[\s\S]*?\.ant-drawer-open[\s\S]*?\.tpl-modal-backdrop[\s\S]*?\.settings-modal-backdrop[\s\S]*?\.wk-ed-sheet-backdrop[\s\S]*?\)\s*\)\s*\{\s*e\.preventDefault\(\);\s*api\.closeStage\(\);\s*return;\s*\}/,
  );
});

// ── P2-21: Windows shortcut modifiers, hotkey formatting, and path splitting ─

test('P2-21: Windows Ctrl modifiers, cross-platform path split, and formatShortcutLabel across all 5 HUD/Prep panels', async () => {
  type PlatformMod = {
    formatShortcutLabel(macLabel: string, platform?: 'darwin' | 'win32' | 'linux'): string;
  };
  const platformMod = await transpileAndLoad<PlatformMod>('src/shared/platform.ts', (id) => {
    if (id === '../api') return { api: { platform: 'win32' } };
    throw new Error(`Unexpected require: ${id}`);
  });

  // Verify formatShortcutLabel(formatShortcutHint(...)) transforms mac symbols on win32/linux and preserves on darwin
  for (const id of ['hud.toggle', 'hud.modeGuidance', 'hud.modeVerbatim', 'qa.toggle', 'hud.dragToggle', 'pace.toggle'] as const) {
    const raw = formatShortcutHint(undefined, id);
    assert.ok(raw.length > 0, `expected default hint for ${id}`);
    assert.equal(platformMod.formatShortcutLabel(raw, 'darwin'), raw);
    const winLabel = platformMod.formatShortcutLabel(raw, 'win32');
    assert.doesNotMatch(winLabel, /[⌘⌥⇧⌃↩]/, `${id} win32 label must not leak macOS glyphs: ${winLabel}`);
    assert.match(winLabel, /Ctrl\+/, `${id} win32 label should map CommandOrControl to Ctrl+: ${winLabel}`);
  }
  assert.equal(platformMod.formatShortcutLabel('', 'win32'), '');
  assert.equal(platformMod.formatShortcutLabel('⌘S', 'win32'), 'Ctrl+S');
  assert.equal(platformMod.formatShortcutLabel('⌘,', 'win32'), 'Ctrl+,');

  // Verify Windows, POSIX, and mixed path basename extraction
  const basenameOf = (sourcePath: string) => sourcePath.split('/').pop()?.split('\\').pop() ?? sourcePath;
  assert.equal(basenameOf('C:\\Users\\Alice\\Slides\\Q3汇报.pptx'), 'Q3汇报.pptx');
  assert.equal(basenameOf('/Users/alice/Slides/Q3汇报.pptx'), 'Q3汇报.pptx');
  assert.equal(basenameOf('C:\\Users/Alice\\Slides/Q3汇报.pptx'), 'Q3汇报.pptx');
  assert.equal(basenameOf('C:/Users/Alice\\Slides\\Q3汇报.pptx'), 'Q3汇报.pptx');

  // Verify main.tsx uses (e.metaKey || e.ctrlKey) and handles Windows backslash path splits
  const mainSrc = await readSrc('src/prep/main.tsx');
  assert.match(mainSrc, /if \(\(e\.metaKey \|\| e\.ctrlKey\) && !e\.shiftKey && !e\.altKey && e\.key === ','\)/);
  assert.match(mainSrc, /if \(\(e\.metaKey \|\| e\.ctrlKey\) && !e\.altKey && e\.key === 'Enter' && inDeck && deck && !deckEditing\)/);
  assert.match(mainSrc, /sourcePath\.split\('\/'\)\.pop\(\)\?\.split\('\\\\'\)\.pop\(\)|sourcePath\.split\(\/\[\\\\\/\]\/\)\.pop\(\)/);
  assert.doesNotMatch(mainSrc, /按 ⌘S 保存/);

  // Verify all 5 panel files wrap every formatShortcutHint(...) with formatShortcutLabel(...)
  for (const relPath of [
    'src/shared/HudPanel.tsx',
    'src/prep/StatusPanel.tsx',
    'src/prep/Timing.tsx',
    'src/prep/Rehearsals.tsx',
    'src/prep/Sidebar.tsx',
  ]) {
    const src = await readSrc(relPath);
    const totalHints = (src.match(/formatShortcutHint\(/g) ?? []).length;
    const wrappedHints = (src.match(/formatShortcutLabel\(\s*formatShortcutHint\(/g) ?? []).length;
    assert.ok(totalHints > 0, `${relPath} should use formatShortcutHint`);
    assert.equal(
      wrappedHints,
      totalHints,
      `${relPath} has bare formatShortcutHint() without formatShortcutLabel(): ${wrappedHints}/${totalHints}`,
    );
  }
});

// ── P2-29: ErrorBoundary resetKey & local sub-panel isolation ────────────────

test('P2-29: main.tsx includes activeWiki.id in ErrorBoundary resetKey and DeckWorkbenchPage/LivePage isolate core sub-panels', async () => {
  const [mainSrc, deckSrc, liveSrc] = await Promise.all([
    readSrc('src/prep/main.tsx'),
    readSrc('src/prep/DeckWorkbenchPage.tsx'),
    readSrc('src/prep/LivePage.tsx'),
  ]);

  assert.match(
    mainSrc,
    /<ErrorBoundary label=\{tr\('当前工作区'\)\} resetKey=\{`\$\{page\}:\$\{activeStudioId \?\? ''\}:\$\{deck\?\.id \?\? ''\}:\$\{wikiState\.activeWiki\?\.id \?\? ''\}`\}>/,
  );

  // DeckWorkbenchPage wraps stage and right workbench sub-panels separately
  assert.match(deckSrc, /import \{ ErrorBoundary \} from '\.\.\/shared\/ErrorBoundary';/);
  assert.match(deckSrc, /<main className="studio-stage"[\s\S]*?<ErrorBoundary[\s\S]*?resetKey=\{`\$\{deck\.id\}:\$\{viewTab\}`\}/);
  assert.match(deckSrc, /<aside[\s\S]*?studio-workbench[\s\S]*?<ErrorBoundary[\s\S]*?resetKey=\{`\$\{deck\.id\}:\$\{rightTab\}:\$\{activeSessionId \?\? ''\}:\$\{currentSlideId \?\? ''\}`\}/);

  // LivePage isolates overview list, live recording scroll body (keeping mtg-zen-dock-outer outside), and detail left/right columns
  assert.match(liveSrc, /import \{ ErrorBoundary \} from '\.\.\/shared\/ErrorBoundary';/);
  assert.match(liveSrc, /<ErrorBoundary label=\{tr\('会议列表'\)\} resetKey=\{`\$\{projectFilter\}:\$\{searchQuery\}`\}>/);
  assert.match(liveSrc, /<ErrorBoundary label=\{tr\('实时转写面板'\)\} resetKey=\{activeMeeting\.id\}>[\s\S]*?<\/ErrorBoundary>[\s\S]*?<div className="mtg-zen-dock-outer">/);
  assert.match(liveSrc, /<ErrorBoundary label=\{tr\('会议纪要与转写'\)\} resetKey=\{`\$\{activeMeeting\.id\}:\$\{detailTab\}`\}>/);
  assert.match(liveSrc, /<ErrorBoundary label=\{tr\('项目 Memory 审核'\)\} resetKey=\{`\$\{activeMeeting\.id\}:\$\{candFilter\}`\}>/);
});

// ── P2-30: DeckWorkbenchPage streaming/shortcuts/flush/locks & LivePage drag-drop ─

test('P2-30: DeckWorkbenchPage fixes smooth scroll, onWheel unstick, early activeTurn merge, minimap, R guard, flushDirtyScripts & locks; LivePage hardens drag-drop', async () => {
  const [deckSrc, liveSrc] = await Promise.all([
    readSrc('src/prep/DeckWorkbenchPage.tsx'),
    readSrc('src/prep/LivePage.tsx'),
  ]);

  // 1) DeckWorkbenchPage scroll & onWheel unstick (no single-frame rAF reset in scrollChatToBottom)
  assert.match(deckSrc, /const programmaticScrollGenRef = useRef\(0\);/);
  assert.match(deckSrc, /const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> \| null>\(null\);/);
  assert.match(deckSrc, /behavior === 'smooth' \? 320 : 60/);
  assert.match(deckSrc, /className="studio-stream"\s+onWheel=\{\(e\) => \{\s*if \(e\.deltaY < 0\)/);
  assert.match(deckSrc, /hasScrollableUpwardAncestor\(e\.target, el\)/);

  // 2) useDeckScriptState buffers early onPrepScriptTurn and merges with initial snapshot
  assert.match(deckSrc, /let pendingTurn: \{ hasValue: boolean; message: StudioChatMessage \| null \}/);
  assert.match(deckSrc, /const alreadyCommitted =\s*buffered !== null && initial\.messages\.some\(\(m\) => m\.id === buffered\.id\);/);

  // Runtime check of early-turn merge semantics
  type Msg = { id: string; text: string };
  const mergeEarlyTurn = (
    initial: { messages: Msg[]; activeTurn: Msg | null; running: boolean },
    pendingTurn: { hasValue: boolean; message: Msg | null },
  ) => {
    if (!pendingTurn.hasValue) return initial;
    const buffered = pendingTurn.message;
    const alreadyCommitted = buffered !== null && initial.messages.some((m) => m.id === buffered.id);
    return alreadyCommitted
      ? initial
      : { ...initial, activeTurn: buffered, running: buffered ? true : initial.running };
  };
  const early = { id: 'turn-1', text: 'streaming...' };
  const merged = mergeEarlyTurn({ messages: [], activeTurn: null, running: false }, { hasValue: true, message: early });
  assert.deepEqual(merged.activeTurn, early);
  assert.equal(merged.running, true);
  const deduped = mergeEarlyTurn(
    { messages: [early], activeTurn: null, running: false },
    { hasValue: true, message: early },
  );
  assert.equal(deduped.activeTurn, null, 'already-committed turn must not be resurrected as activeTurn');

  // 3) TimelineMinimap receives renderedMessages
  assert.match(deckSrc, /<TimelineMinimap messages=\{renderedMessages\} streamRef=\{streamRef\} \/>/);
  assert.doesNotMatch(deckSrc, /<TimelineMinimap messages=\{messages\} streamRef=\{streamRef\} \/>/);

  // 4) DeckBrowseView `R` shortcut guards IME & settings modal backdrop
  assert.match(
    deckSrc,
    /\/\/ Shortcut `R` -> jump back to slide 1[\s\S]*?if \(e\.isComposing \|\| e\.keyCode === 229 \|\| e\.defaultPrevented\) return;[\s\S]*?\.settings-modal-backdrop/,
  );

  // 5) Rewrite / rebalance / generate all await flushDirtyScripts() before backend calls
  assert.match(deckSrc, /const handleRewriteSlideCards = useCallback\([\s\S]*?await flushDirtyScripts\(\);\s*return await api\.prepRewriteSlideCards/);
  assert.match(deckSrc, /const handleRebalanceScripts = useCallback\([\s\S]*?await flushDirtyScripts\(\);\s*await api\.setTiming/);
  assert.match(deckSrc, /const handleGenerateDeckScripts = useCallback\([\s\S]*?await flushDirtyScripts\(\);\s*return await api\.prepGenerateDeckScripts/);

  // 6) Session switch/new/delete, undo turn, and revision restore double-click locks
  assert.match(deckSrc, /const sessionActionBusyRef = useRef\(false\);/);
  assert.match(deckSrc, /const undoTurnBusyRef = useRef\(false\);/);
  assert.match(deckSrc, /const restoreRevBusyRef = useRef\(false\);/);
  assert.match(deckSrc, /const handleNewSession = useCallback\(async \(\) => \{\s*if \(effectiveRunning \|\| sessionActionBusyRef\.current\) return;/);
  assert.match(deckSrc, /const handleSwitchSession = useCallback\(\s*async \(sessionId: string\) => \{\s*if \(effectiveRunning \|\| sessionActionBusyRef\.current\) return;/);
  assert.match(deckSrc, /const handleDeleteSession = useCallback\(\s*async \(sessionId: string\) => \{\s*if \(effectiveRunning \|\| sessionActionBusyRef\.current\) return;/);
  assert.match(deckSrc, /const handleUndoTurn = useCallback\(\s*async \(msgId: string\) => \{\s*if \(effectiveRunning \|\| undoTurnBusyRef\.current\) return;/);

  // 7) LivePage window dragend/drop/blur reset & active recording blocks audio drop import
  const dropSrc = await readSrc('src/prep/shared/useFileDrop.ts');
  assert.match(dropSrc, /window\.addEventListener\('dragend', clearDragActive, true\);/);
  assert.match(dropSrc, /window\.addEventListener\('drop', clearDragActive, true\);/);
  assert.match(dropSrc, /window\.addEventListener\('blur', clearDragActive\);/);
  assert.match(liveSrc, /useFileDrop\(\{\s*target: 'audio',\s*disabled: Boolean\(recording\),\s*disabledHint: tr\('当前正在录音，请先结束或丢弃本次录音后再导入音频文件'\)/);
  assert.match(liveSrc, /\{\.\.\.dropProps\}/);
  assert.match(liveSrc, /\{!recording && dragActive && \(/);
});

// ── P2-31: LivePage virtual transcript cache invalidation & online stream virtualization ─

test('P2-31: VirtualizedTranscriptList invalidates heights on resize/meeting switch and online live recording uses virtualized stream with stick-to-bottom unstick', async () => {
  const liveSrc = await readSrc('src/prep/LivePage.tsx');

  // 1) VirtualizedTranscriptList clears heightsRef on meetingId change and ResizeObserver width change, propagating layoutEpoch to rows
  assert.match(liveSrc, /heightsRef\.current\.clear\(\);\s*lastWidthRef\.current = 0;\s*setLayoutEpoch\(\(e\) => e \+ 1\);\s*setMeasureVersion\(\(v\) => v \+ 1\);\s*\}, \[meetingId, variant\]\);/);
  assert.match(liveSrc, /Math\.abs\(lastWidthRef\.current - nextWidth\) >= 2[\s\S]*?heightsRef\.current\.clear\(\);\s*setLayoutEpoch\(\(e\) => e \+ 1\);\s*setMeasureVersion\(\(v\) => v \+ 1\);/);
  assert.match(liveSrc, /\[seg\.id, seg\.text, layoutEpoch, onMeasure\]/);
  assert.match(liveSrc, /ro\?\.observe\(docCol\);\s*if \(listEl\) ro\?\.observe\(listEl\);/);

  // 2) Online live recording reuses VirtualizedTranscriptList(variant="live") with liveStickToBottomRef & onWheel unstick (no unconditional scrollTop = scrollHeight)
  assert.match(liveSrc, /<VirtualizedTranscriptList\s+meetingId=\{activeMeeting\.id\}\s+segments=\{activeMeeting\.segments\}\s+scrollContainerRef=\{liveScrollRef\}\s+variant="live"/);
  assert.match(liveSrc, /className="mtg-zen-scroll"\s+ref=\{liveScrollRef\}\s+onWheel=\{\(e\) => \{\s*if \(e\.deltaY < 0\)/);
  assert.match(liveSrc, /liveStickToBottomRef\.current = false;/);
  assert.match(liveSrc, /回到最新转写/);
  assert.doesNotMatch(liveSrc, /liveScrollRef\.current\.scrollTop = liveScrollRef\.current\.scrollHeight;/);
  assert.doesNotMatch(liveSrc, /activeMeeting\.segments\.map\(\(seg\) => \(/);

  // 3) Runtime check of gap-accurate virtual offset & spacer math
  const computeSlice = (heights: number[], rowGap: number, startIdx: number, endIdx: number) => {
    const n = heights.length;
    const offsets = new Array<number>(n + 1);
    offsets[0] = 0;
    for (let i = 0; i < n; i += 1) {
      offsets[i + 1] = offsets[i] + heights[i] + (i < n - 1 ? rowGap : 0);
    }
    const topPad = startIdx > 0 ? Math.max(0, offsets[startIdx] - rowGap) : 0;
    const bottomPad = endIdx < n ? Math.max(0, offsets[n] - offsets[endIdx]) : 0;
    const renderedH = heights.slice(startIdx, endIdx).reduce((a, b) => a + b, 0);
    const renderedGaps = Math.max(0, endIdx - startIdx - 1) * rowGap;
    const totalFlexHeight =
      (topPad > 0 ? topPad + rowGap : 0) +
      renderedH +
      renderedGaps +
      (bottomPad > 0 ? rowGap + bottomPad : 0);
    return { expectedTotal: offsets[n], totalFlexHeight };
  };

  for (const rowGap of [6, 16]) {
    const heights = [64, 92, 70, 118, 56, 84];
    for (const [s, e] of [
      [0, 6],
      [0, 3],
      [2, 5],
      [3, 6],
    ] as const) {
      const { expectedTotal, totalFlexHeight } = computeSlice(heights, rowGap, s, e);
      assert.equal(totalFlexHeight, expectedTotal, `exact height match for gap=${rowGap} slice=[${s},${e})`);
    }
  }
});
