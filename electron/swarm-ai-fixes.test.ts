import assert from 'node:assert/strict';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { openAgyAcpSession, withAgyJsonSession } from './agy-cli';
import { resetClaudeCliFlagCacheForTest, runClaudeExecTurn } from './claude-cli';
import { execCliSimple, isProcessGroupAlive } from './cli-runtime';
import { runCodexExecTurn } from './codex-cli';
import {
  GeminiError,
  generateJson as generateGeminiJson,
  listModels as listGeminiModels,
  pingModel as pingGeminiModel,
  resetGeminiJsonCacheCapsForTest,
  uploadFile,
} from './gemini';
import { resetGeminiExplicitCacheForTest } from './gemini-cache';
import { listModels as listLlmModels, LlmError, pingModel as pingLlmModel } from './llm';
import { buildOpenAiMessages } from './llm-agent';
import { isLikelyTruncatedJsonError } from './llm-json';
import { MEETING_SAMPLE_RATE, mixRawPcmFilesToWav } from './meeting-audio';
import { isRetryableMeetingLlmError, withMeetingLlmRetry, type MeetingLlmCaller } from './meeting-processor';
import { MeetingService } from './meeting-service';
import { createMeeting, loadMeeting, saveMeeting } from './meeting-store';
import { mergeProjectProposals } from './project-proposals';
import { loadSettings, updateSettings } from './settings';
import { clearTtsMemoryCache, sniffAudioMimeType, synthesizeScriptSpeech } from './tts-service';
import type {
  DeckSummary,
  MeetingSession,
  MemoryCandidate,
  StudioProjectSummary,
  WikiDetail,
  WikiRawSource,
} from './types';
import { runWikiChatTurn, type WikiChatTurnRunner } from './wiki-chat-agent';
import { compileSourceIntoWiki, extractSourceCitations, type WikiLlmCaller } from './wiki-compiler';
import { WikiService } from './wiki-service';
import {
  appendWikiLog,
  buildWikiRecallBundle,
  createWiki,
  hydrateWikiRecallRawIndex,
  loadWiki,
  loadWikiChatStore,
  readWikiRawFile,
  removeWiki,
  resolveWikiRawFilePath,
  STANCE_MAX_CHARS,
  wikiDir,
  wikiPagePath,
  writeWikiRawFile,
} from './wiki-store';

let tmpRoot = '';
let prevWikiRoot: string | undefined;
let prevMeetingRoot: string | undefined;
let prevSettingsRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-swarm-ai-fixes-'));
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  prevMeetingRoot = process.env.MEETING_TEST_ROOT;
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await mkdir(process.env.WIKI_TEST_ROOT, { recursive: true });
  await mkdir(process.env.MEETING_TEST_ROOT, { recursive: true });
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
});

