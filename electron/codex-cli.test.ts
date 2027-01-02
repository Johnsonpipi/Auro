import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { buildCodexResumeArgs, generateJsonViaCodexCli, startStudioMcpServer, toStrictJsonSchema } from './codex-cli';
import type { DeckInspectionResult } from './html-deck-inspector';
import { runStudioAgent, type StudioAgentHost } from './studio-agent';
import { saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import type { DeckCheckReport, StudioChatMessage, StudioProject, StudioSlide } from './types';

let tmpRoot = '';
let prevCodexBin: string | undefined;
let prevStudioRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-cli-test-'));
  prevCodexBin = process.env.CODEX_BIN;
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  process.env.STUDIO_TEST_ROOT = tmpRoot;
});

after(async () => {
  if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = prevCodexBin;
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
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

test('toStrictJsonSchema normalizes Gemini-style schemas to strict lowercase JSON Schema', () => {
  const geminiSchema = {
    type: 'OBJECT',
    propertyOrdering: ['reply', 'count', 'slides'],
    properties: {
      reply: { type: 'STRING', description: 'short reply' },
      count: { type: 'INTEGER' },
      ok: { type: 'BOOLEAN' },
      slides: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          propertyOrdering: ['title'],
          properties: {
            title: { type: 'STRING' },
            styleId: { type: 'STRING', enum: ['azure-white', 'navy-red-paper'] },
          },
          required: ['title'],
        },
      },
    },
    required: ['reply'],
  };

  const strict = toStrictJsonSchema(geminiSchema);
  assert.equal(strict.type, 'object');
  assert.equal(strict.additionalProperties, false);
  assert.equal('propertyOrdering' in strict, false);
  assert.deepEqual(strict.required, ['reply', 'count', 'ok', 'slides']);

  const props = strict.properties as Record<string, Record<string, unknown>>;
  assert.equal(props.reply.type, 'string');
  assert.equal(props.reply.description, 'short reply');
  assert.equal(props.count.type, 'integer');
  assert.equal(props.ok.type, 'boolean');
  assert.equal(props.slides.type, 'array');

  const itemSchema = props.slides.items as Record<string, unknown>;
  assert.equal(itemSchema.type, 'object');
  assert.equal(itemSchema.additionalProperties, false);
  assert.equal('propertyOrdering' in itemSchema, false);
  assert.deepEqual(itemSchema.required, ['title', 'styleId']);
  const itemProps = itemSchema.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(itemProps.styleId.enum, ['azure-white', 'navy-red-paper']);
});

test('startStudioMcpServer handles initialize, notifications, tools/list, tools/call (with image), GET 405, and 404', async () => {
  const server = await startStudioMcpServer(
    [
      {
        name: 'view_slide_screenshot',
        description: 'View screenshot',
        parameters: {
          type: 'object',
          properties: {
            slideNumber: { type: 'integer', description: '1-based slide index' },
          },
          required: ['slideNumber'],
        },
      },
      { name: 'edit_chart', description: 'Edit a chart', parameters: { type: 'object', properties: {} } },
      { name: 'edit_slide', description: 'Edit a slide', parameters: { type: 'object', properties: {} } },
    ],
    async (call) => ({
      callId: call.id,
      name: call.name,
      output: { ok: true, slideNumber: call.args.slideNumber },
      image: { mimeType: 'image/jpeg', data: Buffer.from('jpg-bytes').toString('base64') },
    }),
  );

  try {
    const parsedUrl = new URL(server.url);
    const badPathRes = await fetch(`${parsedUrl.origin}/mcp/wrong`);
    assert.equal(badPathRes.status, 404);

    const getRes = await fetch(server.url, { method: 'GET' });
    assert.equal(getRes.status, 405);

    const initRes = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      }),
    });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    assert.equal(initJson.result.protocolVersion, '2025-06-18');
    assert.equal(initJson.result.serverInfo.name, 'aside-studio');

    const notifRes = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    const listRes = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> };
    };
    const hints = Object.fromEntries(listJson.result.tools.map(t => [t.name, t.annotations.readOnlyHint]));
    assert.deepEqual(hints, { view_slide_screenshot: true, edit_chart: false, edit_slide: false });

    const callRes = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'view_slide_screenshot', arguments: { slideNumber: 2 } },
      }),
    });
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
    };
    assert.equal(callJson.result.content.length, 2);
    assert.equal(callJson.result.content[0].type, 'text');
    assert.deepEqual(JSON.parse(callJson.result.content[0].text!), { ok: true, slideNumber: 2 });
    assert.equal(callJson.result.content[1].type, 'image');
    assert.equal(callJson.result.content[1].mimeType, 'image/jpeg');
  } finally {
    await server.close();
  }
});

