import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  decideAgyPermission,
  isAllowedStudioAcpTool,
  listAgyModels,
  openAgyAcpSession,
} from './agy-cli';
import { generateJsonViaClaudeCli, runClaudeExecTurn } from './claude-cli';
import { buildCodexResumeArgs, startStudioMcpServer } from './codex-cli';
import { generateJson as generateGeminiJson } from './gemini';
import { resetGeminiExplicitCacheForTest } from './gemini-cache';
import { generateOpenAiJson, resetOpenAiJsonCapsForTest } from './llm';
import {
  buildGeminiContents,
  createOpenAiStreamAccumulator,
  parseToolArgs,
  resetAgentCapabilityCachesForTest,
  runAgentTurn,
} from './llm-agent';
import { LlmError, parseModelJson, stripThinking } from './llm-json';

function sseResponse(frames: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) {
        controller.enqueue(encoder.encode(f));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function stallingSseResponse(onCancel: () => void): Response {
  const stream = new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never enqueue or close to simulate a half-open stalled SSE connection
    },
    cancel() {
      onCancel();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

// ── 1. [P1-2] agy-cli.ts: fail-closed approval mode enforcement ─────────────

test('P1-2: openAgyAcpSession fails closed when default mode is unavailable, switching fails, or configOptions does not confirm default', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-audit-agy-mode-'));
  try {
    const mockBin = path.join(tmpRoot, 'mock-agy-mode.mjs');
    const script = `#!/usr/bin/env node
import readline from 'node:readline';

const scenario = process.env.MOCK_MODE_SCENARIO || 'unavailable';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    const options = scenario === 'unavailable'
      ? [{ value: 'auto', name: 'Auto' }, { value: 'accept-edits', name: 'Accept Edits' }]
      : [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }];
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-mode-test',
        configOptions: [{ id: 'mode', category: 'mode', currentValue: 'auto', options }],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (scenario === 'rpc-error') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'mode locked by enterprise policy' } });
      return;
    }
    if (scenario === 'unconfirmed') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [{
            id: 'mode',
            category: 'mode',
            currentValue: 'auto',
            options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }],
          }],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [{
          id: 'mode',
          category: 'mode',
          currentValue: 'default',
          options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }],
        }],
      },
    });
  }
});
`;
    await writeFile(mockBin, script, 'utf8');
    await chmod(mockBin, 0o755);

    const prevScenario = process.env.MOCK_MODE_SCENARIO;
    try {
      for (const scenario of ['unavailable', 'rpc-error', 'unconfirmed'] as const) {
        process.env.MOCK_MODE_SCENARIO = scenario;
        await assert.rejects(
          () =>
            openAgyAcpSession({
              agyBin: mockBin,
              mcpUrl: 'http://127.0.0.1:9/mcp',
              toolNames: ['read_slide'],
              systemPrompt: 'sys',
              timeoutMs: 3000,
            }),
          /Antigravity CLI \(ACP\) 执行失败/,
          `scenario "${scenario}" must fail closed`,
        );
      }

      process.env.MOCK_MODE_SCENARIO = 'confirmed';
      const session = await openAgyAcpSession({
        agyBin: mockBin,
        mcpUrl: 'http://127.0.0.1:9/mcp',
        toolNames: ['read_slide'],
        systemPrompt: 'sys',
        timeoutMs: 3000,
      });
      assert.equal(session.isAlive(), true);
      await session.close();
    } finally {
      if (prevScenario === undefined) delete process.env.MOCK_MODE_SCENARIO;
      else process.env.MOCK_MODE_SCENARIO = prevScenario;
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

// ── 2. [P1-3] agy-cli.ts: runPrompt timeout teardown & post-turn permission cancellation ──

test('P1-3: timed-out runPrompt sends session/cancel, sets isAlive()=false, and cancels late permission requests', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-audit-agy-timeout-'));
  try {
    const capturePath = path.join(tmpRoot, 'capture.json');
    const mockBin = path.join(tmpRoot, 'mock-agy-timeout.mjs');
    const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const captured = { sawCancel: false, latePermOutcome: null };
const save = () => fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(captured));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 'perm-late') {
    captured.latePermOutcome = msg.result?.outcome ?? null;
    save();
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-timeout-1',
        configOptions: [{ id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }],
      },
    });
    return;
  }
  if (msg.method === 'session/cancel') {
    captured.sawCancel = true;
    save();
    // Immediately emit a late permission request for an otherwise-allowed studio tool;
    // client must cancel it because runPrompt has already timed out / torn down.
    send({
      jsonrpc: '2.0',
      id: 'perm-late',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-timeout-1',
        toolCall: { toolCallId: 'tc-late', name: 'mcp__studio__read_slide' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    // Stall past timeoutMs without responding
    save();
  }
});
`;
    await writeFile(mockBin, script, 'utf8');
    await chmod(mockBin, 0o755);

    const session = await openAgyAcpSession({
      agyBin: mockBin,
      mcpUrl: 'http://127.0.0.1:9/mcp',
      toolNames: ['read_slide'],
      systemPrompt: 'sys',
      timeoutMs: 3000,
    });
    assert.equal(session.isAlive(), true);

    await assert.rejects(
      () => session.runPrompt({ prompt: 'hang now', timeoutMs: 120 }),
      /超时/,
    );
    assert.equal(session.isAlive(), false, 'session.isAlive() must become false immediately on runPrompt timeout');

    // Allow flush window for mock child to record session/cancel + late permission response before teardown
    await new Promise((r) => setTimeout(r, 250));
    await session.close();

    const captured = JSON.parse(await readFile(capturePath, 'utf8')) as {
      sawCancel: boolean;
      latePermOutcome: { outcome?: string } | null;
    };
    assert.equal(captured.sawCancel, true, 'must send session/cancel on runPrompt timeout');
    assert.deepEqual(
      captured.latePermOutcome,
      { outcome: 'cancelled' },
      'late permission request after timeout must be cancelled',
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

// ── 3. [P1-17] llm-agent.ts: buildGeminiContents functionCall.id parity ─────

test('P1-17: buildGeminiContents emits matching functionCall.id for OpenAI->Gemini switch and omits mismatched ids', () => {
  // OpenAI -> Gemini switch (assistant has toolCalls without geminiParts)
  const switched = buildGeminiContents([
    { role: 'user', text: 'check slide 1' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        { id: 'call_openai_1', name: 'read_slide', args: { slideNumber: 1 } },
        { id: 'gcall_local_2', name: 'get_deck_status', args: {} },
      ],
    },
    {
      role: 'tool',
      results: [
        { callId: 'call_openai_1', name: 'read_slide', output: { ok: true } },
        { callId: 'gcall_local_2', name: 'get_deck_status', output: { ok: true } },
      ],
    },
  ]);

  const modelParts = switched[1].parts as Array<{ functionCall?: { id?: string; name?: string } }>;
  const toolParts = switched[2].parts as Array<{ functionResponse?: { id?: string; name?: string } }>;

  assert.equal(modelParts[0].functionCall?.id, 'call_openai_1');
  assert.equal(toolParts[0].functionResponse?.id, 'call_openai_1');
  assert.equal('id' in (modelParts[1].functionCall ?? {}), false);
  assert.equal('id' in (toolParts[1].functionResponse ?? {}), false);

  // Assistant with geminiParts whose functionCall had NO id: tool response must not emit mismatched id
  const noIdGemini = buildGeminiContents([
    { role: 'user', text: 'inspect' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'synthetic_external_id', name: 'read_slide', args: {} }],
      geminiParts: [{ functionCall: { name: 'read_slide', args: {} } }],
    },
    {
      role: 'tool',
      results: [{ callId: 'synthetic_external_id', name: 'read_slide', output: { ok: true } }],
    },
  ]);
  const noIdToolParts = noIdGemini[2].parts as Array<{ functionResponse?: { id?: string } }>;
  assert.equal('id' in (noIdToolParts[0].functionResponse ?? {}), false);
});

// ── 4. [P1-18] gemini.ts & llm.ts: SSE chunk idle timeout ───────────────────

test('P1-18: gemini.ts (tool-JSON & fast SSE) and llm.ts (fast SSE) abort stalled streams on chunk idle timeout', async () => {
  // 4a. Gemini tool-JSON stream (streamOnceToolOrJson — triggered when !fast && 2+ parts with leading text)
  let geminiToolCancelled = false;
  await assert.rejects(
    () =>
      generateGeminiJson(
        'gemini-2.5-flash',
        'sys',
        [{ text: 'static prefix' }, { text: 'hello' }],
        { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
        {
          apiKey: 'test-key',
          baseUrl: 'https://generativelanguage.googleapis.com',
          streamIdleTimeoutMs: 70,
          fetchImpl: async () => stallingSseResponse(() => { geminiToolCancelled = true; }),
        },
      ),
    (err: unknown) =>
      err instanceof LlmError &&
      err.status === 504 &&
      Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
  );
  assert.equal(geminiToolCancelled, true);

  // 4b. Gemini fast streaming (streamOnce)
  let geminiFastCancelled = false;
  await assert.rejects(
    () =>
      generateGeminiJson(
        'gemini-2.5-flash',
        'sys',
        [{ text: 'hello' }],
        { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
        {
          fast: true,
          apiKey: 'test-key',
          baseUrl: 'https://generativelanguage.googleapis.com',
          streamIdleTimeoutMs: 70,
          fetchImpl: async () => stallingSseResponse(() => { geminiFastCancelled = true; }),
        },
      ),
    (err: unknown) =>
      err instanceof LlmError &&
      err.status === 504 &&
      Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
  );
  assert.equal(geminiFastCancelled, true);

  // 4c. OpenAI fast streaming (streamOpenAiOnce in llm.ts)
  resetOpenAiJsonCapsForTest();
  let openAiCancelled = false;
  await assert.rejects(
    () =>
      generateOpenAiJson(
        'gpt-4o',
        'sys',
        [{ text: 'hello' }],
        { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
        {
          fast: true,
          apiKey: 'test-key',
          baseUrl: 'https://api.openai.com/v1',
          streamIdleTimeoutMs: 70,
          fetchImpl: async () => stallingSseResponse(() => { openAiCancelled = true; }),
        },
      ),
    (err: unknown) =>
      err instanceof LlmError &&
      err.status === 504 &&
      Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
  );
  assert.equal(openAiCancelled, true);
});

// ── 5. [P2] agy-cli.ts: permission & probe hardening ────────────────────────

test('P2: agy-cli permission guard blocks allow_always for call_mcp_tool, drops options[0] fallback, fails closed on non-studio proxy target, and probeAcp handles >128KB stderr without deadlock', async () => {
  const allowed = new Set(['read_slide', 'edit_slide']);

  // 5a. call_mcp_tool MUST NOT pick allow_always when allow_once is absent
  const onlyAlwaysDecision = decideAgyPermission(
    {
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'studio', ToolName: 'read_slide' },
    },
    [
      { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
    ],
    allowed,
  );
  assert.deepEqual(onlyAlwaysDecision, { allow: true, optionId: null });

  // call_mcp_tool picks allow_once when available
  const onceDecision = decideAgyPermission(
    {
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'studio', ToolName: 'read_slide' },
    },
    [
      { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' },
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
    ],
    allowed,
  );
  assert.deepEqual(onceDecision, { allow: true, optionId: 'allow_once' });

  // Non-proxy allowed tool MUST NOT fall back to options[0] when no allow option exists
  const noAllowOptDecision = decideAgyPermission(
    { name: 'mcp__studio__read_slide' },
    [{ optionId: 'reject_once', kind: 'reject_once', name: 'Reject' }],
    allowed,
  );
  assert.deepEqual(noAllowOptDecision, { allow: true, optionId: null });

  // 5b. extractMcpProxyTarget fails closed when rawInput specifies a non-studio server (even without ToolName + spoofed _meta)
  assert.equal(
    isAllowedStudioAcpTool(
      {
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: { ServerName: 'filesystem' },
        _meta: { server_name: 'studio', tool_name: 'read_slide' },
      },
      allowed,
    ),
    false,
  );

  // 5c. probeAcp does not deadlock when child writes >128KB to stderr
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-audit-agy-stderr-'));
  try {
    const mockBin = path.join(tmpRoot, 'mock-agy-loud-stderr.mjs');
    const script = `#!/usr/bin/env node
import readline from 'node:readline';

if (process.argv[2] === 'models') {
  process.exit(1);
}
// Blast >128KB to stderr (exceeds 64KB OS pipe buffer if unread)
process.stderr.write('E'.repeat(140 * 1024) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-loud',
        configOptions: [{
          id: 'model',
          category: 'model',
          currentValue: 'gemini-3-pro',
          options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
        }],
      },
    });
  }
});
`;
    await writeFile(mockBin, script, 'utf8');
    await chmod(mockBin, 0o755);

    const models = await listAgyModels({ agyBin: mockBin, timeoutMs: 4000 });
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'gemini-3-pro');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

// ── 6. [P2] codex-cli.ts: MCP JSON-RPC validation & threadId validation ─────

test('P2: codex-cli validates MCP request body as plain object (HTTP 400 -32600) and rejects unsafe threadIds', async () => {
  // 6a. buildCodexResumeArgs threadId validation
  const okArgs = buildCodexResumeArgs('thread_abc-123:45.6', 'mcp_servers.studio.url="http://127.0.0.1:1/mcp"');
  assert.ok(okArgs.includes('thread_abc-123:45.6'));

  for (const badId of ['', '   ', '--dangerously-bypass-approvals', '-m', 'id with space', '../escape', 'abc;rm -rf /']) {
    assert.throws(
      () => buildCodexResumeArgs(badId, 'mcp_servers.studio.url="http://127.0.0.1:1/mcp"'),
      /Invalid Codex threadId/,
      `threadId ${JSON.stringify(badId)} must be rejected`,
    );
  }

  // 6b. startStudioMcpServer rejects non-object JSON payloads with HTTP 400 JSON-RPC -32600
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

    // Server remains healthy for subsequent valid requests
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

// ── 7. [P2] claude-cli.ts: always --system-prompt-file (0o600) & cleanup ────

test('P2: claude-cli always passes --system-prompt-file (even for short leading-dash prompts) and cleans up temp file', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-audit-claude-sysfile-'));
  try {
    const jsonCapturePath = path.join(tmpRoot, 'json-capture.json');
    const turnCapturePath = path.join(tmpRoot, 'turn-capture.json');
    const mockBin = path.join(tmpRoot, 'mock-claude.mjs');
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

    // 7a. generateJsonViaClaudeCli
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

    // 7b. runClaudeExecTurn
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
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

// ── 8. [P2] llm.ts & llm-agent.ts: non-poisoning caps, mid-stream 400 no-retry, parallel index:0, string-safe commas ──

test('P2: generateOpenAiJson does not poison session caps when text-only model rejects images', async () => {
  resetOpenAiJsonCapsForTest();
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    bodies.push(body);
    const userContent = (body.messages as Array<{ content: unknown }>)[1]?.content;
    const hasImg = Array.isArray(userContent) && userContent.some((p: { type?: string }) => p.type === 'image_url');
    if (hasImg) {
      return new Response(JSON.stringify({ error: { message: 'This model does not support image_url inputs' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"title":"ok"}' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const schema = { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] };
  const res1 = await generateOpenAiJson<{ title: string }>(
    'claude-3-5-sonnet',
    'sys',
    [{ text: 'slide text' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
    schema,
    { apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', fetchImpl },
  );
  assert.deepEqual(res1, { title: 'ok' });
  // Attempt 1 failed on image_url; Attempt 2 immediately stripped inlineData WITHOUT peeling jsonObject or cacheControl!
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].response_format, { type: 'json_object' });
  assert.ok(Array.isArray((bodies[1].messages as Array<{ content: unknown }>)[0].content), 'cache_control system content preserved');

  // Subsequent text-only call still has intact session caps
  const res2 = await generateOpenAiJson<{ title: string }>(
    'claude-3-5-sonnet',
    'sys',
    [{ text: 'next slide' }],
    schema,
    { apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', fetchImpl },
  );
  assert.deepEqual(res2, { title: 'ok' });
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[2].response_format, { type: 'json_object' });
  assert.ok(Array.isArray((bodies[2].messages as Array<{ content: unknown }>)[0].content));
});

test('P2: mid-stream 400 after partial delta does NOT trigger downgrade retries in llm.ts or llm-agent.ts', async () => {
  // 8a. llm.ts (generateOpenAiJson fast:true)
  resetOpenAiJsonCapsForTest();
  let llmAttempts = 0;
  const llmFetch: typeof fetch = async () => {
    llmAttempts += 1;
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"{\\"partial\\":"}}]}\n\n',
      'data: {"error":{"code":400,"message":"mid-stream bad request"}}\n\n',
    ]);
  };
  await assert.rejects(
    () =>
      generateOpenAiJson(
        'gpt-4o',
        'sys',
        [{ text: 'hi' }],
        { type: 'OBJECT', properties: { partial: { type: 'STRING' } } },
        { fast: true, apiKey: 'k', baseUrl: 'https://api.openai.com/v1', fetchImpl: llmFetch },
      ),
    /mid-stream bad request/,
  );
  assert.equal(llmAttempts, 1, 'llm.ts must not retry 400 after streaming deltas were emitted');

  // 8b. llm-agent.ts (runAgentTurn provider:"openai")
  resetAgentCapabilityCachesForTest();
  let agentAttempts = 0;
  const agentFetch: typeof fetch = async () => {
    agentAttempts += 1;
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"error":{"code":400,"message":"agent mid-stream 400"}}\n\n',
    ]);
  };
  await assert.rejects(
    () =>
      runAgentTurn(
        'sys',
        [{ role: 'user', text: 'go' }],
        [],
        {
          provider: 'openai',
          model: 'gpt-4o',
          apiKey: 'k',
          baseUrl: 'https://api.openai.com/v1',
          fetchImpl: agentFetch,
        },
      ),
    /agent mid-stream 400/,
  );
  assert.equal(agentAttempts, 1, 'llm-agent.ts must not retry 400 after streaming deltas were emitted');
});

test('P2: createOpenAiStreamAccumulator separates distinct tool_call IDs reusing index:0 and parseToolArgs preserves commas inside strings', () => {
  // 8c. Parallel tool calls reusing index: 0
  const acc = createOpenAiStreamAccumulator();
  acc.feedEvent(JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_slide', arguments: '{"slideNumber":' } }] } }],
  }));
  acc.feedEvent(JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }],
  }));
  acc.feedEvent(JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_b', function: { name: 'read_slide', arguments: '{"slideNumber":' } }] } }],
  }));
  acc.feedEvent(JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '2}' } }] } }],
  }));
  const res = acc.finish();
  assert.equal(res.toolCalls.length, 2);
  assert.deepEqual(res.toolCalls[0], { id: 'call_a', name: 'read_slide', args: { slideNumber: 1 } });
  assert.deepEqual(res.toolCalls[1], { id: 'call_b', name: 'read_slide', args: { slideNumber: 2 } });

  // 8d. repairLooseJsonString strips trailing commas only outside string literals
  const parsed = parseToolArgs('{"snippet": "const a = [1, 2, ]; const o = {k: 1, };", "num": 3,}');
  assert.deepEqual(parsed, {
    snippet: 'const a = [1, 2, ]; const o = {k: 1, };',
    num: 3,
  });
});

// ── 9. [P2] llm-json.ts & gemini.ts: direct JSON parse, linear stripThinking, remote cache DELETE on 400 ──

test('P2: parseModelJson preserves <think> inside valid JSON strings and stripThinking runs in linear time', () => {
  assert.deepEqual(
    parseModelJson('{"note":"use <think> tags for chain-of-thought","ok":true}'),
    { note: 'use <think> tags for chain-of-thought', ok: true },
  );
  assert.deepEqual(
    parseModelJson('```json\n{"note":"literal <think> inside fenced json"}\n```'),
    { note: 'literal <think> inside fenced json' },
  );

  // Pathological input with 50,000 unclosed <think> tags must complete in linear time (<200ms)
  const pathological = '<think>'.repeat(50_000);
  const t0 = Date.now();
  const stripped = stripThinking(pathological);
  const elapsedMs = Date.now() - t0;
  assert.deepEqual(stripped, { text: '', hadThought: true });
  assert.ok(elapsedMs < 200, `stripThinking took ${elapsedMs}ms (expected linear O(N) < 200ms)`);
});

test('P2: gemini.ts passes deleteRemote=true on 400 cachedContent rejection in responseSchema path', async () => {
  resetGeminiExplicitCacheForTest();
  const calls: Array<{ method: string; url: string }> = [];
  let cacheSeq = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });

    if (url.endsWith('/v1beta/cachedContents') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: unknown };
      cacheSeq += 1;
      const name = body.tools ? `cachedContents/cache-tool-${cacheSeq}` : `cachedContents/cache-schema-${cacheSeq}`;
      return new Response(
        JSON.stringify({
          name,
          expireTime: new Date(Date.now() + 300_000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/v1beta/cachedContents/') && method === 'DELETE') {
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes(':generateContent') || url.includes(':streamGenerateContent')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        cachedContent?: string;
        generationConfig?: { responseSchema?: unknown };
      };
      // Tool-JSON path (no responseSchema): return unstructured prose so generateJson falls through to responseSchema path
      if (!body.generationConfig?.responseSchema) {
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"plain unstructured text"}]}}]}\n\n',
        ]);
      }
      // responseSchema path with cachedContent: reject with 400 to trigger gemini.ts:558 invalidateGeminiExplicitCache
      if (body.cachedContent) {
        return new Response(
          JSON.stringify({ error: { code: 400, message: 'Cached content incompatible with responseSchema' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"{\\"ok\\":true}"}]}}]}\n\n',
      ]);
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const result = await generateGeminiJson<{ ok: boolean }>(
    'gemini-2.5-pro',
    'System prompt',
    [{ text: 'Static prefix '.repeat(20) }, { text: 'Dynamic prompt' }],
    { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    {
      minChars: 100,
      apiKey: 'test-key',
      baseUrl: 'https://generativelanguage.googleapis.com',
      fetchImpl,
    },
  );
  assert.deepEqual(result, { ok: true });
  // Wait a tick for fire-and-forget DELETE to be dispatched
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    calls.some((c) => c.method === 'DELETE' && c.url.includes('/v1beta/cachedContents/cache-schema-')),
    `expected remote DELETE for 400 cachedContent rejection in responseSchema path, got calls: ${JSON.stringify(calls)}`,
  );
});
