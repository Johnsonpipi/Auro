import { discoverStudioTools } from './test-support/mcp-discovery';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  extractAgyChunkText,
  generateJsonViaAgyCli,
  listAgyModels,
  parseAgyModelsOutput,
  parseAgyUsage,
  runAgyAcpTurn,
  withAgyJsonSession,
} from './agy-cli';
import {
  baseCodexExecArgs,
  buildCodexResumeArgs,
  parseCodexModelsCache,
  testStudioAgentChannel,
} from './codex-cli';
import { buildGeminiThinkingConfig } from './llm-agent';
import { currentSettings, detectAgyCli, studioAgentSettings, studioBatchConcurrency, updateSettings } from './settings';
import {
  resolveAgyUpstreamRetryEffort,
  runStudioAgent,
  TurnRecorder,
} from './studio-agent';
import { saveStudioProject } from './studio-store';
import { createMockAgyAgentHost } from './test-support/agy-cli-helpers';
import type { StudioProject } from './types';

let tmpRoot = '';
let prevAgyBin: string | undefined;
let prevStudioRoot: string | undefined;
let prevGeminiKey: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'agy-cli-streaming-test-'));
  prevAgyBin = process.env.AGY_BIN;
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.STUDIO_TEST_ROOT = tmpRoot;
  delete process.env.GEMINI_API_KEY;
});

after(async () => {
  if (prevAgyBin === undefined) delete process.env.AGY_BIN;
  else process.env.AGY_BIN = prevAgyBin;
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = prevGeminiKey;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── Unit Tests: Usage, Models, Thinking Config & Upstream Warning Helpers ────

test('parseAgyUsage and extractAgyChunkText handle ACP & headless payload formats', () => {
  assert.deepEqual(
    parseAgyUsage({
      input_tokens: 1200,
      output_tokens: 300,
      thinking_tokens: 150,
      cache_read_tokens: 800,
    }),
    {
      inputTokens: 1200,
      outputTokens: 450,
      totalTokens: 1650,
      cachedInputTokens: 800,
    },
  );
  assert.equal(parseAgyUsage({ inputTokens: 0, outputTokens: 0 }), undefined);

  assert.equal(extractAgyChunkText({ content: { type: 'text', text: 'hello' } }), 'hello');
  assert.equal(extractAgyChunkText({ content: 'plain' }), 'plain');
  assert.equal(extractAgyChunkText({ thought: 'reasoning...' }), 'reasoning...');
});

test('parseAgyModelsOutput strips spinner CR frames and collapses effort variants', () => {
  const raw =
    '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)\n' +
    'gemini-4-neon-low              Gemini 4 Neon (Low)\n' +
    'gemini-pro-orchestrator-neon   Orchestrator (Neon)\n' +
    'claude-opus-5-5-medium         Claude Opus 5.5 (Medium)\n' +
    'claude-opus-5-5-high           Claude Opus 5.5 (High)\n';

  assert.deepEqual(parseAgyModelsOutput(raw), [
    {
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      description: '',
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      displayName: 'Orchestrator (Neon)',
      description: '',
      efforts: [],
    },
    {
      id: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      description: '',
      efforts: ['medium', 'high'],
      defaultEffort: 'medium',
    },
  ]);
});

test('buildGeminiThinkingConfig maps effort cleanly for Gemini 2.5 budget and Gemini 3+/4+ level', () => {
  assert.deepEqual(buildGeminiThinkingConfig('gemini-2.5-pro', '', true, false), {
    includeThoughts: true,
  });
  assert.deepEqual(buildGeminiThinkingConfig('gemini-2.5-pro', 'low', true, true), {
    includeThoughts: true,
    thinkingBudget: 1024,
  });
  assert.deepEqual(buildGeminiThinkingConfig('gemini-2.5-pro', 'high', true, true), {
    includeThoughts: true,
    thinkingBudget: 24576,
  });
  assert.deepEqual(buildGeminiThinkingConfig('gemini-3.1-pro-preview', 'medium', true, true), {
    includeThoughts: true,
    thinkingLevel: 'medium',
  });
  assert.deepEqual(buildGeminiThinkingConfig('gemini-3.1-pro-preview', 'high', true, false), {
    includeThoughts: true,
  });
});

test('TurnRecorder.stripUpstreamWarning removes standalone warning steps and trims trailing warnings cleanly', () => {
  const warningRe =
    /⚠\s*(?:INVALID_ARGUMENT|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|UNAVAILABLE|code\s*(?:400|429|500|503))/i;

  // Case 1: standalone warning step after tool call is completely removed
  const rec1 = new TurnRecorder('antigravity-cli', () => {});
  const stepId = rec1.startTool('read_wiki_page', '读取知识页');
  rec1.updateTool(stepId, { status: 'done' }, true);
  rec1.appendText('⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.');
  rec1.closeOpenText();
  assert.equal(rec1.stripUpstreamWarning(warningRe), true);
  assert.equal(rec1.msg.text, '');
  assert.equal((rec1.msg.steps ?? []).filter((s) => s.kind === 'text').length, 0);
  assert.equal((rec1.msg.steps ?? []).filter((s) => s.kind === 'tool').length, 1);

  // Case 2: mixed prefix + warning keeps clean prefix and removes warning suffix
  const rec2 = new TurnRecorder('antigravity-cli', () => {});
  rec2.appendText('正在梳理方案结构。\n\n⚠ INVALID_ARGUMENT (code 400): payload too large\nDetails: xxx');
  rec2.closeOpenText();
  assert.equal(rec2.stripUpstreamWarning(warningRe), true);
  assert.equal(rec2.msg.text, '正在梳理方案结构。');
  const remainingTextSteps = (rec2.msg.steps ?? []).filter((s) => s.kind === 'text');
  assert.equal(remainingTextSteps.length, 1);
  assert.equal(remainingTextSteps[0].kind === 'text' && remainingTextSteps[0].text, '正在梳理方案结构。');

  // Case 3: normal text returns false and stays untouched
  const rec3 = new TurnRecorder('antigravity-cli', () => {});
  rec3.appendText('正常大纲汇报完成。');
  rec3.closeOpenText();
  assert.equal(rec3.stripUpstreamWarning(warningRe), false);
  assert.equal(rec3.msg.text, '正常大纲汇报完成。');
});

test('resolveAgyUpstreamRetryEffort downgrades high/default efforts on 400 only and preserves low/medium', () => {
  assert.equal(resolveAgyUpstreamRetryEffort('high', true), 'medium');
  assert.equal(resolveAgyUpstreamRetryEffort('xhigh', true), 'medium');
  assert.equal(resolveAgyUpstreamRetryEffort('max', true), 'medium');
  assert.equal(resolveAgyUpstreamRetryEffort('', true), 'medium');
  assert.equal(resolveAgyUpstreamRetryEffort(undefined, true), 'medium');
  assert.equal(resolveAgyUpstreamRetryEffort('medium', true), undefined);
  assert.equal(resolveAgyUpstreamRetryEffort('low', true), undefined);
  assert.equal(resolveAgyUpstreamRetryEffort('high', false), undefined);
});

// ── Headless stream-json, Persistent Multi-Turn Sessions, Pacing & Keepalive ─

test('generateJsonViaAgyCli uses stream-json NDJSON stdin protocol with strict settings and cleans up temp files', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-json.mjs');
  const capturePath = path.join(tmpRoot, 'agy-json-capture.json');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
let stdin = '';
for await (const c of process.stdin) stdin += c.toString('utf8');
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv, stdin, cwd: process.cwd() }));

