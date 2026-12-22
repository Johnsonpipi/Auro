import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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
  fn(exportsObj, stubRequire, modObj);
  return modObj.exports as T;
}

const REACT_STUB = {
  useCallback: <T extends Function>(fn: T) => fn,
  useEffect: () => {},
  useRef: <T>(v: T) => ({ current: v }),
  useState: <T>(v: T | (() => T)) => [typeof v === 'function' ? (v as () => T)() : v, () => {}],
};

// ── P1 #2: Cross-project chat race & failed session creation ─────────────────

test('P1 #2: handleStartChatFromHome blocks cross-project race and preserves draft when wikiNewChatSession fails', async () => {
  let activeWikiId: string | null = 'proj-A';
  let startChatReqSeq = 0;
  const sent: Array<{ wikiId: string; text: string }> = [];
  const errors: string[] = [];

  const switchProject = (nextId: string) => {
    activeWikiId = nextId;
    startChatReqSeq += 1;
  };

  const handleAskInChat = (text: string, expectedWikiId?: string): boolean => {
    const wikiId = expectedWikiId ?? activeWikiId;
    if (!wikiId || activeWikiId !== wikiId) return false;
    sent.push({ wikiId, text });
    return true;
  };

  const makeStarter = (wikiNewChatSession: (id: string) => Promise<void>) => async (text: string): Promise<boolean> => {
    if (!activeWikiId) return false;
    const targetWikiId = activeWikiId;
    const reqSeq = ++startChatReqSeq;
    try {
      await wikiNewChatSession(targetWikiId);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      return false;
    }
    if (activeWikiId !== targetWikiId || reqSeq !== startChatReqSeq) return false;
    return handleAskInChat(text, targetWikiId);
  };

  // 1) Failure in wikiNewChatSession must NOT send prompt and must preserve chatDraft
  let chatDraft = '项目 A 的敏感问题';
  const failStarter = makeStarter(async () => {
    throw new Error('session create failed');
  });
  const okFail = await failStarter(chatDraft);
  if (okFail) chatDraft = '';
  assert.equal(okFail, false);
  assert.equal(sent.length, 0, 'failed session creation must never send the prompt');
  assert.equal(chatDraft, '项目 A 的敏感问题', 'draft must stay preserved on failure');
  assert.deepEqual(errors, ['session create failed']);

  // 2) Switching to Project B mid-flight must NOT leak Project A prompt to Project B
  let releaseCreate!: () => void;
  const raceStarter = makeStarter(
    () =>
      new Promise<void>((resolve) => {
        releaseCreate = resolve;
      }),
  );
  const pendingRace = raceStarter('项目 A 的报价底线');
  switchProject('proj-B');
  releaseCreate();
  const okRace = await pendingRace;
  assert.equal(okRace, false);
  assert.equal(sent.length, 0, 'stale Project A prompt must never land in Project B');

  // 3) Switching A -> B -> A mid-flight must still drop stale request via reqSeq
  switchProject('proj-A');
  const pendingRoundTrip = raceStarter('旧提问');
  switchProject('proj-B');
  switchProject('proj-A');
  releaseCreate();
  assert.equal(await pendingRoundTrip, false);
  assert.equal(sent.length, 0);

  // 4) Normal completion on same project sends prompt and clears draft
  const okStarter = makeStarter(async () => {});
  const okNormal = await okStarter(chatDraft);
  if (okNormal) chatDraft = '';
  assert.equal(okNormal, true);
  assert.equal(chatDraft, '');
  assert.deepEqual(sent, [{ wikiId: 'proj-A', text: '项目 A 的敏感问题' }]);

  // Verify real WikiPage.tsx & ProjectEditorialHome.tsx wiring + preserved test patterns
  const [wikiSrc, homeSrc] = await Promise.all([
    readSrc('src/prep/WikiPage.tsx'),
    readSrc('src/prep/projects/ProjectEditorialHome.tsx'),
  ]);
  assert.match(wikiSrc, /const startChatReqSeqRef = useRef\(0\);/);
  assert.match(wikiSrc, /const targetWikiId = activeWiki\.id;\s*const reqSeq = \+\+startChatReqSeqRef\.current;/);
  assert.match(wikiSrc, /await api\.wikiNewChatSession\(targetWikiId\)[\s\S]*?catch\s*\(err\)\s*\{[\s\S]*?message\.error\(cleanWikiError\(err\)\);\s*return false;/);
  assert.match(wikiSrc, /if\s*\(activeWikiIdRef\.current !== targetWikiId \|\| reqSeq !== startChatReqSeqRef\.current\)\s*\{\s*return false;\s*\}/);
  assert.match(wikiSrc, /return handleAskInChat\(text, targetWikiId\);/);
  // Required existing regression patterns preserved verbatim
  assert.match(wikiSrc, /onConsumePendingPrompt=\{handleConsumePendingPrompt\}/);
  assert.match(wikiSrc, /setPendingChatPrompt\(\{ seq, wikiId, text \}\)/);
  assert.match(wikiSrc, /setPendingChatPrompt\(null\)/);
  assert.match(wikiSrc, /const visibleClusterSuggestions = useMemo\(/);
  assert.match(wikiSrc, /const \[rawPreview, setRawPreview\] = useState/);

  assert.match(homeSrc, /onStartChatWithPrompt\(prompt:\s*string\):\s*Promise<boolean>\s*\|\s*boolean;/);
  assert.match(homeSrc, /const ok = await onStartChatWithPrompt\(trimmed\);\s*if\s*\(ok && projectIdRef\.current === submittedProjectId\)/);
});

// ── P2 #6: Cross-project StudioHub draft & attachment isolation ──────────────

test('P2 #6: StudioHub drafts are isolated per project in statePersist and cleaned up across storage clears', async () => {
  type StatePersistMod = {
    SESSION_KEYS: Record<string, string>;
    STUDIO_HUB_NO_PROJECT_SCOPE: string;
    studioHubDraftKey(wikiId: string | null | undefined): string;
    setStorageForTests(s: StorageLike | null): void;
    resetSessionCacheForTests(): void;
    setSession<T>(key: string, value: T): void;
    getSession<T>(key: string, fallback: T): T;
    hasSession(key: string): boolean;
    clearWikiPersistence(wikiId: string): void;
    clearAllWikisPersistence(): void;
    clearPersistenceForStorageCategory(cat: string): void;
  };

  const mod = await transpileAndLoad<StatePersistMod>('src/prep/statePersist.ts', (id) => {
    if (id === 'react') return REACT_STUB;
    throw new Error(`Unexpected require: ${id}`);
  });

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

  // Verify real wiring in StudioHub.tsx, main.tsx, and WikiPage.tsx
  const [hubSrc, mainSrc, wikiSrc] = await Promise.all([
    readSrc('src/prep/studio/StudioHub.tsx'),
    readSrc('src/prep/main.tsx'),
    readSrc('src/prep/WikiPage.tsx'),
  ]);
  assert.match(hubSrc, /const hubDraftKey = studioHubDraftKey\(selectedWikiId\);/);
  assert.match(hubSrc, /useSessionState<StudioHubDraft>\(\s*hubDraftKey,\s*EMPTY_HUB_DRAFT,/);
  assert.match(hubSrc, /deleteSession\(targetKey \?\? hubDraftKey\)/);
  assert.doesNotMatch(hubSrc, /SESSION_KEYS\.studioHubDraft\b/);

  assert.match(mainSrc, /setSession\(studioHubDraftKey\(projectId\),/);
  assert.doesNotMatch(mainSrc, /SESSION_KEYS\.studioHubDraft\b/);
  assert.match(wikiSrc, /setSession\(studioHubDraftKey\(projectId\),/);
  assert.doesNotMatch(wikiSrc, /SESSION_KEYS\.studioHubDraft\b/);
});

// ── P3 #11: ProjectMemoryRail deep-link to raw source or meeting ─────────────

test('P3 #11: ProjectEditorialSheet deep-links target.sourceId and passes target.meetingId to ProjectMeetingsPane', async () => {
  const [sheetSrc, meetingsSrc, cssSrc] = await Promise.all([
    readSrc('src/prep/projects/ProjectEditorialSheet.tsx'),
    readSrc('src/prep/projects/ProjectMeetingsPane.tsx'),
    readSrc('src/prep/wiki.css'),
  ]);

  // Raw source deep-link: data-raw-id, highlight class, useEffect scrollIntoView
  assert.match(sheetSrc, /if\s*\(target\?\.section !== 'raw' \|\| !target\.sourceId\)/);
  assert.match(sheetSrc, /setHighlightedRawId\(targetSourceId\)/);
  assert.match(sheetSrc, /document\.querySelector\(`\[data-raw-id="\$\{CSS\.escape\(targetSourceId\)\}"\]`\)/);
  assert.match(sheetSrc, /el\.scrollIntoView\(\{\s*behavior:\s*'smooth',\s*block:\s*'center'\s*\}\)/);
  assert.match(sheetSrc, /data-raw-id=\{src\.id\}/);
  assert.match(sheetSrc, /highlightedRawId === src\.id \? 'is-cite-highlight' : ''/);

  // Meeting deep-link: ProjectEditorialSheet passes focusedMeetingId={target.meetingId}
  assert.match(sheetSrc, /target\.section === 'meetings'[\s\S]*?<ProjectMeetingsPane[\s\S]*?focusedMeetingId=\{target\.meetingId\}/);

  // ProjectMeetingsPane auto-expands, highlights, and scrolls focusedMeetingId into view
  assert.match(meetingsSrc, /focusedMeetingId\?:\s*string\s*\|\s*null;/);
  assert.match(meetingsSrc, /if\s*\(!focusedMeetingId\)/);
  assert.match(meetingsSrc, /void expandMeeting\(targetId\);/);
  assert.match(meetingsSrc, /setHighlightedMeetingId\(targetId\);/);
  assert.match(meetingsSrc, /document\.querySelector\(`\[data-meeting-id="\$\{CSS\.escape\(targetId\)\}"\]`\)/);
  assert.match(meetingsSrc, /el\.scrollIntoView\(\{\s*behavior:\s*'smooth',\s*block:\s*'center'\s*\}\)/);
  assert.match(meetingsSrc, /data-meeting-id=\{m\.id\}/);
  assert.match(meetingsSrc, /highlightedMeetingId === m\.id \? 'is-cite-highlight' : ''/);

  // CSS highlight rules exist for both raw rows and meeting cards
  assert.match(cssSrc, /\.wk-raw-row\.is-cite-highlight\s*\{/);
  assert.match(cssSrc, /\.wk-mtg-card\.is-cite-highlight\s*\{/);
});