test('runStudioAgent with engine="codex-cli" drives loopback MCP tools, records steps/todos/usage, and isolates codex', async () => {
  const mockBin = path.join(tmpRoot, 'mock-codex-outline.mjs');
  const argsCapturePath = path.join(tmpRoot, 'captured-args.json');
  const stdinCapturePath = path.join(tmpRoot, 'captured-stdin.txt');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';

const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify(argv));

let prompt = '';
for await (const chunk of process.stdin) {
  prompt += chunk.toString('utf8');
}
fs.writeFileSync(${JSON.stringify(stdinCapturePath)}, prompt);

const cfgArg = argv.find((a) => a.includes('mcp_servers.studio='));
if (!cfgArg) {
  console.error('missing mcp_servers.studio config');
  process.exit(2);
}
const urlMatch = cfgArg.match(/url="([^"]+)"/);
const mcpUrl = urlMatch?.[1];
if (!mcpUrl) {
  console.error('missing mcpUrl');
  process.exit(2);
}

const rpc = async (id, method, params) => {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(id === null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }),
  });
  if (id === null) return null;
  return res.json();
};

console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_mock_01' }));
console.log(JSON.stringify({ type: 'turn.started' }));

await rpc(0, 'initialize', { protocolVersion: '2025-06-18' });
await rpc(null, 'notifications/initialized');
const toolsRes = await rpc(1, 'tools/list', {});
if (!toolsRes?.result?.tools?.some((t) => t.name === 'write_outline')) {
  console.error('write_outline missing from MCP tools/list');
  process.exit(3);
}

console.log(JSON.stringify({
  type: 'item.updated',
  item: { id: 'rs_1', type: 'reasoning', text: '分析用户汇报需求，' }
}));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { id: 'rs_1', type: 'reasoning', text: '分析用户汇报需求，准备写入结构化大纲。' }
}));

await rpc(2, 'tools/call', {
  name: 'update_todos',
  arguments: {
    todos: [
      { id: 't1', content: '梳理汇报结构并生成大纲', status: 'in_progress' },
    ],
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
    todos: [
      { id: 't1', content: '梳理汇报结构并生成大纲', status: 'completed' },
    ],
  },
});