if (process.env.MOCK_AGY_AUTH_FAIL === '1') {
  console.log(JSON.stringify({ event: 'result', status: 'ERROR', error: 'Authentication required' }));
  process.exit(1);
}

// Stream intermediate event + final result event in NDJSON stream-json format
console.log(JSON.stringify({ event: 'assistant', message: { content: 'thinking...' } }));
console.log(JSON.stringify({
  event: 'result',
  status: 'SUCCESS',
  result: {
    structured_output: { summary: 'ok', count: 3 },
    usage: { inputTokens: 500, outputTokens: 120, cachedReadTokens: 200, cachedWriteTokens: 50 },
  },
}));
`;

  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);

  let seenUsage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheCreationTokens?: number } | undefined;
  const out = await generateJsonViaAgyCli<{ summary: string; count: number }>(
    '你是结构化输出助手',
    '输出测试对象',
    {
      type: 'object',
      properties: { summary: { type: 'string' }, count: { type: 'number' } },
      required: ['summary', 'count'],
    },
    {
      agyBin: mockBin,
      model: 'gemini-4-neon',
      effort: 'high',
      onUsage: (u) => {
        seenUsage = u;
      },
    },
  );

  assert.deepEqual(out, { summary: 'ok', count: 3 });
  assert.deepEqual(seenUsage, {
    inputTokens: 500,
    outputTokens: 120,
    totalTokens: 620,
    cachedInputTokens: 200,
    cacheCreationTokens: 50,
  });

  const captured = JSON.parse(await readFile(capturePath, 'utf8')) as { argv: string[]; stdin: string; cwd: string };
  assert.equal(captured.argv.includes('-p'), false, 'must never pass bare -p before other flags');
  assert.equal(captured.argv[captured.argv.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(captured.argv[captured.argv.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(captured.argv.includes('--disable-slash-commands'));
  assert.ok(captured.argv.includes('--sandbox'));
  assert.ok(captured.argv.includes('--settings'));
  assert.equal(captured.argv[captured.argv.indexOf('--model') + 1], 'gemini-4-neon');
  assert.equal(captured.argv[captured.argv.indexOf('--effort') + 1], 'high');
  assert.notEqual(captured.cwd, os.tmpdir(), 'must run in an isolated temp dir, not raw os.tmpdir()');
  assert.ok(captured.cwd.includes('aside-agy-json-workspace'), 'must use the stable isolated JSON workspace dir');

  const stdinObj = JSON.parse(captured.stdin.trim()) as { event: string; message: { content: string } };
  assert.equal(stdinObj.event, 'user');
  assert.ok(stdinObj.message.content.includes('输出测试对象'));

  const schemaIdx = captured.argv.indexOf('--json-schema');
  assert.ok(schemaIdx >= 0);
  const schemaFile = captured.argv[schemaIdx + 1];
  assert.ok(schemaFile.includes('aside-agy-schema-cache'), 'must use content-hashed schema cache');
  await access(schemaFile);

  // Second call with identical schema reuses the exact same stable cwd and content-hashed schema file.
  await generateJsonViaAgyCli<{ summary: string; count: number }>(
    '你是结构化输出助手',
    '输出测试对象 2',
    {
      type: 'object',
      properties: { summary: { type: 'string' }, count: { type: 'number' } },
      required: ['summary', 'count'],
    },
    { agyBin: mockBin, minGapMs: 0 },
  );
  const captured2 = JSON.parse(await readFile(capturePath, 'utf8')) as { argv: string[]; cwd: string };
  assert.equal(captured2.cwd, captured.cwd, 'consecutive headless calls must reuse stable cwd');
  assert.equal(captured2.argv[captured2.argv.indexOf('--json-schema') + 1], schemaFile);

  // Auth error maps cleanly
  process.env.MOCK_AGY_AUTH_FAIL = '1';
  await assert.rejects(
    () =>
      generateJsonViaAgyCli('sys', 'user', { type: 'object', properties: {} }, { agyBin: mockBin, minGapMs: 0 }),
    /Antigravity CLI 未授权或登录失效/,
  );
  delete process.env.MOCK_AGY_AUTH_FAIL;
});

test('withAgyJsonSession keeps one persistent agy process across multi-turn structured JSON calls with streaming deltas', async () => {
  const mockDir = await mkdtemp(path.join(tmpRoot, 'mock-agy-session-'));
  const mockBin = path.join(mockDir, 'agy');
  const capturePath = path.join(mockDir, 'session-capture.json');

  const script = `#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');
