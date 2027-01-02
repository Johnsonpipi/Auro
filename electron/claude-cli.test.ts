import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { generateJsonViaClaudeCli, runClaudeExecTurn } from './claude-cli';
import { testStudioAgentChannel } from './codex-cli';
import type { DeckInspectionResult } from './html-deck-inspector';
import { runStudioAgent, type StudioAgentHost } from './studio-agent';
import { saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import type { DeckCheckReport, StudioChatMessage, StudioProject, StudioSlide } from './types';

let tmpRoot = '';
let prevClaudeBin: string | undefined;
let prevStudioRoot: string | undefined;
let prevClaudeCode: string | undefined;
let prevClaudeEntrypoint: string | undefined;
let prevAnthropicKey: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-cli-test-'));
  prevClaudeBin = process.env.CLAUDE_BIN;
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevClaudeCode = process.env.CLAUDECODE;
  prevClaudeEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;
  prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  process.env.STUDIO_TEST_ROOT = tmpRoot;
});

after(async () => {
  if (prevClaudeBin === undefined) delete process.env.CLAUDE_BIN;
  else process.env.CLAUDE_BIN = prevClaudeBin;
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  if (prevClaudeCode === undefined) delete process.env.CLAUDECODE;
  else process.env.CLAUDECODE = prevClaudeCode;
  if (prevClaudeEntrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
  else process.env.CLAUDE_CODE_ENTRYPOINT = prevClaudeEntrypoint;
  if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function createMockHost(project: StudioProject): StudioAgentHost {
  const defaultReport: DeckCheckReport = {
    checkedAt: new Date().toISOString(),
    total: project.slides.length,
    ok: true,
    problems: [],
    residue: [],
    warnings: [],
  };
  return {
    project,
    async saveProject() {
      await saveStudioProject(project);
    },
    async writeDeckAndSyncCanvas() {
      if (project.outline && project.slides.length > 0) {
        await writeDeckHtmlFromProject(project);
      }
    },
    pushRevision(_slide: StudioSlide, _reason: string) {},
    focusSlide() {},
    setProgress() {},
    async emitStateChanged() {},
    async inspectDeck(): Promise<DeckInspectionResult> {
      return {
        report: { ...defaultReport, total: project.slides.filter((s) => !s.skip).length },
        slotSizes: {},
      };
    },
    async captureSlideScreenshot() {
      return {
        slideLabel: '01 测试',
        mimeType: 'image/jpeg',
        base64Jpeg: Buffer.from('fake-jpeg').toString('base64'),
        width: 1280,
        height: 720,
      };
    },
    async generateSlotImages() {
      return { generated: 0, skippedUser: 0 };
    },
    async generateSingleSlideFromSpec() {
      throw new Error('not expected in outline test');
    },
  };
}

test('runStudioAgent with engine="claude-cli" streams deltas without duplication, strips nested env, calls MCP, and sums usage', async () => {
  const mockBin = path.join(tmpRoot, 'mock-claude-outline.mjs');
  const argsCapturePath = path.join(tmpRoot, 'claude-captured-args.json');
  const stdinCapturePath = path.join(tmpRoot, 'claude-captured-stdin.txt');
  const envCapturePath = path.join(tmpRoot, 'claude-captured-env.json');
  const mcpPathCapture = path.join(tmpRoot, 'claude-mcp-path.txt');
  const sysPromptCapturePath = path.join(tmpRoot, 'claude-sys-prompt.txt');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';

const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify(argv));
const sysFileIdx = argv.indexOf('--system-prompt-file');
if (sysFileIdx >= 0 && argv[sysFileIdx + 1]) {
  fs.writeFileSync(${JSON.stringify(sysPromptCapturePath)}, fs.readFileSync(argv[sysFileIdx + 1], 'utf8'));
}
fs.writeFileSync(${JSON.stringify(envCapturePath)}, JSON.stringify({
  CLAUDECODE: process.env.CLAUDECODE ?? null,
  CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
}));

let prompt = '';
for await (const chunk of process.stdin) {
  prompt += chunk.toString('utf8');
}
fs.writeFileSync(${JSON.stringify(stdinCapturePath)}, prompt);

const mcpIdx = argv.indexOf('--mcp-config');
if (mcpIdx < 0 || !argv[mcpIdx + 1]) {
  console.error('missing --mcp-config');
  process.exit(2);
}
const mcpConfigPath = argv[mcpIdx + 1];
fs.writeFileSync(${JSON.stringify(mcpPathCapture)}, mcpConfigPath);
const mcpCfg = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
const studioSrv = mcpCfg?.mcpServers?.studio;
if (!studioSrv || studioSrv.type !== 'http' || !studioSrv.url) {
  console.error('invalid studio MCP config');
  process.exit(2);
}
const mcpUrl = studioSrv.url;

const rpc = async (id, method, params) => {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(id === null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }),
  });
  if (id === null) return null;
  return res.json();
};

console.log(JSON.stringify({
  type: 'system',
  subtype: 'init',
  session_id: 'sess_mock_01',
  mcp_servers: [{ name: 'studio', status: 'connected' }],
}));

await rpc(0, 'initialize', { protocolVersion: '2025-06-18' });
await rpc(null, 'notifications/initialized');
const toolsRes = await rpc(1, 'tools/list', {});
if (!toolsRes?.result?.tools?.some((t) => t.name === 'write_outline')) {
  console.error('write_outline missing from MCP tools/list');
  process.exit(3);
}

console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }));
console.log(JSON.stringify({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '分析用户汇报需求，' } },
}));
console.log(JSON.stringify({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '准备写入结构化大纲。' } },
}));
console.log(JSON.stringify({
  type: 'assistant',
  message: {
    content: [{ type: 'thinking', thinking: '分析用户汇报需求，准备写入结构化大纲。' }],
    usage: { input_tokens: 400, output_tokens: 40 },
  },
}));