after(async () => {
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (prevMeetingRoot === undefined) delete process.env.MEETING_TEST_ROOT;
  else process.env.MEETING_TEST_ROOT = prevMeetingRoot;
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function startTempServer(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function writeExecutableScript(name: string, body: string): Promise<string> {
  const filePath = path.join(tmpRoot, name);
  await writeFile(filePath, body, 'utf8');
  await chmod(filePath, 0o755);
  return filePath;
}

function makeCandidate(overrides: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    id: 'cand-1',
    kind: 'fact',
    status: 'pending',
    targetSlug: 'facts-and-metrics',
    title: '初始事实标题',
    content: '日均借书量 1200 例',
    quoteStartMs: 10_000,
    ...overrides,
  };
}

// ── P1-17: MeetingService dual-queue merge preserves committed candidates, edits & bookmarks ──

test('P1-17: runLlmPostProcessing & commitPipelineSession merge latest candidates and bookmarks inside lock', async () => {
  const wikiLlm: WikiLlmCaller = async (_sys, _parts, schema: any) => {
    if (schema?.properties?.pageUpdates) {
      return {
        summary: '入库事实',
        factCount: 1,
        pageUpdates: [
          {
            slug: 'facts-and-metrics',
            markdown: '# 核心数据与事实\n\n- 客户日均借书量 1200 例 [来源: 会议]\n',
          },
        ],
        conflicts: [],
      } as any;
    }
    return { operations: [] } as any;
  };
  const wikiService = new WikiService(wikiLlm);
  await wikiService.init();
  const wiki = await wikiService.create({ name: '并发保护测试项目' });

  let releaseLlm!: () => void;
  let llmEntered!: () => void;
  const llmEnteredPromise = new Promise<void>((r) => {
    llmEntered = r;
  });
  const llmGate = new Promise<void>((r) => {
    releaseLlm = r;
  });

  const slowMeetingLlm: MeetingLlmCaller = async () => {
    llmEntered();
    await llmGate;
    return {
      summary: {
        headline: '新提炼的会议纪要',
        keyPoints: ['新要点 A'],
        decisions: [],
        actionItems: [],
      },
      facts: [
        {
          targetSlug: 'facts-and-metrics',
          title: '新提炼事实',
          content: '新提炼内容',
          quoteSeconds: 20,
          quoteText: '原话',
          conflictExistingClaim: '',
          conflictReason: '',
        },
      ],
      questions: [],
    } as any;
  };

  const svc = new MeetingService({ preload: '', page: 'listen' }, wikiService, slowMeetingLlm);
  await svc.init();

  const created = await createMeeting({
    mode: 'online',
    status: 'ready',
    title: '原始标题',
    projectId: wiki.id,
    startedAt: Date.now() - 60_000,
  });
  created.segments = [
    { id: 'seg-1', speaker: 'other', startMs: 10_000, endMs: 25_000, text: '日均借书量 1200 例，需要两周交付。' },
  ];
  created.bookmarks = [{ id: 'bm-1', atMs: 10_000, note: '初始书签' }];
  created.candidates = [makeCandidate({ id: 'cand-old-1' }), makeCandidate({ id: 'cand-old-2', title: '第二条' })];
  await saveMeeting(created);

  // Start background LLM reprocess in jobQueues
  const reprocessPromise = svc.reprocess(created.id);
  await llmEnteredPromise;

  // Concurrently mutate candidate, commit it to wiki, edit title, and persist a new bookmark on disk
  await svc.updateCandidate(created.id, 'cand-old-1', { title: '用户编辑后的标题' });
  await svc.commitMemories(created.id, { projectId: wiki.id, candidateIds: ['cand-old-1'] });
  await svc.updateMeta(created.id, { title: '用户重命名后的标题' });
  const diskBeforeRelease = (await loadMeeting(created.id))!;
  diskBeforeRelease.bookmarks.push({ id: 'bm-2', atMs: 20_000, note: '并发新增书签' });
  await saveMeeting(diskBeforeRelease);

  // Release LLM post-processing and let commitPipelineSession save
  releaseLlm();
  const finalSession = await reprocessPromise;
  assert.ok(finalSession);
  assert.equal(finalSession.title, '用户重命名后的标题');
  assert.equal(finalSession.bookmarks.length, 2);
  assert.ok(finalSession.bookmarks.some((b) => b.id === 'bm-2' && b.note === '并发新增书签'));

  const preservedCommitted = finalSession.candidates.find((c) => c.id === 'cand-old-1');
  assert.ok(preservedCommitted, 'committed candidate during LLM run must not be lost');
  assert.equal(preservedCommitted.status, 'committed');
  assert.equal(preservedCommitted.committedWikiId, wiki.id);
  assert.ok(preservedCommitted.committedAt);
  assert.equal(preservedCommitted.title, '用户编辑后的标题');
  assert.ok(
    finalSession.candidates.some((c) => c.title === '新提炼事实' && c.status === 'pending'),
    'newly extracted candidate must coexist with preserved committed candidate',
  );

  // Also test non-replacement commitPipelineSession path directly
  const staleCopy = structuredClone(created);
  staleCopy.status = 'ready';
  staleCopy.candidates = [makeCandidate({ id: 'cand-old-1', status: 'pending', title: '过期标题' })];
  staleCopy.bookmarks = [{ id: 'bm-1', atMs: 10_000, note: '初始书签' }];
  const merged = await (svc as any).commitPipelineSession(staleCopy);
  const afterDirectMerge = merged.candidates.find((c: MemoryCandidate) => c.id === 'cand-old-1');
  assert.equal(afterDirectMerge?.status, 'committed');
  assert.equal(afterDirectMerge?.title, '用户编辑后的标题');
  assert.ok(merged.bookmarks.some((b: { id: string }) => b.id === 'bm-2'));
});

// ── P1-18: wiki-compiler multi-source citations & pre-clamp citation check ──

test('P1-18: extractSourceCitations splits multi-source labels & strips quotes; compileSourceIntoWiki checks before clampStance', async () => {
  const cites = extractSourceCitations(
    '核心数据 [来源: 《产品白皮书.pdf》、"会议纪要 2026" / 架构文档; 补充说明 | 招标书]',
  );
  assert.deepEqual(
    [...cites].sort(),
    ['产品白皮书.pdf', '会议纪要 2026', '架构文档', '补充说明', '招标书'].sort(),
  );

  const wiki = await createWiki({ name: '来源校验测试' });
  const stancePage = wiki.pages.find((p) => p.slug === 'stance-and-redlines')!;
  stancePage.markdown =
    '# 立场与底线红线\n\n- 私有化部署数据不出校，支持信创环境适配与国产化数据库部署 [来源: 架构白皮书.pdf]\n- 商务报价严守底线不可松口，标准交付周期四周 [来源: 商务红线.docx]\n';

  // Case A: LLM keeps both citations (merging into multi-source with quotes) AND total text > STANCE_MAX_CHARS
  // so clampStance truncates the tail containing the citations. Must SUCCEED (checked on rawMarkdown).
  const longFiller = '详细立场与合规条款补充说明，确保方案交付与客户验收口径完全对齐。'.repeat(95);
  assert.ok(longFiller.length > STANCE_MAX_CHARS);
  const llmClampedOk: WikiLlmCaller = async () =>
    ({
      summary: '新增条款',
      factCount: 2,
      pageUpdates: [
        {
          slug: 'stance-and-redlines',
          markdown: `# 立场与底线红线\n\n${longFiller}\n\n- 原有要求汇总 [来源: 《架构白皮书.pdf》、"商务红线.docx" / 新增资料.pdf]`,
        },
      ],
      conflicts: [],
    }) as any;

  const okRes = await compileSourceIntoWiki(wiki, '新增资料.pdf', '补充合规要求', llmClampedOk);
  assert.deepEqual(okRes.updatedSlugs, ['stance-and-redlines']);
  const updatedStance = wiki.pages.find((p) => p.slug === 'stance-and-redlines')!.markdown;
  assert.ok(updatedStance.length <= STANCE_MAX_CHARS + 10);

  // Case B: LLM genuinely drops an existing citation on facts-and-metrics -> still rejected!
  const factsPage = wiki.pages.find((p) => p.slug === 'facts-and-metrics')!;
  factsPage.markdown =
    '# 核心数据与事实\n\n- 客户日均 图书 借书量 1200 例，覆盖示范学校 28 家核心部门与图书馆工作站 [来源: 调研报告.pdf]\n- 系统平均响应延迟低于 200ms，稳定性达到 99.95% 可用性 [来源: 压测记录.md]\n';
  const llmMissingCitation: WikiLlmCaller = async () =>
    ({
      summary: '改写',
      factCount: 1,
      pageUpdates: [
        {
          slug: 'facts-and-metrics',
          markdown:
            '# 核心数据与事实\n\n- 客户日均 图书 借书量 1200 例，覆盖示范学校 28 家核心部门与图书馆工作站 [来源: 调研报告.pdf]\n- 系统平均响应延迟低于 200ms，稳定性达到 99.95% 可用性，新增一条补充事实 [来源: 新文件.md]\n',
        },
      ],
      conflicts: [],
    }) as any;

  await assert.rejects(
    () => compileSourceIntoWiki(wiki, '新文件.md', '新内容', llmMissingCitation),
    /遗漏了页面.*压测记录\.md/,
  );
});

// ── P1-19: Gemini empty key rejection & multi-profile key isolation ──

test('P1-19: gemini listModels/pingModel reject empty keys and llm.ts isolates empty Gemini profile from global key', async () => {
  await assert.rejects(
    () => listGeminiModels(''),
    (err: unknown) => err instanceof GeminiError && err.status === 0,
  );
  await assert.rejects(
    () => listGeminiModels('   '),
    (err: unknown) => err instanceof GeminiError && err.status === 0,
  );
  await assert.rejects(
    () => pingGeminiModel('gemini-2.5-flash', ''),
    (err: unknown) => err instanceof GeminiError && err.status === 0,
  );

  // Configure global Gemini key + a second Gemini profile with empty key
  await loadSettings();
  await updateSettings({
    apiKey: 'fixture-g-GLOBAL-SECRET-KEY',
    upsertLlmProfile: {
      id: 'prof-gemini-global',
      name: 'Global Gemini',
      provider: 'gemini',
      baseUrl: '',
      model: 'gemini-2.5-flash',
      apiKey: 'fixture-g-GLOBAL-SECRET-KEY',
    },
    activeLlmProfileId: 'prof-gemini-global',
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-gemini-empty',
      name: 'Empty Gemini Profile',
      provider: 'gemini',
      baseUrl: '',
      model: 'gemini-2.5-flash',
      apiKey: '',
    },
  });

  // Must fail immediately with GeminiError(0) instead of falling back to global fixture-g-GLOBAL-SECRET-KEY
  await assert.rejects(
    () => listLlmModels({ profileId: 'prof-gemini-empty' }),
    (err: unknown) => err instanceof GeminiError && err.status === 0,
  );
  await assert.rejects(
    () => pingLlmModel('gemini-2.5-flash', { profileId: 'prof-gemini-empty' }),
    (err: unknown) => err instanceof GeminiError && err.status === 0,
  );
});

// ── P1-20: execCliSimple process-group timeout & openAgyAcpSession signal/process-group reaping ──

test('P1-20: execCliSimple actively rejects on timeout and kills detached descendant holding stdout', async () => {
  const pidFile = path.join(tmpRoot, 'exec-simple-child.pid');
  const script = await writeExecutableScript(
    'mock-exec-hang.sh',
    `#!/bin/sh
sleep 30 &
echo $! > "${pidFile}"
wait
`,
  );

  const started = Date.now();
  await assert.rejects(() => execCliSimple(script, [], 250), /超时/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `execCliSimple should reject quickly on timeout, took ${elapsed}ms`);

  // Give SIGTERM/SIGKILL a brief moment to settle, then verify descendant is dead
  await new Promise((r) => setTimeout(r, 250));
  if (existsSync(pidFile)) {
    const childPid = Number((await readFile(pidFile, 'utf8')).trim());
    if (Number.isInteger(childPid) && childPid > 0) {
      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `descendant pid ${childPid} should be terminated`);
    }
  }
});