const capturePath = ${JSON.stringify(capturePath)};
const turns = [];
let turnNum = 0;

process.stdout.write(JSON.stringify({
  event: 'init',
  conversation_id: 'conv-multi-001',
  init: { model: 'gemini-4-neon' },
}) + '\\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  turnNum += 1;
  const msg = JSON.parse(trimmed);
  turns.push({ turn: turnNum, content: msg.message.content });
  if (process.env.MOCK_AGY_CRASH_TURN === String(turnNum)) {
    process.stderr.write('unexpected EOF during turn ' + turnNum);
    process.exit(1);
  }
  const payload = { batch: turnNum, echoedLen: msg.message.content.length };
  const jsonText = JSON.stringify(payload);
  const mid = Math.floor(jsonText.length / 2);
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-multi-001',
      step_index: turnNum * 2,
      state: 'RUNNING',
      step_type: 'agent_response',
      text_delta: jsonText.slice(0, mid),
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-multi-001',
      step_index: turnNum * 2,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: jsonText.slice(mid),
      usage: { input_tokens: turnNum === 1 ? 12000 : 1800, output_tokens: 150 },
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-multi-001',
      status: 'SUCCESS',
      num_turns: turnNum,
      structured_output: payload,
    },
  }) + '\\n');
});
rl.on('close', () => {
  fs.writeFileSync(capturePath, JSON.stringify({ pid: process.pid, turns }, null, 2));
});
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);

  const streamedTurn1: string[] = [];
  const usages: Array<{ inputTokens: number; outputTokens: number }> = [];
  let seenConvId: string | undefined;

  const results = await withAgyJsonSession(
    {
      type: 'object',
      properties: { batch: { type: 'number' }, echoedLen: { type: 'number' } },
      required: ['batch', 'echoedLen'],
    },
    { agyBin: mockBin, model: 'gemini-4-neon', effort: 'high', minGapMs: 0 },
    async (session) => {
      const r1 = await session.sendTurn<{ batch: number; echoedLen: number }>('FULL_DECK_CONTEXT_TURN_1', {
        onText: (t) => streamedTurn1.push(t),
        onUsage: (u) => usages.push({ inputTokens: u.inputTokens, outputTokens: u.outputTokens }),
      });
      seenConvId = session.conversationId;
      assert.equal(session.alive, true);
      const r2 = await session.sendTurn<{ batch: number; echoedLen: number }>('FOLLOW_UP_TURN_2', {
        onUsage: (u) => usages.push({ inputTokens: u.inputTokens, outputTokens: u.outputTokens }),
      });
      return [r1, r2];
    },
  );

  assert.equal(seenConvId, 'conv-multi-001');
  assert.deepEqual(results, [
    { batch: 1, echoedLen: 'FULL_DECK_CONTEXT_TURN_1'.length },
    { batch: 2, echoedLen: 'FOLLOW_UP_TURN_2'.length },
  ]);
  assert.ok(streamedTurn1.length >= 2, 'must stream incremental text_delta callbacks during a turn');
  assert.equal(streamedTurn1[streamedTurn1.length - 1], JSON.stringify({ batch: 1, echoedLen: 24 }));
  assert.deepEqual(usages, [
    { inputTokens: 12000, outputTokens: 150 },
    { inputTokens: 1800, outputTokens: 150 },
  ]);

  const captured = JSON.parse(await readFile(capturePath, 'utf8')) as {
    pid: number;
    turns: Array<{ turn: number; content: string }>;
  };
  assert.equal(captured.turns.length, 2, 'both turns must run in one single spawned process');

  // Crash mid-session on turn 2 rejects cleanly
  process.env.MOCK_AGY_CRASH_TURN = '2';
  await assert.rejects(
    () =>
      withAgyJsonSession(
        { type: 'object', properties: { batch: { type: 'number' } }, required: ['batch'] },
        { agyBin: mockBin, minGapMs: 0 },
        async (session) => {
          await session.sendTurn('TURN_1_OK');
          await session.sendTurn('TURN_2_CRASH');
        },
      ),
    /意外退出|unexpected EOF/,
  );
  delete process.env.MOCK_AGY_CRASH_TURN;
});