console.log(JSON.stringify({
  type: 'item.updated',
  item: { id: 'msg_1', type: 'agent_message', text: '已为您梳理完成' }
}));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { id: 'msg_1', type: 'agent_message', text: '已为您梳理完成 2 页结构化大纲，请审阅确认。' }
}));
console.log(JSON.stringify({
  type: 'turn.completed',
  usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 180 }
}));
`;

  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  process.env.CODEX_BIN = mockBin;

  const project: StudioProject = {
    id: 'codex-proj-1',
    title: '未命名方案',
    phase: 'intake',
    createdAt: '2026-11-17T06:00:00.000Z',
    updatedAt: '2026-11-17T06:00:00.000Z',
    deckVersion: 0,
    brief: { background: '示范学校技术部主任', notes: '', files: [] },
    slides: [],
    messages: [],
    revisions: {},
  };

  const liveUpdates: Array<StudioChatMessage | null> = [];
  const ac = new AbortController();

  const reply = await runStudioAgent({
    engine: 'codex-cli',
    host: createMockHost(project),
    mode: 'chat',
    userPrompt: '先出大纲',
    signal: ac.signal,
    onTurnUpdate: (turn) => liveUpdates.push(turn),
  });

  const capturedArgs = JSON.parse(await readFile(argsCapturePath, 'utf8')) as string[];
  // Default turn persists thread so Turn 2 / nudges can resume via `codex exec resume <thread_id>`.
  assert.equal(capturedArgs.includes('--ephemeral'), false);
  assert.ok(capturedArgs.includes('--ignore-user-config'));
  assert.ok(capturedArgs.includes('--ignore-rules'));
  assert.ok(capturedArgs.includes('-s'));
  assert.ok(capturedArgs.includes('read-only'));
  assert.ok(capturedArgs.some((a) => a.includes('default_tools_approval_mode="approve"')));
  assert.equal(capturedArgs.at(-1), '-');

  const capturedPrompt = await readFile(stdinCapturePath, 'utf8');
  assert.ok(capturedPrompt.includes('Codex CLI 执行环境说明'));
  assert.ok(capturedPrompt.includes('先出大纲'));

  assert.equal(reply.engine, 'codex-cli');
  assert.equal(reply.kind, 'outline-ready');
  assert.equal(reply.runStatus, 'done');
  assert.equal(reply.text, '已为您梳理完成 2 页结构化大纲，请审阅确认。');
  assert.equal(project.outline?.slides.length, 2);
  assert.equal(project.outline?.projectName, '校园读书会 AI 平台汇报');
  assert.deepEqual(reply.usage, {
    inputTokens: 1200,
    outputTokens: 180,
    totalTokens: 1380,
    cachedInputTokens: 400,
  });
  assert.equal(reply.todos?.[0]?.status, 'completed');
  assert.ok(reply.steps?.some((s) => s.kind === 'thinking' && s.text.includes('分析用户汇报需求')));
  assert.ok(reply.steps?.some((s) => s.kind === 'tool' && s.toolName === 'write_outline' && s.status === 'done'));
  assert.equal(liveUpdates.at(-1), null);
});

test('runStudioAgent with engine="codex-cli" aborts cleanly and tears down child process', async () => {
  const mockBin = path.join(tmpRoot, 'mock-codex-hang.mjs');
  const script = `#!/usr/bin/env node
setTimeout(() => {}, 60000);
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  process.env.CODEX_BIN = mockBin;

  const project: StudioProject = {
    id: 'codex-proj-abort',
    title: '中止测试',
    phase: 'intake',
    createdAt: '2026-11-17T06:00:00.000Z',
    updatedAt: '2026-11-17T06:00:00.000Z',
    deckVersion: 0,
    brief: { background: '', notes: '', files: [] },
    slides: [],
    messages: [],
    revisions: {},
  };

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);

  const reply = await runStudioAgent({
    engine: 'codex-cli',
    host: createMockHost(project),
    mode: 'chat',
    userPrompt: '生成汇报',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });

  assert.equal(reply.engine, 'codex-cli');
  assert.equal(reply.runStatus, 'stopped');
  assert.ok(reply.text.includes('停止'));
});

test('generateJsonViaCodexCli passes strict schema and parses structured JSON output', async () => {
  const mockBin = path.join(tmpRoot, 'mock-codex-json.mjs');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
const schemaIdx = argv.indexOf('--output-schema');
const outIdx = argv.indexOf('-o');
if (schemaIdx < 0 || outIdx < 0) process.exit(2);
const schema = JSON.parse(fs.readFileSync(argv[schemaIdx + 1], 'utf8'));
if (schema.type !== 'object' || schema.additionalProperties !== false) process.exit(3);
const payload = { summary: '已压缩溢出文案', sectionHtml: '<section>ok</section>' };
fs.writeFileSync(argv[outIdx + 1], JSON.stringify(payload), 'utf8');
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: JSON.stringify(payload) } }));
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  process.env.CODEX_BIN = mockBin;

  const res = await generateJsonViaCodexCli<{ summary: string; sectionHtml: string }>(
    'System instructions',
    'User request',
    {
      type: 'OBJECT',
      propertyOrdering: ['summary', 'sectionHtml'],
      properties: {
        summary: { type: 'STRING' },
        sectionHtml: { type: 'STRING' },
      },
      required: ['summary', 'sectionHtml'],
    },
  );

  assert.equal(res.summary, '已压缩溢出文案');
  assert.equal(res.sectionHtml, '<section>ok</section>');
});