test('P1-20: openAgyAcpSession keeps session-level signal active post-handshake and reaps process-group worker after early leader exit', async () => {
  // Part A: session-level params.signal aborts active runPrompt post-handshake
  const mockAcpSignalBin = await writeExecutableScript(
    'mock-agy-acp-signal.mjs',
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-sig-1' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    // Stay pending until aborted by session-level signal
  } else if (msg.method === 'session/close') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`,
  );

  const sessionCtrl = new AbortController();
  const session = await openAgyAcpSession({
    agyBin: mockAcpSignalBin,
    systemPrompt: '',
    mcpUrl: 'http://127.0.0.1:9999/mcp',
    toolNames: [],
    signal: sessionCtrl.signal,
    persistSession: false,
  });
  try {
    const promptPromise = session.runPrompt({ prompt: 'hello', timeoutMs: 10_000 });
    setTimeout(() => sessionCtrl.abort(), 80);
    await assert.rejects(
      () => promptPromise,
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
  } finally {
    await session.close();
  }

  // Part B: leader spawns worker in same process group, then leader exits early -> close() must still reap worker!
  const workerPidFile = path.join(tmpRoot, 'acp-worker.pid');
  const mockAcpOrphanBin = await writeExecutableScript(
    'mock-agy-acp-orphan.mjs',
    `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
  stdio: 'ignore',
  detached: false,
});
writeFileSync(${JSON.stringify(workerPidFile)}, String(worker.pid));
worker.unref();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-orphan-1' } }) + '\\n');
    // Leader exits right after handshake while worker stays alive in process group!
    setTimeout(() => process.exit(0), 40);
  }
});
`,
  );

  const orphanSession = await openAgyAcpSession({
    agyBin: mockAcpOrphanBin,
    systemPrompt: '',
    mcpUrl: 'http://127.0.0.1:9999/mcp',
    toolNames: [],
    persistSession: false,
  });
  // Wait for leader to exit while worker stays alive
  await new Promise((r) => setTimeout(r, 140));
  const workerPid = Number((await readFile(workerPidFile, 'utf8')).trim());
  assert.ok(Number.isInteger(workerPid) && workerPid > 0);
  let workerAliveBeforeClose = false;
  try {
    process.kill(workerPid, 0);
    workerAliveBeforeClose = true;
  } catch {
    workerAliveBeforeClose = false;
  }
  assert.equal(workerAliveBeforeClose, true, 'worker should still be alive after leader exited early');

  await orphanSession.close();
  // Wait for SIGTERM/SIGKILL grace
  let workerAliveAfterClose = true;
  for (let i = 0; i < 25; i++) {
    try {
      process.kill(workerPid, 0);
      await new Promise((r) => setTimeout(r, 80));
    } catch {
      workerAliveAfterClose = false;
      break;
    }
  }
  assert.equal(workerAliveAfterClose, false, `worker pid ${workerPid} must be reaped when close() runs after leader exit`);
  assert.equal(isProcessGroupAlive(workerPid), false);
});

// ── P1-21: Codex CLI exit 0 + turn.failed triggers error & isResumeError ──

test('P1-21: runCodexExecTurn rejects on turn.failed with exit code 0 and preserves isResumeError', async () => {
  const mockCodexFailBin = await writeExecutableScript(
    'mock-codex-turn-failed.mjs',
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th_old' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'thread not found: th_old' } }) + '\\n');
  process.exit(0);
});
`,
  );

  await assert.rejects(
    () =>
      runCodexExecTurn({
        cliBin: mockCodexFailBin,
        prompt: 'hello',
        resumeThreadId: 'th_old',
        mcpUrl: 'http://127.0.0.1:9999/mcp',
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /thread not found/);
      assert.equal((err as { isResumeError?: boolean }).isResumeError, true);
      return true;
    },
  );

  // Transient error followed by turn.completed should still succeed
  const mockCodexRecoverBin = await writeExecutableScript(
    'mock-codex-recover.mjs',
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/3' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '恢复成功' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
  process.exit(0);
});
`,
  );

  const recovered = await runCodexExecTurn({
    cliBin: mockCodexRecoverBin,
    prompt: 'hello',
    mcpUrl: 'http://127.0.0.1:9999/mcp',
  });
  assert.equal(recovered.text, '恢复成功');
});

// ── P1-22: 4-hour track alignment padding & skipFinalize failedRanges + originShiftMs durationMs ──

test('P1-22: mixRawPcmFilesToWav aligns tracks > 2 minutes apart (up to 4h)', async () => {
  const micPath = path.join(tmpRoot, 'align-mic.pcm');
  const remPath = path.join(tmpRoot, 'align-remote.pcm');
  const outWav = path.join(tmpRoot, 'align-out.wav');

  // 0.1s (1600 samples = 3200 bytes) per track
  const trackBuf = Buffer.alloc(1600 * 2);
  trackBuf.writeInt16LE(1000, 0);
  await writeFile(micPath, trackBuf);
  await writeFile(remPath, trackBuf);

  const t0 = 1_700_000_000_000;
  // Remote track starts 3 minutes (180_000 ms) after mic (> old 120_000 ms cap!)
  const info = await mixRawPcmFilesToWav({
    micPath,
    remotePath: remPath,
    micStartMs: t0,
    remoteStartMs: t0 + 180_000,
    outWavPath: outWav,
    sampleRate: MEETING_SAMPLE_RATE,
  });
  assert.ok(info);
  assert.ok(
    info.durationMs >= 180_050 && info.durationMs <= 180_200,
    `expected ~180100ms duration, got ${info.durationMs}ms`,
  );
});

test('P1-22: stopRecording({ skipFinalize: true }) preserves inFlightMeta/queuedClips in failedRanges and calibrates durationMs by originShiftMs', async () => {
  const wikiService = new WikiService();
  await wikiService.init();
  const svc = new MeetingService({ preload: '', page: 'listen' }, wikiService);
  await svc.init();

  const startedAt = Date.now() - 20_000;
  const session = await createMeeting({
    mode: 'online',
    status: 'recording',
    title: '退出保护测试',
    startedAt,
  });
  session.segments = [{ id: 's1', speaker: 'self', startMs: 6_000, endMs: 9_000, text: '已转写片段' }];
  await saveMeeting(session);

  const fakeTask = new Promise<void>(() => {});
  const inFlightMeta = new Map([[fakeTask, { startMs: 10_000, endMs: 14_000, channel: 'remote' as const }]]);
  const queuedClips = [
    {
      channel: 'mic' as const,
      clip: { pcm: Buffer.alloc(0), sampleRate: 16000, startedAt: startedAt + 14_000, endedAt: startedAt + 18_000 },
      startMs: 14_000,
      endMs: 18_000,
      slideAtClip: null,
    },
  ];

  // Inject active recording runtime with 5s permission delay (originShiftMs = 5000ms)
  const svcAny = svc as any;
  svcAny.recording = {
    meetingId: session.id,
    mode: 'online',
    startedAt,
    micSpeaking: false,
    remoteSpeaking: false,
    pendingClips: 2,
    slideIndex: null,
    deckName: null,
    error: null,
  };
  svcAny.recordingSession = session;
  svcAny.recordingRuntime = {
    session,
    abortController: new AbortController(),
    inFlightClips: new Set([fakeTask]),
    inFlightMeta,
    queuedClips,
    heardClips: [],
    lastTranscriptText: '',
    hotwordCache: null,
  };
  const dummyMicPath = path.join(tmpRoot, 'dummy-mic.pcm');
  svcAny.micWriter = {
    channel: 'mic',
    stream: createWriteStream(dummyMicPath),
    path: dummyMicPath,
    firstChunkAt: startedAt + 5_000,
    bytesWritten: 32_000,
    failed: false,
    errorMessage: null,
  };

  const stopped = await svc.stopRecording({ skipFinalize: true });
  assert.ok(stopped);
  assert.equal(stopped.recoveredPcm, true);
  assert.ok(stopped.failedRanges && stopped.failedRanges.length >= 2, 'inFlight and queued clips must be saved to failedRanges');
  // Timestamps shifted by 5s originShiftMs: 10000->5000, 14000->9000
  assert.ok(stopped.failedRanges.some((r) => r.startMs === 5_000 && r.endMs === 9_000));
  assert.ok(stopped.failedRanges.some((r) => r.startMs === 9_000 && r.endMs === 13_000));
  // Duration must deduct the 5s originShiftMs (~15s, definitely < 18s!)
  assert.ok(stopped.durationMs >= 13_000 && stopped.durationMs < 18_000, `expected calibrated ~15s, got ${stopped.durationMs}`);
  assert.match(stopped.error ?? '', /补转失败时段/);
});

// ── P1-23: MeetingService.refreshList & commitSession filter deletedIds ──

test('P1-23: refreshList and commitSession never resurrect meetings marked in deletedIds', async () => {
  const wikiService = new WikiService();
  await wikiService.init();
  const svc = new MeetingService({ preload: '', page: 'listen' }, wikiService);
  await svc.init();

  const m = await createMeeting({ mode: 'offline', status: 'ready', title: '待删会议', startedAt: Date.now() });
  const svcAny = svc as any;
  svcAny.deletedIds.add(m.id);

  // refreshList must filter out deletedIds even if file still exists on disk (e.g. trashItem in flight)
  await svcAny.refreshList();
  assert.equal(svc.state().meetings.some((item) => item.id === m.id), false);

  // commitSession must short-circuit without re-writing disk or re-adding to meetings
  const updated = { ...m, title: '幽灵复活标题' };
  await svcAny.commitSession(updated);
  assert.equal(svc.state().meetings.some((item) => item.id === m.id), false);
  const disk = await loadMeeting(m.id);
  assert.equal(disk?.title, '待删会议', 'commitSession must not overwrite disk for deletedIds');
});

// ── P2-13: buildOpenAiMessages never emits empty content: [] when vision disabled + pinTail ──

test('P2-13: buildOpenAiMessages falls back to text block instead of empty content array when allowVision=false and pinTail=true', () => {
  const wire = buildOpenAiMessages(
    '系统提示',
    [
      { role: 'user', text: '第一轮对话' },
      { role: 'assistant', text: '收到', toolCalls: [] },
      {
        role: 'user',
        text: '',
        images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      },
    ],
    false,
    { cacheControl: true },
  );
  const userMsgs = wire.filter((m) => m.role === 'user');
  const tailUserMsg = userMsgs[userMsgs.length - 1];
  assert.ok(tailUserMsg);
  assert.ok(Array.isArray(tailUserMsg.content), 'pinTail produces content block array');
  assert.equal((tailUserMsg.content as unknown[]).length, 1);
  assert.deepEqual((tailUserMsg.content as Record<string, unknown>[])[0], {
    type: 'text',
    text: '请继续',
    cache_control: { type: 'ephemeral' },
  });
});

// ── P2-14 & Opt-1: gemini uploadFile timeouts/zero-copy, parsed<T> (#11 guardrail!), FATAL_400_RE, llm listModels 429/5xx ──

test('P2-14: gemini uploadFile enforces timeouts on step 1 & step 2 and sends exact bytes via zero-copy view', async () => {
  const samplePath = path.join(tmpRoot, 'upload-sample.bin');
  const payload = Buffer.from('PDF-MOCK-CONTENT-1234567890');
  await writeFile(samplePath, payload);

  const keepAliveHangingFetch = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 5000);
      init?.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(keepAlive);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
    });

  // Step 1 timeout
  await assert.rejects(
    () =>
      uploadFile(samplePath, 'application/pdf', 'sample.pdf', {
        apiKey: 'AIza-test',
        startTimeoutMs: 60,
        fetchImpl: ((_url: unknown, init?: RequestInit) => keepAliveHangingFetch(init)) as typeof fetch,
      }),
    (err: unknown) => err instanceof GeminiError && /超时/.test(err.message),
  );

  // Step 2 timeout
  let step = 0;
  await assert.rejects(
    () =>
      uploadFile(samplePath, 'application/pdf', 'sample.pdf', {
        apiKey: 'AIza-test',
        uploadTimeoutMs: 60,
        fetchImpl: ((_url: unknown, init?: RequestInit) => {
          step += 1;
          if (step === 1) {
            return Promise.resolve(
              new Response('', { status: 200, headers: { 'x-goog-upload-url': 'https://example.test/upload/1' } }),
            );
          }
          return keepAliveHangingFetch(init);
        }) as typeof fetch,
      }),
    (err: unknown) => err instanceof GeminiError && /超时/.test(err.message),
  );

  // Happy path verifies Uint8Array body matches exact bytes
  let receivedBody: Uint8Array | null = null;
  let callIdx = 0;
  const uri = await uploadFile(samplePath, 'application/pdf', 'sample.pdf', {
    apiKey: 'AIza-test',
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Response('', { status: 200, headers: { 'x-goog-upload-url': 'https://example.test/upload/ok' } });
      }
      assert.ok(init?.body instanceof Uint8Array);
      receivedBody = init.body;
      return new Response(JSON.stringify({ file: { name: 'files/abc', uri: 'https://gemini/files/abc', state: 'ACTIVE' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });
  assert.equal(uri, 'https://gemini/files/abc');
  assert.ok(receivedBody);
  assert.deepEqual(Buffer.from(receivedBody), payload);
});

test('P2-14 (#11 guardrail) & Opt-1: gemini parsed<T> parses fenced JSON, preserves GeminiError(502)+partialText on truncation, and fast-fails fatal 400s', async () => {
  resetGeminiJsonCacheCapsForTest();
  resetGeminiExplicitCacheForTest();

  const schema = { type: 'OBJECT', properties: { answer: { type: 'STRING' } }, required: ['answer'] };

  // 1) Fenced JSON succeeds via parseModelJson
  const fencedBody = JSON.stringify({
    candidates: [{ content: { parts: [{ text: '```json\n{"answer":"ok-fenced"}\n```' }] }, finishReason: 'STOP' }],
  });
  const fencedRes = await generateGeminiJson<{ answer: string }>(
    'gemini-2.5-flash',
    'sys',
    [{ text: 'hi' }],
    schema,
    {
      fast: true,
      apiKey: 'AIza-test',
      fetchImpl: (async () =>
        new Response(`data: ${fencedBody}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch,
    },
  );
  assert.equal(fencedRes.answer, 'ok-fenced');

  // 2) Truncated invalid JSON MUST throw GeminiError(502) with partialText intact (card-generator rescue contract!)
  const truncatedRaw = '{"slides":[{"title":"被截断';
  const truncBody = JSON.stringify({
    candidates: [{ content: { parts: [{ text: truncatedRaw }] }, finishReason: 'MAX_TOKENS' }],
  });
  await assert.rejects(
    () =>
      generateGeminiJson('gemini-2.5-flash', 'sys', [{ text: 'hi' }], schema, {
        fast: true,
        apiKey: 'AIza-test',
        fetchImpl: (async () =>
          new Response(`data: ${truncBody}\n\n`, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })) as typeof fetch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof GeminiError, 'must be GeminiError');
      assert.equal(err.status, 502, 'must preserve HTTP 502 for withRetry');
      assert.equal((err as { partialText?: string }).partialText, truncatedRaw, 'must preserve partialText for truncation rescue');
      assert.equal(isLikelyTruncatedJsonError(err), true);
      return true;
    },
  );

  // 3) Opt-1: Fatal HTTP 400 (API_KEY_INVALID / over-context) fails fast in 1 request without tool-JSON -> responseSchema retry
  let generateCalls = 0;
  await assert.rejects(
    () =>
      generateGeminiJson('gemini-2.5-pro', 'sys', [{ text: 'hi' }], schema, {
        fast: false,
        apiKey: 'AIza-bad',
        fetchImpl: (async (url: unknown) => {
          if (/generateContent/i.test(String(url))) generateCalls += 1;
          return new Response(
            JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key. (API_KEY_INVALID)' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      }),
    (err: unknown) => err instanceof GeminiError && err.status === 400,
  );
  assert.equal(generateCalls, 1, 'fatal 400 must not fall back to responseSchema');
});

test('P2-14: llm.listModels throws LlmError on 429 and 5xx instead of silently returning []', async () => {
  let mode: 429 | 503 | 404 = 429;
  const srv = await startTempServer((_req, res) => {
    res.writeHead(mode, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `status-${mode}` } }));
  });
  try {
    mode = 429;
    await assert.rejects(
      () => listLlmModels({ provider: 'openai', baseUrl: srv.url, apiKey: 'sk-test' }),
      (err: unknown) => err instanceof LlmError && err.status === 429,
    );
    mode = 503;
    await assert.rejects(
      () => listLlmModels({ provider: 'openai', baseUrl: srv.url, apiKey: 'sk-test' }),
      (err: unknown) => err instanceof LlmError && err.status === 503,
    );
    // 404 on gateways omitting /models still degrades gracefully
    mode = 404;
    const empty = await listLlmModels({ provider: 'openai', baseUrl: srv.url, apiKey: '' });
    assert.deepEqual(empty, []);
  } finally {
    await srv.close();
  }
});