test('real local agy binary accepts stream-json headless flags & strict settings without flag parse error (P0-1 smoke)', (t) => {
  const realBin = detectAgyCli('');
  if (!realBin) {
    t.skip('agy CLI not installed on this machine');
    return;
  }
  // Pass --server so real agy executes full flag, --input-format/--output-format,
  // and inline --settings JSON validation (~60ms) without cold-booting a 6.7s
  // headless language-server conversation on empty stdin.
  const check = spawnSync(
    realBin,
    [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--settings',
      JSON.stringify({
        agentMode: '',
        toolPermission: 'strict',
        permissions: { deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'mcp(*)'] },
      }),
      '--server',
    ],
    { input: '', encoding: 'utf8', timeout: 10_000 },
  );
  const out = `${check.stderr || ''}\n${check.stdout || ''}`;
  assert.doesNotMatch(
    out,
    /flags provided but not defined|unknown --input-format|requires --output-format|--settings must be/i,
    `agy rejected headless stream-json flags or strict settings: ${out}`,
  );
  assert.ok(
    check.status === 0 || /--server is only supported/i.test(out),
    `unexpected real agy exit (${check.status}): ${out}`,
  );
});

test('generateJsonViaAgyCli serializes concurrent calls with pacing and studioBatchConcurrency caps antigravity-cli to 1', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-serial.mjs');
  const logPath = path.join(tmpRoot, 'agy-serial-log.ndjson');

  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
let stdin = '';
for await (const c of process.stdin) stdin += c.toString('utf8');
const parsed = JSON.parse(stdin.trim());
const tag = parsed.message.content.includes('JOB_1') ? 'JOB_1' : parsed.message.content.includes('JOB_2') ? 'JOB_2' : 'JOB_3';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ phase: 'start', tag, ts: Date.now() }) + '\\n');
await new Promise((r) => setTimeout(r, 40));
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ phase: 'end', tag, ts: Date.now() }) + '\\n');
console.log(JSON.stringify({ event: 'result', status: 'SUCCESS', result: { structured_output: { tag } } }));
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  // Launch 2 calls simultaneously + 1 aborted queued call:
  // - p2 must reject IMMEDIATELY on abort (without waiting for p1 to finish!)
  // - p1 and p3 must NEVER overlap and must respect minGapMs
  const acAborted = new AbortController();
  const tStart = Date.now();
  const p1 = generateJsonViaAgyCli<{ tag: string }>('sys', 'JOB_1', { type: 'object', properties: { tag: { type: 'string' } } }, {
    agyBin: mockBin,
    minGapMs: 35,
  });
  const p2 = generateJsonViaAgyCli<{ tag: string }>('sys', 'JOB_2', { type: 'object', properties: { tag: { type: 'string' } } }, {
    agyBin: mockBin,
    minGapMs: 35,
    signal: acAborted.signal,
  });
  const p3 = generateJsonViaAgyCli<{ tag: string }>('sys', 'JOB_3', { type: 'object', properties: { tag: { type: 'string' } } }, {
    agyBin: mockBin,
    minGapMs: 35,
  });
  acAborted.abort();
  await assert.rejects(() => p2, (err: Error) => err.name === 'AbortError');
  assert.ok(Date.now() - tStart < 50, 'independent queued AbortSignal should reject immediately while p1 is still running');

  const [r1, r3] = await Promise.all([p1, p3]);
  assert.equal(r1.tag, 'JOB_1');
  assert.equal(r3.tag, 'JOB_3');

  const events = (await readFile(logPath, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { phase: 'start' | 'end'; tag: string; ts: number });
  assert.deepEqual(
    events.map((e) => `${e.tag}:${e.phase}`),
    ['JOB_1:start', 'JOB_1:end', 'JOB_3:start', 'JOB_3:end'],
  );
  assert.ok(events[2].ts - events[1].ts >= 25, 'must enforce pacing cooldown between consecutive agy headless calls');

  // Verify studioBatchConcurrency caps antigravity-cli to 1 while allowing configured concurrency on builtin
  const prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  const prevConcurrency = currentSettings().concurrency;
  const prevEngine = studioAgentSettings().engine;
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
  try {
    await updateSettings({ concurrency: 4, studioAgent: { engine: 'antigravity-cli' } });
    assert.equal(studioBatchConcurrency(4), 1);
    assert.equal(studioBatchConcurrency(3), 1);
    await updateSettings({ studioAgent: { engine: 'builtin' } });
    assert.equal(studioBatchConcurrency(4), 4);
    assert.equal(studioBatchConcurrency(3), 3);
  } finally {
    await updateSettings({ concurrency: prevConcurrency, studioAgent: { engine: prevEngine } }).catch(() => {});
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  }
});