await rpc(2, 'tools/call', {
  name: 'update_todos',
  arguments: {
    todos: [{ id: 't1', content: '梳理汇报结构并生成大纲', status: 'in_progress' }],
  },
});

await rpc(3, 'tools/call', {
  name: 'write_outline',
  arguments: {
    projectName: '校园读书会 AI 平台汇报',
    brandName: '校刊制作组',
    audience: '学校信息中心主任',
    positioning: '大模型辅助决策，人工签字兜底',
    styleId: 'azure-white',
    talkSec: 900,
    qaSec: 300,
    slides: [
      {
        chapter: '封面',
        title: '校园读书会 AI 平台汇报',
        layoutId: 'cover',
        conclusion: '聚焦教学提效与安全可控',
        pointsMarkdown: '- 增强现有系统而非推倒重来',
        budgetSec: 30,
      },
      {
        chapter: '架构',
        title: '三层安全可信架构',
        layoutId: 'auto',
        conclusion: '全链路审计可追溯',
        pointsMarkdown: '- 接入层\\n- 模型层\\n- 审计层',
        budgetSec: 75,
      },
    ],
  },
});

await rpc(4, 'tools/call', {
  name: 'update_todos',
  arguments: {
    todos: [{ id: 't1', content: '梳理汇报结构并生成大纲', status: 'completed' }],
  },
});