test('runStudioAgent with engine="codex-cli" reuses thread_id via `codex exec resume` across turns', async () => {
  const mockBin = path.join(tmpRoot, 'mock-codex-resume.mjs');
  const logPath = path.join(tmpRoot, 'codex-resume-log.jsonl');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk.toString('utf8');
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, prompt }) + '\\n');
const isResume = argv[0] === 'exec' && argv[1] === 'resume';
const tid = isResume ? argv[argv.length - 2] : 'thr_codex_reuse_1';
console.log(JSON.stringify({ type: 'thread.started', thread_id: tid }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: isResume ? '已复用 Codex 线程。' : '首轮完成。' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 4000, cached_input_tokens: isResume ? 3500 : 0, output_tokens: 60 } }));
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  process.env.CODEX_BIN = mockBin;

  const bigBrief = '大段静态背景资料文本，不应在第二轮重复发送。'.repeat(80);
  const project: StudioProject = {
    id: 'codex-resume-proj',
    title: 'Codex 复用测试',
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
    engine: 'codex-cli',
    host: createMockHost(project),
    mode: 'chat',
    userPrompt: '第一轮分析资料',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.equal(r1.text, '首轮完成。');

  const r2 = await runStudioAgent({
    engine: 'codex-cli',
    host: createMockHost(project),
    mode: 'chat',
    userPrompt: '第二轮微调重点',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.equal(r2.text, '已复用 Codex 线程。');
  assert.equal(r2.usage?.cachedInputTokens, 3500);

  const lines = (await readFile(logPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; prompt: string });
  assert.equal(lines.length, 2);
  assert.equal(lines[0].argv[1] === 'resume', false);
  assert.ok(lines[0].prompt.includes('已挂载参考文档全文'));
  assert.equal(lines[1].argv[0], 'exec');
  assert.equal(lines[1].argv[1], 'resume');
  assert.equal(lines[1].argv[lines[1].argv.length - 2], 'thr_codex_reuse_1');
  assert.ok(!lines[1].prompt.includes('已挂载参考文档全文'));
  assert.ok(lines[1].prompt.includes('第二轮微调重点'));
});

test('P2: codex-cli validates MCP request body as plain object (HTTP 400 -32600) and rejects unsafe threadIds', async () => {
  const okArgs = buildCodexResumeArgs('thread_abc-123:45.6', 'mcp_servers.studio.url="http://127.0.0.1:1/mcp"');
  assert.ok(okArgs.includes('thread_abc-123:45.6'));

  for (const badId of ['', '   ', '--dangerously-bypass-approvals', '-m', 'id with space', '../escape', 'abc;rm -rf /']) {
    assert.throws(
      () => buildCodexResumeArgs(badId, 'mcp_servers.studio.url="http://127.0.0.1:1/mcp"'),
      /Invalid Codex threadId/,
      `threadId ${JSON.stringify(badId)} must be rejected`,
    );
  }

  const srv = await startStudioMcpServer([], async (call) => ({ callId: call.id, name: call.name, output: { ok: true } }));
  try {
    for (const payload of ['null', '[]', '"hello"', '42', 'true']) {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });
      assert.equal(res.status, 400, `payload ${payload} should return HTTP 400`);
      const json = (await res.json()) as { error?: { code?: number } };
      assert.equal(json.error?.code, -32600, `payload ${payload} should return JSON-RPC -32600`);
    }

    const pingRes = await fetch(srv.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(pingRes.status, 200);
  } finally {
    await srv.close();
  }
});