test('generateJsonViaAgyCli rejects promptly on mid-flight abort or error after execution has started', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-midflight-abort.mjs');
  await writeFile(
    mockBin,
    `#!/usr/bin/env node
let stdin = '';
for await (const c of process.stdin) stdin += c.toString('utf8');
const parsed = JSON.parse(stdin.trim());
const text = parsed.message.content;
if (text.includes('MODE_SLEEP')) {
  await new Promise((r) => setTimeout(r, 3000));
  console.log(JSON.stringify({ event: 'result', status: 'SUCCESS', result: { structured_output: { ok: true } } }));
} else if (text.includes('MODE_ERROR')) {
  console.log(JSON.stringify({ event: 'result', status: 'ERROR', error: 'simulated failure' }));
  process.exit(1);
} else {
  console.log(JSON.stringify({ event: 'result', status: 'SUCCESS', result: { structured_output: { ok: true } } }));
}
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  // 1. Mid-flight abort AFTER child process has already started must reject promptly (never hang forever!)
  const ac1 = new AbortController();
  const t1 = Date.now();
  const abortTimer = setTimeout(() => ac1.abort(), 70);
  try {
    await assert.rejects(
      () =>
        generateJsonViaAgyCli<{ ok: boolean }>('sys', 'MODE_SLEEP', { type: 'object', properties: { ok: { type: 'boolean' } } }, {
          agyBin: mockBin,
          minGapMs: 0,
          signal: ac1.signal,
        }),
      (err: Error) => err.name === 'AbortError',
    );
  } finally {
    clearTimeout(abortTimer);
  }
  assert.ok(Date.now() - t1 < 1500, 'mid-flight abort must reject immediately rather than hanging');

  // 2. Mid-flight runtime error with a signal attached must also reject cleanly (never swallow error)
  const ac2 = new AbortController();
  await assert.rejects(
    () =>
      generateJsonViaAgyCli<{ ok: boolean }>('sys', 'MODE_ERROR', { type: 'object', properties: { ok: { type: 'boolean' } } }, {
        agyBin: mockBin,
        minGapMs: 0,
        signal: ac2.signal,
      }),
    /simulated failure/,
  );

  // 3. Subsequent call on the serialized queue must still succeed normally
  const okRes = await generateJsonViaAgyCli<{ ok: boolean }>(
    'sys',
    'MODE_OK',
    { type: 'object', properties: { ok: { type: 'boolean' } } },
    { agyBin: mockBin, minGapMs: 0, signal: new AbortController().signal },
  );
  assert.deepEqual(okRes, { ok: true });
});

test('runAgyAcpTurn resets session/prompt inactivity timeout when activity pulses arrive', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-keepalive.mjs');
  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import readline from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-ka' } });
  } else if (msg.method === 'session/prompt') {
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-ka', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'kept-alive' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }, 160);
  }
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  let touch: (() => void) | null = null;
  const pulse = setInterval(() => touch?.(), 40);
  try {
    const res = await runAgyAcpTurn({
      agyBin: mockBin,
      systemPrompt: 'sys',
      prompt: 'long serial batch',
      mcpUrl: 'http://127.0.0.1:9999/mcp',
      toolNames: ['generate_slides_batch'],
      timeoutMs: 90, // shorter than total 160ms, but longer than 40ms activity pulse!
      registerActivityTouch: (fn) => {
        touch = fn;
      },
    });
    assert.equal(res.text, 'kept-alive');
  } finally {
    clearInterval(pulse);
  }
});

// ── Channel Checks, Model Listing & 400 Auto-Retry ───────────────────────────

test('testStudioAgentChannel({ engine: "antigravity-cli" }) checks version, acp support, and login status', async () => {
  const mockOk = path.join(tmpRoot, 'mock-agy-check-ok.mjs');
  const mockAuthFail = path.join(tmpRoot, 'mock-agy-check-auth-fail.mjs');
  await Promise.all([
    writeFile(
      mockOk,
      `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('agy 2.4.0'); process.exit(0); }
if (a[0] === 'acp' && a[1] === '--help') { console.log('Usage: agy acp --process-per-session'); process.exit(0); }
if (a[0] === 'models') { console.log('Available models:\\ngemini-3.6-pro\\ngemini-3.6-flash'); process.exit(0); }
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  const { id, method, params } = JSON.parse(line);
  let result = {};
  if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } };
  if (method === 'session/new') {
    const mcpUrl = params.mcpServers.find(s => s.name === 'studio').url;
    ${discoverStudioTools}
    result = { sessionId: 'probe' };
  }
  if (method === 'session/prompt') throw new Error('channel check must not invoke a model');
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
`,
      { mode: 0o755 },
    ),
    writeFile(
      mockAuthFail,
      `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('agy 2.4.0'); process.exit(0); }