console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }));
console.log(JSON.stringify({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '已为您梳理完成 ' } },
}));
console.log(JSON.stringify({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '2 页结构化大纲，请审阅确认。' } },
}));
console.log(JSON.stringify({
  type: 'assistant',
  message: {
    content: [{ type: 'text', text: '已为您梳理完成 2 页结构化大纲，请审阅确认。' }],
    usage: { input_tokens: 900, output_tokens: 180 },
  },
}));
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: 'sess_mock_01',
  result: '已为您梳理完成 2 页结构化大纲，请审阅确认。',
  usage: {
    input_tokens: 1000,
    cache_read_input_tokens: 200,
    cache_creation_input_tokens: 50,
    output_tokens: 180,
  },
}));
`;

  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  process.env.CLAUDE_BIN = mockBin;
  process.env.CLAUDECODE = '1';
  process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';

  const project: StudioProject = {
    id: 'claude-proj-1',
    title: '未命名方案',
    phase: 'intake',
    createdAt: '2026-11-17T07:00:00.000Z',
    updatedAt: '2026-11-17T07:00:00.000Z',
    deckVersion: 0,
    brief: { background: '示范学校技术部主任', notes: '', files: [] },
    slides: [],
    messages: [],
    revisions: {},
  };

  const liveUpdates: Array<StudioChatMessage | null> = [];
  const ac = new AbortController();

  const reply = await runStudioAgent({
    engine: 'claude-cli',
    host: createMockHost(project),
    mode: 'chat',
    userPrompt: '先出大纲',
    signal: ac.signal,
    onTurnUpdate: (turn) => liveUpdates.push(turn),
  });

  const capturedArgs = JSON.parse(await readFile(argsCapturePath, 'utf8')) as string[];
  assert.ok(capturedArgs.includes('-p'));
  assert.ok(capturedArgs.includes('stream-json'));
  assert.ok(capturedArgs.includes('--verbose'));
  assert.ok(capturedArgs.includes('--include-partial-messages'));
  // Default turn persists session so Turn 2 / nudges can resume via `--resume <session_id>`.
  assert.equal(capturedArgs.includes('--no-session-persistence'), false);
  assert.ok(capturedArgs.includes('--strict-mcp-config'));
  assert.ok(capturedArgs.includes('--mcp-config'));
  assert.ok(capturedArgs.includes('--allowedTools'));
  assert.ok(capturedArgs.includes('--disallowedTools'));
  assert.equal(capturedArgs.includes('--system-prompt'), false);
  const sysFileIdx = capturedArgs.indexOf('--system-prompt-file');
  assert.ok(sysFileIdx >= 0 && Boolean(capturedArgs[sysFileIdx + 1]));
  const capturedSysPrompt = await readFile(sysPromptCapturePath, 'utf8');
  assert.ok(capturedSysPrompt.includes('Claude Code CLI 执行环境说明'));
  await assert.rejects(() => access(capturedArgs[sysFileIdx + 1]));

  const capturedEnv = JSON.parse(await readFile(envCapturePath, 'utf8')) as {
    CLAUDECODE: string | null;
    CLAUDE_CODE_ENTRYPOINT: string | null;
  };
  assert.equal(capturedEnv.CLAUDECODE, null);
  assert.equal(capturedEnv.CLAUDE_CODE_ENTRYPOINT, null);

  const capturedPrompt = await readFile(stdinCapturePath, 'utf8');
  assert.ok(capturedPrompt.includes('先出大纲'));

  const mcpCfgPath = await readFile(mcpPathCapture, 'utf8');
  await assert.rejects(() => access(mcpCfgPath));

  assert.equal(reply.engine, 'claude-cli');
  assert.equal(reply.kind, 'outline-ready');
  assert.equal(reply.runStatus, 'done');
  assert.equal(reply.text, '已为您梳理完成 2 页结构化大纲，请审阅确认。');
  assert.equal(project.outline?.slides.length, 2);
  assert.equal(project.outline?.projectName, '校园读书会 AI 平台汇报');
  assert.deepEqual(reply.usage, {
    inputTokens: 1250,
    outputTokens: 180,
    totalTokens: 1430,
    cachedInputTokens: 200,
    cacheCreationTokens: 50,
  });
  assert.equal(reply.todos?.[0]?.status, 'completed');

  const thinkingSteps = (reply.steps ?? []).filter((s) => s.kind === 'thinking');
  assert.equal(thinkingSteps.length, 1);
  assert.equal(thinkingSteps[0].text, '分析用户汇报需求，准备写入结构化大纲。');
  assert.ok(reply.steps?.some((s) => s.kind === 'tool' && s.toolName === 'write_outline' && s.status === 'done'));
  assert.equal(liveUpdates.at(-1), null);
});

test('runStudioAgent with engine="claude-cli" aborts cleanly, deletes MCP config, and closes loopback server', async () => {
  const mockBin = path.join(tmpRoot, 'mock-claude-hang.mjs');
  const capturedMcpFile = path.join(tmpRoot, 'abort-mcp-file.txt');
  const capturedMcpUrl = path.join(tmpRoot, 'abort-mcp-url.txt');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
const mcpIdx = argv.indexOf('--mcp-config');
const mcpFile = argv[mcpIdx + 1];
const mcpCfg = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
fs.writeFileSync(${JSON.stringify(capturedMcpFile)}, mcpFile);
fs.writeFileSync(${JSON.stringify(capturedMcpUrl)}, mcpCfg.mcpServers.studio.url);
setTimeout(() => {}, 60000);
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  process.env.CLAUDE_BIN = mockBin;

  const project: StudioProject = {
    id: 'claude-proj-abort',
    title: '中止测试',
    phase: 'intake',
    createdAt: '2026-11-17T07:00:00.000Z',
    updatedAt: '2026-11-17T07:00:00.000Z',
    deckVersion: 0,
    brief: { background: '', notes: '', files: [] },
    slides: [],
    messages: [],
    revisions: {},
  };

  const ac = new AbortController();
  const runPromise = runStudioAgent({
    engine: 'claude-cli',
    host: createMockHost(project),
    mode: 'chat',
    userPrompt: '生成汇报',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });

  // Wait until the spawned child process has started and captured the temp MCP config & URL before aborting.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      await access(capturedMcpUrl);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  ac.abort();

  const reply = await runPromise;

  assert.equal(reply.engine, 'claude-cli');
  assert.equal(reply.runStatus, 'stopped');
  assert.ok(reply.text.includes('停止'));

  const mcpFilePath = await readFile(capturedMcpFile, 'utf8');
  const mcpUrl = await readFile(capturedMcpUrl, 'utf8');
  await assert.rejects(() => access(mcpFilePath));
  await assert.rejects(() => fetch(mcpUrl, { method: 'POST', body: '{}' }));
});

test('generateJsonViaClaudeCli passes strict schema and parses structured_output and fallback result JSON', async () => {
  const mockBin = path.join(tmpRoot, 'mock-claude-json.mjs');
  const schemaArgCapture = path.join(tmpRoot, 'claude-json-schema.json');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
const schemaIdx = argv.indexOf('--json-schema');
if (schemaIdx < 0 || !argv[schemaIdx + 1]) process.exit(2);
const schema = JSON.parse(argv[schemaIdx + 1]);
fs.writeFileSync(${JSON.stringify(schemaArgCapture)}, JSON.stringify(schema));
if (schema.type !== 'object' || schema.additionalProperties !== false) process.exit(3);

let userInput = '';
for await (const chunk of process.stdin) {
  userInput += chunk.toString('utf8');
}

const payload = { summary: '已压缩溢出文案', sectionHtml: '<section>ok</section>' };
if (userInput.includes('USE_RESULT_STRING')) {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify(payload),
    usage: { input_tokens: 100, cache_read_input_tokens: 800, output_tokens: 60 },
  }));
} else {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    structured_output: payload,
    usage: { input_tokens: 100, cache_read_input_tokens: 800, output_tokens: 60 },
  }));
}
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  process.env.CLAUDE_BIN = mockBin;

  const geminiSchema = {
    type: 'OBJECT',
    propertyOrdering: ['summary', 'sectionHtml'],
    properties: {
      summary: { type: 'STRING' },
      sectionHtml: { type: 'STRING' },
    },
    required: ['summary'],
  };

  let capturedJsonUsage: unknown = null;
  const resStructured = await generateJsonViaClaudeCli<{ summary: string; sectionHtml: string }>(
    'System instructions',
    'USE_STRUCTURED_OUTPUT',
    geminiSchema,
    { onUsage: (u) => { capturedJsonUsage = u; } },
  );
  assert.equal(resStructured.summary, '已压缩溢出文案');
  assert.equal(resStructured.sectionHtml, '<section>ok</section>');
  assert.deepEqual(capturedJsonUsage, {
    inputTokens: 900,
    outputTokens: 60,
    totalTokens: 960,
    cachedInputTokens: 800,
  });

  const capturedSchema = JSON.parse(await readFile(schemaArgCapture, 'utf8')) as Record<string, unknown>;
  assert.equal(capturedSchema.type, 'object');
  assert.equal(capturedSchema.additionalProperties, false);
  assert.equal('propertyOrdering' in capturedSchema, false);
  assert.deepEqual(capturedSchema.required, ['summary', 'sectionHtml']);

  const resFallback = await generateJsonViaClaudeCli<{ summary: string; sectionHtml: string }>(
    'System instructions',
    'USE_RESULT_STRING',
    geminiSchema,
  );
  assert.equal(resFallback.summary, '已压缩溢出文案');
  assert.equal(resFallback.sectionHtml, '<section>ok</section>');
});

test('testStudioAgentChannel({ engine: "claude-cli" }) checks version and auth status cleanly', async () => {
  const mockAuthOk = path.join(tmpRoot, 'mock-claude-auth-ok.mjs');
  const okScript = `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.com' }));
  process.exit(0);
}
process.exit(1);
`;
  await writeFile(mockAuthOk, okScript, 'utf8');
  await chmod(mockAuthOk, 0o755);

  const okRes = await testStudioAgentChannel({
    engine: 'claude-cli',
    claudeBin: mockAuthOk,
    claudeModel: 'sonnet',
  });
  assert.equal(okRes.ok, true);
  assert.ok(okRes.detail.includes('2.1.0 (Claude Code)'));
  assert.ok(okRes.detail.includes('claude.ai'));
  assert.ok(okRes.detail.includes('模型 sonnet'));

  const mockAuthFail = path.join(tmpRoot, 'mock-claude-auth-fail.mjs');
  const failScript = `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: false, authMethod: 'none' }));
  process.exit(1);
}
process.exit(1);
`;
  await writeFile(mockAuthFail, failScript, 'utf8');
  await chmod(mockAuthFail, 0o755);

  const savedKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await assert.rejects(
      () => testStudioAgentChannel({ engine: 'claude-cli', claudeBin: mockAuthFail }),
      /claude auth login/,
    );
  } finally {
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
  }
});

test('runStudioAgent with engine="claude-cli" reuses session_id via --resume across turns and sends only delta prompt', async () => {
  const mockBin = path.join(tmpRoot, 'mock-claude-resume.mjs');
  const logPath = path.join(tmpRoot, 'claude-resume-log.jsonl');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk.toString('utf8');
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, prompt }) + '\\n');
const resumeIdx = argv.indexOf('--resume');
const sid = resumeIdx >= 0 ? argv[resumeIdx + 1] : 'sess_claude_reuse_1';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, mcp_servers: [{ name: 'studio', status: 'connected' }] }));
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: sid,
  result: resumeIdx >= 0 ? '已复用会话继续精修。' : '第一轮完成。',
  usage: { input_tokens: 200, cache_read_input_tokens: resumeIdx >= 0 ? 5000 : 0, output_tokens: 50 },
}));
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  process.env.CLAUDE_BIN = mockBin;

  const bigBrief = '大段静态背景资料文本，不应在第二轮重复发送。'.repeat(80);
  const project: StudioProject = {
    id: 'claude-resume-proj',
    title: '复用测试',
    phase: 'intake',
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
    deckVersion: 0,
    brief: { background: '技术部', notes: '', files: [{ name: '资料.md', chars: bigBrief.length, text: bigBrief }] },
    slides: [],
    messages: [],
    revisions: {},
  };

  const ac = new AbortController();
  const r1 = await runStudioAgent({
    engine: 'claude-cli',
    host: createMockHost(project),
    mode: 'chat',
    userPrompt: '第一轮分析资料',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.equal(r1.text, '第一轮完成。');

  const r2 = await runStudioAgent({
    engine: 'claude-cli',
    host: createMockHost(project),
    mode: 'chat',
    userPrompt: '第二轮微调重点',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.equal(r2.text, '已复用会话继续精修。');
  assert.equal(r2.usage?.cachedInputTokens, 5000);

  const lines = (await readFile(logPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; prompt: string });
  assert.equal(lines.length, 2);
  assert.equal(lines[0].argv.includes('--resume'), false);
  assert.ok(lines[0].prompt.includes('已挂载参考文档全文'));
  const resumeIdx = lines[1].argv.indexOf('--resume');
  assert.ok(resumeIdx >= 0 && lines[1].argv[resumeIdx + 1] === 'sess_claude_reuse_1');
  assert.ok(!lines[1].prompt.includes('已挂载参考文档全文'));
  assert.ok(lines[1].prompt.includes('第二轮微调重点'));
});

test('P2: claude-cli always passes --system-prompt-file (even for short leading-dash prompts) and cleans up temp file', async () => {
  const jsonCapturePath = path.join(tmpRoot, 'sysfile-json-capture.json');
  const turnCapturePath = path.join(tmpRoot, 'sysfile-turn-capture.json');
  const mockBin = path.join(tmpRoot, 'mock-claude-sysfile.mjs');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';

const argv = process.argv.slice(2);
const sysIdx = argv.indexOf('--system-prompt-file');
const sysFilePath = sysIdx >= 0 ? argv[sysIdx + 1] : null;
const sysContent = sysFilePath ? fs.readFileSync(sysFilePath, 'utf8') : null;
const sysMode = sysFilePath ? (fs.statSync(sysFilePath).mode & 0o777) : null;
const isStream = argv.includes('stream-json');
const outPath = isStream ? ${JSON.stringify(turnCapturePath)} : ${JSON.stringify(jsonCapturePath)};
fs.writeFileSync(outPath, JSON.stringify({ argv, sysFilePath, sysContent, sysMode }));

if (isStream) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-1', result: 'ok' }));
} else {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { ok: true } }));
}
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);

  const trickyPrompt = '--dangerously-skip-permissions\nSystem instructions starting with dash';

  const jsonRes = await generateJsonViaClaudeCli<{ ok: boolean }>(
    trickyPrompt,
    'return ok',
    { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    { claudeBin: mockBin, timeoutMs: 5000 },
  );
  assert.deepEqual(jsonRes, { ok: true });
  const jsonCap = JSON.parse(await readFile(jsonCapturePath, 'utf8')) as {
    argv: string[];
    sysFilePath: string | null;
    sysContent: string | null;
    sysMode: number | null;
  };
  assert.equal(jsonCap.argv.includes('--system-prompt'), false);
  assert.ok(jsonCap.sysFilePath && jsonCap.sysContent?.startsWith(trickyPrompt));
  if (process.platform !== 'win32') assert.equal(jsonCap.sysMode, 0o600);
  await assert.rejects(() => access(jsonCap.sysFilePath!));

  const turnRes = await runClaudeExecTurn({
    claudeBin: mockBin,
    mcpUrl: 'http://127.0.0.1:9/mcp',
    toolNames: ['read_slide'],
    systemPrompt: trickyPrompt,
    prompt: 'hi',
    timeoutMs: 5000,
  });
  assert.equal(turnRes.text, 'ok');
  const turnCap = JSON.parse(await readFile(turnCapturePath, 'utf8')) as {
    argv: string[];
    sysFilePath: string | null;
    sysContent: string | null;
    sysMode: number | null;
  };
  assert.equal(turnCap.argv.includes('--system-prompt'), false);
  assert.ok(turnCap.sysFilePath && turnCap.sysContent === trickyPrompt);
  if (process.platform !== 'win32') assert.equal(turnCap.sysMode, 0o600);
  await assert.rejects(() => access(turnCap.sysFilePath!));
});