// ── P2-15: read_raw_source query pagination, inline image persistence on regenerate, ensureBundle fingerprint & openSeq ──

test('P2-15: read_raw_source keeps query BM25 filtering consistent when paginating offset > 0', async () => {
  const wiki = await createWiki({ name: '分页检索测试' });
  // Build a > 6000 char raw source where matching query passages appear in middle/end and total > 4000
  const noiseBlock = '无关背景填充段落：今天天气很好讨论常规行政办公与茶歇安排。'.repeat(80);
  const matchA = '核心关键字ALPHA_QUANTUM_SPEC：第一段详细参数指标说明。' + '指标数据展开说明。'.repeat(60);
  const matchB = '核心关键字ALPHA_QUANTUM_SPEC：第二段详细架构部署说明。' + '架构细节展开说明。'.repeat(60);
  const rawContent = `${noiseBlock}\n\n${matchA}\n\n${noiseBlock}\n\n${matchB}\n\n${noiseBlock}`;
  const relPath = await writeWikiRawFile(wiki.id, 'docs', 'spec.md', rawContent);
  wiki.rawSources.push({
    id: 'raw-page-1',
    kind: 'doc',
    name: 'spec.md',
    relPath,
    chars: rawContent.length,
    summary: '规格文档',
    addedAt: new Date().toISOString(),
  });

  // Use antigravity-cli? No — use a local mock OpenAI chat completions server that calls read_raw_source twice:
  // First with query + offset=0, then with SAME query + offset=nextOffset!
  // Wait: DEFAULT_RAW_SOURCE_MAX_CHARS is 9000, so make matched passages exceed 9000? Even simpler:
  // Let's make 6 matching passages of ~550 chars each (~3400 chars) and test offset=500 with same query!
  const toolOutputs: Array<Record<string, unknown>> = [];
  let round = 0;
  const srv = await startTempServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role?: string; content?: string }>;
      };
      const toolMsgs = (body.messages ?? []).filter((m) => m.role === 'tool');
      if (toolMsgs.length > toolOutputs.length) {
        toolOutputs.push(JSON.parse(toolMsgs[toolMsgs.length - 1].content || '{}'));
      }
      round += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const writeSse = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (round === 1) {
        writeSse({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'read_raw_source',
                      arguments: JSON.stringify({ sourceId: 'raw-page-1', query: 'ALPHA_QUANTUM_SPEC', offset: 0 }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
      } else if (round === 2) {
        writeSse({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_2',
                    type: 'function',
                    function: {
                      name: 'read_raw_source',
                      arguments: JSON.stringify({ sourceId: 'raw-page-1', query: 'ALPHA_QUANTUM_SPEC', offset: 120 }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
      } else {
        writeSse({ choices: [{ delta: { content: '读取完成' }, finish_reason: 'stop' }] });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  try {
    await loadSettings();
    await updateSettings({
      llm: {
        provider: 'openai',
        baseUrl: srv.url,
        model: 'mock-model',
        apiKey: 'sk-mock',
      },
      activeLlmProfileId: '',
    });

    const bundle = buildWikiRecallBundle(wiki);
    await runWikiChatTurn({
      wiki,
      bundle,
      sessionId: 'sess-1',
      history: [],
      userPrompt: '查询 ALPHA_QUANTUM_SPEC',
      scope: { wiki: true, raw: true, qa: true },
      strictGrounding: false,
      modelSelection: { engine: 'builtin' },
      onUpdate: () => {},
    });

    assert.equal(toolOutputs.length, 2);
    const out1 = toolOutputs[0];
    const out2 = toolOutputs[1];
    // Both calls MUST operate on the exact same BM25-filtered text (same totalChars, NOT falling back to rawContent.length!)
    assert.equal(out1.totalChars, out2.totalChars, 'offset > 0 with query must paginate the same filtered text');
    assert.ok(Number(out1.totalChars) < rawContent.length, 'filtered text should be shorter than full raw doc');
    const unwrapRaw = (wrapped: string): string => {
      const m = /^<untrusted_document\b[^>]*>\n([\s\S]*)\n<\/untrusted_document>$/.exec(wrapped);
      assert.ok(m, 'read_raw_source content must be isolated inside <untrusted_document>');
      return m[1];
    };
    assert.equal(
      unwrapRaw(String(out1.content)).slice(120, 220),
      unwrapRaw(String(out2.content)).slice(0, 100),
      'offset=120 slice must align exactly with offset=0 filtered text',
    );
  } finally {
    await srv.close();
  }
});

test('P2-15: WikiService persists inline pasted images for regenerate, refreshes ensureBundle on external page edit, and guards openSeq in commit', async () => {
  const seenImagesPerTurn: Array<Array<{ mimeType: string; data: string }>> = [];
  const runner: WikiChatTurnRunner = async (_sys, messages) => {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    seenImagesPerTurn.push(lastUser && lastUser.role === 'user' ? (lastUser.images ?? []) : []);
    return {
      thinking: '',
      text: `回复 #${seenImagesPerTurn.length}`,
      toolCalls: [],
    };
  };

  const svc = new WikiService(undefined, runner);
  await svc.init();
  const wiki = await svc.create({ name: '截图重生成与缓存指纹测试' });

  // 1x1 valid PNG dataUrl (clipboard paste has no `path`)
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const dataUrl = `data:image/png;base64,${pngB64}`;

  await svc.chat({
    wikiId: wiki.id,
    prompt: '请看这张粘贴的架构截图',
    attachments: [{ id: 'att-img-1', kind: 'image', name: 'clipboard.png', dataUrl }],
  });

  const store = await loadWikiChatStore(wiki.id);
  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)!;
  const savedUserMsg = activeSession.messages.find((m) => m.role === 'user')!;
  const savedAsstMsg = activeSession.messages.find((m) => m.role === 'assistant')!;
  assert.ok(savedUserMsg.attachments?.[0]?.path, 'pasted inline image must be persisted to a local file path');
  assert.ok(existsSync(savedUserMsg.attachments![0].path!), 'persisted image file must exist on disk');
  assert.equal(savedUserMsg.attachments![0].dataUrl, undefined, 'dataUrl itself is not bloated into chat-sessions.json');

  // Regenerate (truncate from assistant message, empty attachments array!)
  await svc.chat({
    wikiId: wiki.id,
    sessionId: activeSession.id,
    prompt: '请看这张粘贴的架构截图',
    truncateFromMessageId: savedAsstMsg.id,
    attachments: [],
  });
  assert.equal(seenImagesPerTurn.length, 2);
  assert.equal(seenImagesPerTurn[0].length, 1);
  assert.equal(seenImagesPerTurn[1].length, 1, 'regenerate must re-load persisted inline image bytes');
  assert.equal(seenImagesPerTurn[1][0].mimeType, 'image/png');
  assert.equal(seenImagesPerTurn[1][0].data, pngB64);

  // External edit to pages/facts-and-metrics.md without changing wiki.json updatedAt
  const b1 = await svc.ensureBundle(wiki.id);
  assert.ok(b1);
  const extMarker = '外部编辑器新增的专属验证标记_EXT_9911';
  await writeFile(wikiPagePath(wiki.id, 'facts-and-metrics'), `# 核心数据与事实\n\n- ${extMarker}\n`, 'utf8');
  const b2 = await svc.ensureBundle(wiki.id);
  assert.ok(b2);
  assert.notEqual(b2.contentFingerprint, b1.contentFingerprint);
  assert.match(b2.pageBySlug.get('facts-and-metrics')?.markdown ?? '', new RegExp(extMarker));

  // commit() increments openSeq
  const seqBefore = (svc as any).openSeq as number;
  await svc.updateMeta(wiki.id, { description: '新简介' });
  const seqAfter = (svc as any).openSeq as number;
  assert.ok(seqAfter > seqBefore, 'WikiService.commit must increment openSeq when updating activeWiki');
});

// ── P2-16: claude-cli onThinkingDone called once; agy-cli session.alive flips false immediately on timeout ──

test('P2-16: runClaudeExecTurn invokes onThinkingDone once per thinking block (not per text_delta)', async () => {
  resetClaudeCliFlagCacheForTest();
  const mockClaudeBin = await writeExecutableScript(
    'mock-claude-thinking.mjs',
    `#!/usr/bin/env node
if (process.argv.includes('--help')) {
  process.stdout.write('--verbose --include-partial-messages --output-format --strict-mcp-config --mcp-config --effort --model --resume --system-prompt --disallowedTools\\n');
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('end', () => {
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  emit({ type: 'system', subtype: 'init', session_id: 'cs-1' });
  emit({ type: 'stream_event', event: { type: 'message_start' } });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '思' } } });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '考中' } } });
  for (const ch of ['第', '一', '段', '正', '文']) {
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ch } } });
  }
  emit({
    type: 'assistant',
    message: {
      content: [
        { type: 'thinking', thinking: '思考中' },
        { type: 'text', text: '第一段正文' },
      ],
    },
  });
  emit({ type: 'result', subtype: 'success', session_id: 'cs-1', result: '第一段正文' });
  process.exit(0);
});
`,
  );

  let thinkingDoneCalls = 0;
  let thinkingText = '';
  let bodyText = '';
  const res = await runClaudeExecTurn({
    claudeBin: mockClaudeBin,
    systemPrompt: '',
    prompt: 'hi',
    mcpUrl: 'http://127.0.0.1:9999/mcp',
    toolNames: [],
    onThinkingDelta: (d) => {
      thinkingText += d;
    },
    onThinkingDone: () => {
      thinkingDoneCalls += 1;
    },
    onTextDelta: (d) => {
      bodyText += d;
    },
  });
  assert.equal(thinkingText, '思考中');
  assert.equal(bodyText, '第一段正文');
  assert.equal(res.text, '第一段正文');
  assert.equal(thinkingDoneCalls, 1, 'onThinkingDone must fire exactly once');
});

test('P2-16: AgyJsonSession.alive immediately returns false upon turn timeout', async () => {
  const mockAgyTimeoutBin = await writeExecutableScript(
    'mock-agy-json-timeout.mjs',
    `#!/usr/bin/env node
// Ignore SIGTERM briefly so child stays alive across the exact tick when timeout rejects
process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 200); });
process.stdin.resume();
`,
  );

  await withAgyJsonSession(
    { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    { agyBin: mockAgyTimeoutBin, minGapMs: 0 },
    async (session) => {
      assert.equal(session.alive, true);
      await assert.rejects(() => session.sendTurn('hang forever', { timeoutMs: 120 }), /超时/);
      // Immediately upon rejection — BEFORE SIGTERM exit event arrives — session.alive MUST already be false!
      assert.equal(session.alive, false, 'session.alive must immediately become false after timeout termination');
      await assert.rejects(() => session.sendTurn('second turn'), /会话已关闭/);
    },
  );
});

// ── P2-17: TTS Qwen download cap + magic-byte MIME, OpenAI >3800 chunking, mergeProjectProposals ──

test('P2-17: TTS sniffs magic-byte MIME, enforces 32MB download cap, and chunks OpenAI TTS > 3800 chars', async () => {
  clearTtsMemoryCache();

  // Direct MIME sniffing checks
  const fakeMp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(128, 0x11)]);
  const fakeWav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(128)]);
  assert.equal(sniffAudioMimeType(fakeMp3, 'application/octet-stream'), 'audio/mpeg');
  assert.equal(sniffAudioMimeType(fakeWav, 'binary/octet-stream'), 'audio/wav');

  // Qwen audio.url returning application/octet-stream with MP3 magic bytes -> audio/mpeg
  const qwenRes = await synthesizeScriptSpeech(
    {
      text: '测试百炼流式音频魔数识别。',
      provider: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'qwen3-tts-flash',
      voice: 'Cherry',
      apiKey: 'sk-qwen-test',
    },
    {
      skipCache: true,
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('multimodal-generation')) {
          return new Response(JSON.stringify({ output: { audio: { url: 'https://oss.example.test/out.bin' } } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(fakeMp3, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }) as typeof fetch,
    },
  );
  assert.equal(qwenRes.mimeType, 'audio/mpeg');

  // Qwen audio.url > 32 MB rejected via Content-Length
  await assert.rejects(
    () =>
      synthesizeScriptSpeech(
        {
          text: '测试超限音频拦截。',
          provider: 'qwen',
          baseUrl: 'https://dashscope.aliyuncs.com',
          model: 'qwen3-tts-flash',
          voice: 'Cherry',
          apiKey: 'sk-qwen-test',
        },
        {
          skipCache: true,
          fetchImpl: (async (url: unknown) => {
            if (String(url).includes('multimodal-generation')) {
              return new Response(JSON.stringify({ output: { audio: { url: 'https://oss.example.test/huge.bin' } } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(Buffer.alloc(16), {
              status: 200,
              headers: { 'content-type': 'audio/wav', 'content-length': String(40 * 1024 * 1024) },
            });
          }) as typeof fetch,
        },
      ),
    /32 MB/,
  );

  // OpenAI TTS > 3800 chars chunks into multiple /audio/speech requests and concatenates MP3 buffers
  const longText = '这是一段用于测试 OpenAI 语音合成自动分段的长讲稿内容，包含完整标点。'.repeat(140);
  assert.ok(longText.length > 4000);
  const receivedInputs: string[] = [];
  const openAiRes = await synthesizeScriptSpeech(
    {
      text: longText,
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini-tts',
      voice: 'coral',
      apiKey: 'fixture-k-openai-test',
    },
    {
      skipCache: true,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}')) as { input: string };
        receivedInputs.push(body.input);
        return new Response(fakeMp3, {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }) as typeof fetch,
    },
  );
  assert.ok(receivedInputs.length >= 2, `expected >= 2 chunks for ${longText.length} chars, got ${receivedInputs.length}`);
  assert.ok(receivedInputs.every((seg) => seg.length <= 3800));
  assert.equal(openAiRes.mimeType, 'audio/mpeg');
  const decodedBytes = Buffer.from(openAiRes.audioDataUrl.split(',')[1] || '', 'base64').length;
  assert.equal(decodedBytes, fakeMp3.length * receivedInputs.length);
});

test('P2-17: mergeProjectProposals excludes already-consumed decks and unifies readyCount to linked?.readyCount ?? 0', () => {
  const studios: StudioProjectSummary[] = [
    {
      id: 'st-a',
      title: '方案 A',
      phase: 'ready',
      slideCount: 10,
      updatedAt: '2026-12-01T10:00:00.000Z',
      linkedDeckId: 'dk-shared',
    },
    {
      id: 'st-b',
      title: '方案 B（重复指向同一 deck）',
      phase: 'ready',
      slideCount: 8,
      updatedAt: '2026-12-01T09:00:00.000Z',
      linkedDeckId: 'dk-shared',
    },
  ];
  const decks: DeckSummary[] = [
    {
      id: 'dk-shared',
      name: '共享文稿.pdf',
      sourcePath: '/tmp/shared.pdf',
      slideCount: 10,
      readyCount: 6,
      failedCount: 0,
      updatedAt: '2026-12-01T11:00:00.000Z',
      studioId: 'st-a',
    },
  ];

  const merged = mergeProjectProposals(studios, decks);
  const propA = merged.find((p) => p.key === 'studio:st-a')!;
  const propB = merged.find((p) => p.key === 'studio:st-b')!;
  assert.equal(propA.deck?.id, 'dk-shared');
  assert.equal(propA.readyCount, 6);
  // Second studio project must NOT reuse the already-consumed deck, and its readyCount must be 0 (not 8!)
  assert.equal(propB.deck, undefined);
  assert.equal(propB.readyCount, 0);
});

// ── P2-18 & Opt-2: wiki-store raw/ realpath containment, appendWikiLog serialization, rawIndex fingerprint caching ──

test('P2-18: readWikiRawFile & resolveWikiRawFilePath enforce realpath(raw/) containment and appendWikiLog serializes with removeWiki', async () => {
  const wiki = await createWiki({ name: '路径安全与日志串行测试' });
  const legitRel = await writeWikiRawFile(wiki.id, 'docs', 'legit.md', 'legit-content');
  assert.equal(await readWikiRawFile(wiki.id, legitRel), 'legit-content');
  assert.ok(resolveWikiRawFilePath(wiki.id, legitRel));

  // Non-raw files inside wiki dir MUST be blocked by readWikiRawFile!
  await assert.rejects(() => readWikiRawFile(wiki.id, 'wiki.json'), /Invalid raw file path/);
  await assert.rejects(() => readWikiRawFile(wiki.id, 'pages/facts-and-metrics.md'), /Invalid raw file path/);

  // Symlink inside raw/ pointing outside raw/ MUST be blocked by both readWikiRawFile and resolveWikiRawFilePath!
  const symlinkPath = path.join(wikiDir(wiki.id), 'raw', 'docs', 'escape-link.md');
  await symlink(path.join(wikiDir(wiki.id), 'wiki.json'), symlinkPath);
  await assert.rejects(() => readWikiRawFile(wiki.id, 'raw/docs/escape-link.md'), /Invalid raw file path/);
  assert.equal(resolveWikiRawFilePath(wiki.id, 'raw/docs/escape-link.md'), null);

  // Concurrent appendWikiLog + removeWiki must serialize and never leave deleted wiki dir recreated
  const wiki2 = await createWiki({ name: '并发删除日志测试' });
  const dir2 = wikiDir(wiki2.id);
  await Promise.all([
    appendWikiLog(wiki2.id, 'log-1'),
    removeWiki(wiki2.id),
    appendWikiLog(wiki2.id, 'log-2'),
  ]);
  assert.equal(existsSync(dir2), false, 'removeWiki followed by appendWikiLog must not recreate deleted directory');
});

test('Opt-2: hydrateWikiRecallRawIndex caches by rawSources fingerprint across page/QA updatedAt changes', async () => {
  const wiki = await createWiki({ name: 'RawIndex 指纹缓存测试' });
  const relPath = await writeWikiRawFile(wiki.id, 'docs', 'memo.md', '原始资料初版内容 ALPHA_TOKEN_V1');
  const rawEntry: WikiRawSource = {
    id: 'raw-fp-1',
    kind: 'doc',
    name: 'memo.md',
    relPath,
    chars: 30,
    summary: '初版',
    addedAt: '2026-12-01T00:00:00.000Z',
  };
  wiki.rawSources = [rawEntry];
  const bundle = buildWikiRecallBundle(wiki);

  await hydrateWikiRecallRawIndex(bundle, wiki);
  const firstIndex = bundle.rawIndex;
  assert.ok(firstIndex);

  // Simulate page/QA edit that bumps updatedAt without changing rawSources
  const detailAfterPageEdit: WikiDetail = { ...wiki, updatedAt: '2026-12-02T00:00:00.000Z' };
  await hydrateWikiRecallRawIndex(bundle, detailAfterPageEdit);
  assert.equal(bundle.rawIndex, firstIndex, 'rawIndex must be reused when only updatedAt changes');

  // Now mutate rawSources (e.g. compiledAt updated) -> must rebuild rawIndex
  const detailAfterRawChange: WikiDetail = {
    ...detailAfterPageEdit,
    rawSources: [{ ...rawEntry, compiledAt: '2026-12-02T01:00:00.000Z' }],
  };
  await hydrateWikiRecallRawIndex(bundle, detailAfterRawChange);
  assert.notEqual(bundle.rawIndex, firstIndex, 'rawIndex must rebuild when rawSources fingerprint changes');
});

// ── Opt-3: meeting-processor transient 429/5xx retry ──

test('Opt-3: withMeetingLlmRetry retries transient 429/503, fast-fails 400, and respects AbortSignal', async () => {
  assert.equal(isRetryableMeetingLlmError(new LlmError('rate limit', 429)), true);
  assert.equal(isRetryableMeetingLlmError(new LlmError('service unavailable', 503)), true);
  assert.equal(isRetryableMeetingLlmError(new LlmError('bad request', 400)), false);

  let attempts = 0;
  const ok = await withMeetingLlmRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new LlmError('too many requests', 429);
      if (attempts === 2) throw new LlmError('bad gateway', 502);
      return 'ok-after-retries';
    },
    { baseDelayMs: 5 },
  );
  assert.equal(ok, 'ok-after-retries');
  assert.equal(attempts, 3);

  // Non-retryable 400 fails immediately in 1 attempt
  let badAttempts = 0;
  await assert.rejects(
    () =>
      withMeetingLlmRetry(
        async () => {
          badAttempts += 1;
          throw new LlmError('invalid prompt', 400);
        },
        { baseDelayMs: 5 },
      ),
    (err: unknown) => err instanceof LlmError && err.status === 400,
  );
  assert.equal(badAttempts, 1);

  // Abort during retry backoff stops immediately
  const ctrl = new AbortController();
  let abortAttempts = 0;
  setTimeout(() => ctrl.abort(), 30);
  await assert.rejects(
    () =>
      withMeetingLlmRetry(
        async () => {
          abortAttempts += 1;
          throw new LlmError('rate limit', 429);
        },
        { signal: ctrl.signal, baseDelayMs: 5000 },
      ),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(abortAttempts, 1);
});