if (a[0] === 'acp' && a[1] === '--help') { console.log('Usage: agy acp'); process.exit(0); }
if (a[0] === 'models') { console.error('Authentication required. Run agy login.'); process.exit(1); }
process.exit(1);
`,
      { mode: 0o755 },
    ),
  ]);

  const [okRes] = await Promise.all([
    testStudioAgentChannel({
      engine: 'antigravity-cli',
      agyBin: mockOk,
      agyModel: 'gemini-3.6-pro',
      agyEffort: 'high',
    }),
    assert.rejects(
      () => testStudioAgentChannel({ engine: 'antigravity-cli', agyBin: mockAuthFail }),
      /Antigravity CLI 未授权或登录失效/,
    ),
  ]);
  assert.equal(okRes.ok, true);
  assert.match(okRes.detail, /agy 2\.4\.0/);
  assert.match(okRes.detail, /2 个可用模型/);
  assert.match(okRes.detail, /studio MCP 工具发现成功/);
  assert.match(okRes.detail, /gemini-3\.6-pro/);
  assert.match(okRes.detail, /high/);
});

test('listAgyModels reads authoritative ACP configOptions models and merges per-model efforts', async () => {
  const mockAcpModels = path.join(tmpRoot, 'mock-agy-list-acp.mjs');
  await writeFile(
    mockAcpModels,
    `#!/usr/bin/env node
import readline from 'node:readline';
if (process.argv[2] === 'models') {
  console.log('gemini-4-neon-high  Gemini 4 Neon (High)');
  console.log('gemini-4-neon-xhigh Gemini 4 Neon (XHigh)');
  console.log('gemini-4-neon-low   Gemini 4 Neon (Low)');
  console.log('claude-sonnet-5-5-medium Claude Sonnet 5.5 (Medium)');
  console.log('claude-sonnet-5-5-high   Claude Sonnet 5.5 (High)');
  process.exit(0);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line.trim());
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-list',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
          },
        ],
      },
    });
  }
});
`,
    'utf8',
  );
  await chmod(mockAcpModels, 0o755);

  const acpRes = await listAgyModels({ agyBin: mockAcpModels });
  assert.deepEqual(acpRes, [
    {
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      description: '',
      efforts: ['low', 'high', 'xhigh'],
      defaultEffort: 'high',
    },
    {
      id: 'claude-sonnet-5-5',
      displayName: 'Claude Sonnet 5.5',
      description: '',
      efforts: ['medium', 'high'],
      defaultEffort: 'medium',
    },
  ]);

  // Codex models_cache parser filters hidden entries and extracts per-model reasoning effort levels
  assert.deepEqual(
    parseCodexModelsCache({
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2-Sol',
          visibility: 'list',
          default_reasoning_level: 'low',
          supported_reasoning_levels: [
            { effort: 'ultra' },
            { effort: 'low' },
            { effort: 'high' },
            { effort: 'xhigh' },
          ],
        },
        { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide' },
        { slug: 'gpt-6.1-terra', display_name: 'GPT-6.1 Terra', visibility: 'list' },
      ],
    }),
    [
      {
        id: 'gpt-6.2-sol',
        displayName: 'GPT-6.2-Sol',
        description: '',
        efforts: ['low', 'high', 'xhigh', 'ultra'],
        defaultEffort: 'low',
      },
      { id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', description: '' },
    ],
  );

  // Codex exec & resume args pass -c model_reasoning_effort when configured and omit when default
  const execWithEffort = baseCodexExecArgs('gpt-6.2-sol', { effort: 'xhigh' });
  assert.ok(execWithEffort.includes('model_reasoning_effort="xhigh"'));
  const execDefault = baseCodexExecArgs('gpt-6.2-sol', { effort: '' });
  assert.equal(execDefault.some((a) => a.includes('model_reasoning_effort')), false);
  const resumeWithEffort = buildCodexResumeArgs('thr-1', 'mcp_servers.studio={url="http://127.0.0.1:1/mcp"}', 'gpt-6.2-sol', 'ultra');
  assert.ok(resumeWithEffort.includes('model_reasoning_effort="ultra"'));
});

test('listAgyModels extracts per-model efforts directly from ACP models.availableModels and sends session/close', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-avail-models.mjs');
  const capturePath = path.join(tmpRoot, 'agy-avail-capture.json');

  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const methods = [];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  methods.push(msg.method);
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(methods));
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-probe-99',
        models: {
          availableModels: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  const models = await listAgyModels({ agyBin: mockBin });
  assert.deepEqual(models, [
    {
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      description: '',
      efforts: ['low', 'high', 'xhigh'],
      defaultEffort: 'high',
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      displayName: 'Orchestrator (Neon)',
      description: '',
      efforts: [],
    },
  ]);

  const methods = JSON.parse(await readFile(capturePath, 'utf8')) as string[];
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/close']);
});

test('Antigravity rejects unavailable, unauthenticated or empty models without echoing a verification URL', async () => {
  assert.deepEqual(parseAgyModelsOutput('Available models:\r\nhelium-high  Helium (High)\r\n').map(m => m.id), ['helium']);
  const cases = [
    ['Please sign in to continue', 1, /agy acp --login/],
    ['Eligibility check failed: Verify your account to continue. https://example.invalid/?secret=foo', 1, /验证账号/],
    ['You do not have a valid license of this product. (#3501)', 0, /使用资格/],
    ['Available models:', 0, /未返回可用模型/],
    ['network failure', 1, /无法获取/],
  ] as const;
  await Promise.all(
    cases.map(async ([output, code, expected], idx) => {
      const mock = path.join(tmpRoot, `model-failure-${idx}.mjs`);
      await writeFile(mock, `#!/usr/bin/env node
if (process.argv[2] === 'models') { console.log(${JSON.stringify(output)}); process.exit(${code}); }
console.log('agy 1.6.4');
`, { mode: 0o755 });
      await assert.rejects(testStudioAgentChannel({ engine: 'antigravity-cli', agyBin: mock }), (err: Error) => {
        assert.match(err.message, expected);
        assert.doesNotMatch(err.message, /secret|https?:/);
        return true;
      });
    }),
  );
});

test('antigravity-cli auto-retries once in fresh session on INVALID_ARGUMENT 400 before mutations, caps at 1 retry, and skips retry after mutations', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-400-retry.mjs');
  const logPath = path.join(tmpRoot, 'agy-400-retry-log.jsonl');
  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const mode = process.env.MOCK_400_MODE || 'recover';
const stateFile = process.env.MOCK_400_STATE_FILE;
let mcpUrl = '';
let sid = '';

function nextAttempt() {
  let n = 0;
  try { n = Number(fs.readFileSync(stateFile, 'utf8')) || 0; } catch {}
  n += 1;
  fs.writeFileSync(stateFile, String(n));
  return n;
}

async function callMcp(id, name, args) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json = await res.json();
  return JSON.parse(json.result.content[0].text);
}

const sampleOutline = {
  projectName: '智慧医疗方案',
  brandName: '医智云',
  audience: '信息科主任',
  positioning: '零侵入辅助平台',
  coreBase: '医疗大模型',
  boundaries: ['只做辅助建议'],
  styleId: 'azure-white',
  talkSec: 600,
  qaSec: 120,
  slides: [
    { id: 's1', layoutId: 'cover', chapter: '封面', title: '智慧医疗方案', conclusion: '零侵入落地', pointsMarkdown: '- 封面主题', visualBrief: '主视觉封面', speakerIntent: '开场定调', budgetSec: 45 },
    { id: 's2', layoutId: 'auto', chapter: '架构', title: '核心架构', conclusion: '三层解耦', pointsMarkdown: '- 接入层\\n- 模型层', visualBrief: '三层架构图', speakerIntent: '讲清边界', budgetSec: 60 },
  ],
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    mcpUrl = (msg.params?.mcpServers ?? []).find((s) => s.name === 'studio')?.url ?? mcpUrl;
    ${discoverStudioTools}
    const attempt = nextAttempt();
    sid = 'sess-' + mode + '-' + attempt;
    fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ mode, event: msg.method, sid, resume: msg.params?.sessionId ?? null }) + '\\n');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ mode, event: 'set_config_option', sid, configId: msg.params?.configId, value: msg.params?.value }) + '\\n');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: String(msg.params?.value || 'high'),
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptText = (msg.params?.prompt ?? []).map((p) => p.text || '').join('\\n');
    fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
      mode,
      event: 'prompt',
      sid,
      hasRecoveryHint: promptText.includes('【系统自动恢复】'),
      hasSplitOutlineHint: promptText.includes('最多只写前 4～5 页') && promptText.includes('patch_outline(op="insert")'),
    }) + '\\n');
    if (mode === 'recover') {
      if (sid.endsWith('-1')) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.' } } } });
      } else {
        await callMcp(1, 'write_outline', sampleOutline);
        // Also verify patch_outline(op="insert") without slideNumber appends cleanly at the tail
        await callMcp(2, 'patch_outline', {
          ops: [
            {
              op: 'insert',
              slide: {
                chapter: '落地',
                title: '分步落地路径',
                layoutId: 'auto',
                conclusion: '先单场景验证再推广',
                pointsMarkdown: '- 试点上线',
                visualBrief: '三步路线图',
                speakerIntent: '收尾建议',
                budgetSec: 45,
              },
            },
          ],
        });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '大纲已精简写入完成，共 3 页。' } } } });
      }
    } else if (mode === 'always-fail') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ INVALID_ARGUMENT (code 400): persistent failure' } } } });
    } else if (mode === 'after-mutation') {
      await callMcp(1, 'write_outline', sampleOutline);
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ INVALID_ARGUMENT (code 400): failed after outline write' } } } });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  const prevBin = process.env.AGY_BIN;
  const prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  const prevEngine = studioAgentSettings().engine;
  const prevEffort = studioAgentSettings().agyEffort;
  const prevMode = process.env.MOCK_400_MODE;
  const prevStateFile = process.env.MOCK_400_STATE_FILE;
  process.env.AGY_BIN = mockBin;
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
  await updateSettings({ studioAgent: { engine: 'antigravity-cli', agyEffort: 'high' } });

  const makeProject = (id: string): StudioProject => ({
    id,
    title: id,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deckVersion: 0,
    phase: 'intake',
    brief: { background: '测试背景', notes: '', files: [] },
    slides: [],
    messages: [],
    revisions: {},
  });

  try {
    // Scenario A: 1x fresh-session auto-retry succeeds and strips raw 400 warning cleanly
    const stateA = path.join(tmpRoot, 'state-400-recover.txt');
    process.env.MOCK_400_MODE = 'recover';
    process.env.MOCK_400_STATE_FILE = stateA;
    const projA = makeProject('agy-400-recover');
    await saveStudioProject(projA);
    const progressLabelsA: string[] = [];
    const baseHostA = createMockAgyAgentHost(projA);
    const replyA = await runStudioAgent({
      engine: 'antigravity-cli',
      mode: 'chat',
      userPrompt: '生成方案大纲',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      host: {
        ...baseHostA,
        setProgress: (p) => {
          if (p?.label) progressLabelsA.push(p.label);
        },
      },
    });
    assert.ok(projA.outline && projA.outline.slides.length === 3, 'Retry session should have written 2 slides + appended 1 via patch_outline');
    assert.equal(projA.outline.slides[0].title, '智慧医疗方案', 'patch_outline insert without slideNumber must not prepend before cover');
    assert.equal(projA.outline.slides[2].title, '分步落地路径', 'patch_outline insert without slideNumber must append at the tail');
    assert.equal(studioAgentSettings().agyEffort, 'high', 'Temporary retry effort downgrade must not mutate persisted user settings');
    assert.doesNotMatch(replyA.text, /INVALID_ARGUMENT|code 400/);
    assert.match(replyA.text, /大纲已精简写入完成/);
    assert.ok(
      progressLabelsA.some((l) => l.includes('上游模型返回请求异常，正在轻量新会话中自动重试')),
      'Should emit calm auto-retry progress status',
    );
    assert.ok(
      progressLabelsA.some((l) => l.includes('已临时调低思考强度并改用分批写入')),
      'Should indicate temporary effort downgrade & split-write on 400 retry',
    );

    // Scenario B: Repeated 400 retries at most once (2 prompts total) and appends graceful recovery hint
    const stateB = path.join(tmpRoot, 'state-400-fail.txt');
    process.env.MOCK_400_MODE = 'always-fail';
    process.env.MOCK_400_STATE_FILE = stateB;
    const projB = makeProject('agy-400-always-fail');
    await saveStudioProject(projB);
    const replyB = await runStudioAgent({
      engine: 'antigravity-cli',
      mode: 'chat',
      userPrompt: '生成方案大纲',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      host: createMockAgyAgentHost(projB),
    });
    assert.match(replyB.text, /INVALID_ARGUMENT/);
    assert.match(replyB.text, /单次长思考叠加较大工具写入载荷/);
    assert.match(replyB.text, /Medium.*Gemini 4 Carbon/);
    assert.match(replyB.text, /直接发送「继续」即可在轻量新会话中续完剩余部分/);

    // Scenario C: Error after outline mutation does NOT retry (only 1 prompt) and preserves outline
    const stateC = path.join(tmpRoot, 'state-400-after-mutation.txt');
    process.env.MOCK_400_MODE = 'after-mutation';
    process.env.MOCK_400_STATE_FILE = stateC;
    const projC = makeProject('agy-400-after-mutation');
    await saveStudioProject(projC);
    const replyC = await runStudioAgent({
      engine: 'antigravity-cli',
      mode: 'chat',
      userPrompt: '生成方案大纲',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      host: createMockAgyAgentHost(projC),
    });
    assert.ok(projC.outline && projC.outline.slides.length === 2);
    assert.match(replyC.text, /直接发送「继续」即可在轻量新会话中续完剩余部分/);

    // Verify exact prompt counts, effort downgrade, & fresh session isolation from log
    const events = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) =>
        JSON.parse(l) as {
          mode: string;
          event: string;
          sid: string;
          resume?: string | null;
          configId?: string;
          value?: string;
          hasRecoveryHint?: boolean;
          hasSplitOutlineHint?: boolean;
        },
      );
    const recoverPrompts = events.filter((e) => e.mode === 'recover' && e.event === 'prompt');
    assert.equal(recoverPrompts.length, 2);
    assert.equal(recoverPrompts[0].hasRecoveryHint, false);
    assert.equal(recoverPrompts[1].hasRecoveryHint, true);
    assert.equal(recoverPrompts[1].hasSplitOutlineHint, true);
    assert.notEqual(recoverPrompts[0].sid, recoverPrompts[1].sid);
    // Ensure fresh session/new (never session/resume) on retry
    const recoverSessions = events.filter((e) => e.mode === 'recover' && (e.event === 'session/new' || e.event === 'session/resume'));
    assert.deepEqual(recoverSessions.map((e) => e.event), ['session/new', 'session/new']);
    // Ensure retry session temporarily stepped thought_level down to medium while initial attempt stayed high
    const recoverEffortChanges = events.filter((e) => e.mode === 'recover' && e.event === 'set_config_option');
    assert.deepEqual(
      recoverEffortChanges.map((e) => ({ sid: e.sid, configId: e.configId, value: e.value })),
      [{ sid: recoverPrompts[1].sid, configId: 'thought_level', value: 'medium' }],
    );

    const failPrompts = events.filter((e) => e.mode === 'always-fail' && e.event === 'prompt');
    assert.equal(failPrompts.length, 2, 'Must cap retries at 1 (2 total attempts)');

    const afterMutPrompts = events.filter((e) => e.mode === 'after-mutation' && e.event === 'prompt');
    assert.equal(afterMutPrompts.length, 1, 'Must NOT retry once outline/slides were already mutated');
  } finally {
    await updateSettings({ studioAgent: { engine: prevEngine, agyEffort: prevEffort } }).catch(() => {});
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
    if (prevMode === undefined) delete process.env.MOCK_400_MODE;
    else process.env.MOCK_400_MODE = prevMode;
    if (prevStateFile === undefined) delete process.env.MOCK_400_STATE_FILE;
    else process.env.MOCK_400_STATE_FILE = prevStateFile;
  }
});
