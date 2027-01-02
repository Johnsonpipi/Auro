import { discoverStudioTools } from './test-support/mcp-discovery';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  clearAgyModelCache,
  decideAgyPermission,
  isAllowedStudioAcpTool,
  listAgyModels,
  matchAgyConfigOption,
  openAgyAcpSession,
  runAgyAcpTurn,
} from './agy-cli';
import { startStudioMcpServer } from './codex-cli';
import { createMcpCliAgentDriver, runStudioAgent } from './studio-agent';
import { createMockAgyAgentHost, studioMcpRequest } from './test-support/agy-cli-helpers';
import type { StudioChatMessage, StudioProject } from './types';

let tmpRoot = '';
let prevAgyBin: string | undefined;
let prevStudioRoot: string | undefined;
let prevGeminiKey: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'agy-cli-session-test-'));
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

// ── Unit Tests: ACP Tool Permission & Config Option Matching ─────────────────

test('isAllowedStudioAcpTool and decideAgyPermission allow only Studio MCP tools and reject native shell/fs tools', () => {
  const allowed = new Set(['save_outline', 'write_slide', 'read_slide']);
  const options = [
    { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'allow-always', kind: 'allow_always', name: 'Always allow' },
    { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
  ];

  // Allowed Studio MCP naming patterns (including Antigravity single-underscore `mcp_studio_*`, `_meta.server_name`, and readOnlyHint `kind: "read"`)
  assert.equal(isAllowedStudioAcpTool({ name: 'mcp__studio__save_outline' }, allowed), true);
  assert.equal(isAllowedStudioAcpTool({ name: 'mcp_studio_save_outline' }, allowed), true);
  assert.equal(isAllowedStudioAcpTool({ title: 'mcp_studio_read_slide', kind: 'read' }, allowed), true);
  assert.equal(
    isAllowedStudioAcpTool({ title: 'read_slide', kind: 'read', _meta: { server_name: 'studio' } }, allowed),
    true,
  );
  assert.equal(
    isAllowedStudioAcpTool({ title: 'write_slide', kind: 'edit', _meta: { server_name: 'studio' } }, allowed),
    true,
  );
  assert.equal(isAllowedStudioAcpTool({ name: 'studio/write_slide', kind: 'edit' }, allowed), true);
  assert.equal(isAllowedStudioAcpTool({ title: 'studio: read_slide' }, allowed), true);
  assert.equal(isAllowedStudioAcpTool({ name: 'save_outline' }, allowed), true);

  // Least privilege: prefer allow_once over allow_always
  const allowDecision = decideAgyPermission({ name: 'mcp__studio__save_outline' }, options, allowed);
  assert.equal(allowDecision.allow, true);
  assert.equal(allowDecision.optionId, 'allow-once');

  // Disallowed native tools & spoofing attempts
  assert.equal(isAllowedStudioAcpTool({ name: 'run_command', title: 'Run shell command' }, allowed), false);
  assert.equal(
    isAllowedStudioAcpTool({ name: 'run_command', title: 'studio: save_outline', kind: 'execute' }, allowed),
    false,
  );
  assert.equal(
    isAllowedStudioAcpTool({ title: 'read_slide', kind: 'execute', _meta: { server_name: 'studio' } }, allowed),
    false,
  );
  assert.equal(
    isAllowedStudioAcpTool({ title: 'read_slide', kind: 'read', _meta: { server_name: 'other_mcp' } }, allowed),
    false,
  );
  assert.equal(
    isAllowedStudioAcpTool({ title: 'echo studio save_outline', kind: 'execute' }, allowed),
    false,
  );
  assert.equal(isAllowedStudioAcpTool({ title: 'Call studio.read_slide' }, allowed), false);
  assert.equal(isAllowedStudioAcpTool({ name: 'write_file', title: 'Write /etc/hosts' }, allowed), false);
  assert.equal(isAllowedStudioAcpTool({ name: 'edit_file', kind: 'edit' }, allowed), false);
  assert.equal(isAllowedStudioAcpTool({ title: 'studio: read_slide', kind: 'read' }, allowed), false);
  assert.equal(isAllowedStudioAcpTool({ name: 'mcp__other__save_outline' }, allowed), false);
  assert.equal(isAllowedStudioAcpTool(undefined, allowed), false);
  assert.equal(isAllowedStudioAcpTool({ name: 'mcp__studio__save_outline' }, new Set()), false);

  // Antigravity lazy MCP proxy (`call_mcp_tool` with `kind: "execute"` and structured `rawInput` / `args`)
  assert.equal(
    isAllowedStudioAcpTool(
      {
        name: 'call_mcp_tool',
        kind: 'execute',
        title: 'MCP Tool read_slide',
        rawInput: { ServerName: 'studio', ToolName: 'read_slide', Arguments: { slideNumber: 12 } },
      },
      allowed,
    ),
    true,
  );
  assert.equal(
    isAllowedStudioAcpTool(
      {
        name: 'call_mcp_tool',
        kind: 'execute',
        args: { serverName: 'studio', toolName: 'write_slide' },
      },
      allowed,
    ),
    true,
  );
  // Reject non-studio servers, unlisted tools, or missing ServerName on `call_mcp_tool`
  assert.equal(
    isAllowedStudioAcpTool(
      {
        name: 'call_mcp_tool',
        kind: 'execute',
        title: 'MCP Tool read_slide',
        rawInput: { ServerName: 'other_mcp', ToolName: 'read_slide' },
      },
      allowed,
    ),
    false,
  );
  assert.equal(
    isAllowedStudioAcpTool(
      {
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: { ServerName: 'studio', ToolName: 'exec_shell' },
      },
      allowed,
    ),
    false,
  );
  assert.equal(
    isAllowedStudioAcpTool(
      {
        name: 'call_mcp_tool',
        kind: 'execute',
        title: 'studio: read_slide',
        rawInput: { ToolName: 'read_slide' },
      },
      allowed,
    ),
    false,
  );

  const denyDecision = decideAgyPermission({ name: 'run_command', title: 'studio: save_outline', kind: 'execute' }, options, allowed);
  assert.equal(denyDecision.allow, false);
  assert.equal(denyDecision.optionId, 'reject-once');
});

test('matchAgyConfigOption matches model and effort aliases across flat and grouped ACP options', () => {
  const configOptions = [
    {
      id: 'model',
      category: 'model',
      options: [
        {
          group: 'Gemini',
          options: [
            { value: 'gemini-3.6-pro', name: 'Gemini 3.6 Pro' },
            { value: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
          ],
        },
      ],
    },
    {
      id: 'thinking_effort',
      category: 'thought_level',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'med', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'extra', name: 'Extra High' },
        { value: 'max', name: 'Maximum' },
      ],
    },
  ];

  assert.deepEqual(matchAgyConfigOption(configOptions, 'model', 'gemini-3.6-pro'), {
    configId: 'model',
    value: 'gemini-3.6-pro',
  });
  assert.deepEqual(matchAgyConfigOption(configOptions, 'model', '3.6 flash'), {
    configId: 'model',
    value: 'gemini-3.6-flash',
  });
  assert.deepEqual(matchAgyConfigOption(configOptions, 'effort', 'medium'), {
    configId: 'thinking_effort',
    value: 'med',
  });
  assert.deepEqual(matchAgyConfigOption(configOptions, 'effort', 'xhigh'), {
    configId: 'thinking_effort',
    value: 'extra',
  });
  assert.deepEqual(matchAgyConfigOption(configOptions, 'effort', 'max'), {
    configId: 'thinking_effort',
    value: 'max',
  });
  assert.equal(matchAgyConfigOption(configOptions, 'effort', 'unknown-level'), null);
});

// ── ACP Session Lifecycle, Resume, Boundary Hardening & Timeouts ─────────────

test('runAgyAcpTurn supports session/resume, session/load replay suppression, and AbortSignal session/cancel', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-resume-abort.mjs');
  const logPath = path.join(tmpRoot, 'agy-resume-log.json');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.MOCK_AGY_MODE || 'load';
const log = [];
const save = () => fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(log, null, 2));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  log.push({ method: msg.method, params: msg.params });
  save();

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: mode === 'load',
          mcpCapabilities: { http: true },
          sessionCapabilities: mode === 'resume' ? { resume: {} } : {},
        },
      },
    });
    return;
  }

  if (msg.method === 'session/load') {
    // Emit historical replay chunk that MUST be ignored by client
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_HISTORY_REPLAY' } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/resume' || msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: msg.params.sessionId || 'sess-fresh-1' },
    });
    return;
  }

  if (msg.method === 'session/prompt') {
    if (mode === 'abort') {
      // Wait for session/cancel notification from client
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NEW_TURN_ONLY' } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);

  // 1. session/load suppresses historical replay chunks
  process.env.MOCK_AGY_MODE = 'load';
  const loadChunks: string[] = [];
  const loadRes = await runAgyAcpTurn({
    agyBin: mockBin,
    systemPrompt: 'SYSTEM_PROMPT',
    prompt: '第二轮微调',
    mcpUrl: 'http://127.0.0.1:9999/mcp',
    toolNames: ['save_outline'],
    resumeSessionId: 'sess-existing-1',
    onTextDelta: (d) => loadChunks.push(d),
  });
  assert.equal(loadRes.sessionId, 'sess-existing-1');
  assert.equal(loadRes.text, 'NEW_TURN_ONLY');
  assert.deepEqual(loadChunks, ['NEW_TURN_ONLY']);

  // 2. AbortSignal sends session/cancel and rejects with AbortError
  process.env.MOCK_AGY_MODE = 'abort';
  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(), 80);
  await assert.rejects(
    () =>
      runAgyAcpTurn({
        agyBin: mockBin,
        systemPrompt: 'SYS',
        prompt: '长时间任务',
        mcpUrl: 'http://127.0.0.1:9999/mcp',
        toolNames: ['save_outline'],
        signal: ac.signal,
      }),
    (err: Error) => err.name === 'AbortError',
  );
  clearTimeout(abortTimer);
  await new Promise((r) => setTimeout(r, 40));
  const abortLog = JSON.parse(await readFile(logPath, 'utf8')) as Array<{ method: string }>;
  assert.ok(abortLog.some((e) => e.method === 'session/cancel'));
  delete process.env.MOCK_AGY_MODE;
});

test('runAgyAcpTurn refreshes configOptions from session/set_config_option response before matching effort (Finding 11)', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-config-refresh.mjs');
  const capturePath = path.join(tmpRoot, 'agy-config-refresh.json');

  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const setCalls = [];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-refresh-1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'model-3-levels',
            options: [
              { value: 'model-3-levels', name: 'Model 3 Levels' },
              { value: 'model-4-levels', name: 'Model 4 Levels' },
            ],
          },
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
    setCalls.push(msg.params);
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(setCalls, null, 2));
    if (msg.params.configId === 'model' && msg.params.value === 'model-4-levels') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'model-4-levels',
              options: [
                { value: 'model-3-levels', name: 'Model 3 Levels' },
                { value: 'model-4-levels', name: 'Model 4 Levels' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'extra', name: 'Extra' },
              ],
            },
          ],
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  await runAgyAcpTurn({
    agyBin: mockBin,
    model: 'model-4-levels',
    effort: 'xhigh',
    systemPrompt: 'sys',
    prompt: 'hi',
    mcpUrl: 'http://127.0.0.1:9999/mcp',
    toolNames: ['write_outline'],
  });

  const setCalls = JSON.parse(await readFile(capturePath, 'utf8')) as Array<{ configId: string; value: string }>;
  assert.equal(setCalls.length, 2);
  assert.deepEqual(
    setCalls.map((c) => ({ configId: c.configId, value: c.value })),
    [
      { configId: 'model', value: 'model-4-levels' },
      { configId: 'thought_level', value: 'extra' },
    ],
  );
});

test('runAgyAcpTurn throws on failed session/resume instead of silently sending delta to session/new (Finding 12)', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-stale-resume.mjs');
  const capturePath = path.join(tmpRoot, 'agy-stale-resume.json');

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
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(methods, null, 2));

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: {} },
          mcpCapabilities: { http: true },
        },
      },
    });
    return;
  }
  if (msg.method === 'session/resume') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32004, message: 'session not found' },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'should-not-run' } });
  }
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  await assert.rejects(
    () =>
      runAgyAcpTurn({
        agyBin: mockBin,
        systemPrompt: 'sys',
        prompt: 'followup delta only',
        resumeSessionId: 'stale-sess-999',
        mcpUrl: 'http://127.0.0.1:9999/mcp',
        toolNames: ['write_outline'],
      }),
    /session not found/i,
  );

  const methods = JSON.parse(await readFile(capturePath, 'utf8')) as string[];
  assert.deepEqual(methods, ['initialize', 'session/resume']);
});

test('ACP boundary hardening: _meta systemPrompt, mode=default enforcement, session/close on persistSession=false, single usage report, and replay toolCall isolation', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-boundaries.mjs');
  const capturePath = path.join(tmpRoot, 'agy-boundaries-capture.json');

  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const captured = {
  requests: [],
  permDecisions: {},
};
const save = () => fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(captured, null, 2));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const pendingPerms = new Map();
let nextRevId = 500;
const askPerm = (params) =>
  new Promise((resolve) => {
    const id = nextRevId++;
    pendingPerms.set(id, resolve);
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params });
  });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined && msg.id !== undefined && pendingPerms.has(msg.id)) {
    const resolve = pendingPerms.get(msg.id);
    pendingPerms.delete(msg.id);
    resolve(msg.result);
    return;
  }
  captured.requests.push({ method: msg.method, params: msg.params });
  save();

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          sessionCapabilities: { close: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-bound-1',
        configOptions: [
          {
            id: 'mode',
            category: 'mode',
            currentValue: 'auto',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'auto', name: 'Auto' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/load') {
    // Replayed historical tool_call reusing id 'call_1' as studio tool -> MUST NOT pollute current turn
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_1',
          name: 'mcp_studio_read_slide',
          _meta: { server_name: 'studio' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        models: {
          availableModels: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'low',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    // 1. Test subject.toolCall + _meta.server_name + kind="read" (should approve!)
    captured.permDecisions.metaStudioRead = await askPerm({
      sessionId: msg.params.sessionId,
      subject: { toolCall: { toolCallId: 'tc-meta', title: 'read_slide', kind: 'read', _meta: { server_name: 'studio' } } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    });
    // 2. Test reused toolCallId 'call_1' without studio metadata (must be REJECTED if replay was suppressed)
    captured.permDecisions.reusedIdNative = await askPerm({
      sessionId: msg.params.sessionId,
      toolCall: { toolCallId: 'call_1', title: 'Read /etc/passwd', kind: 'read' },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    });
    save();

    // Emit two cumulative usage_update notifications + final promptRes.usage -> onUsage must be called ONCE with final value
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', usage: { inputTokens: 100, outputTokens: 20 } } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', usage: { inputTokens: 250, outputTokens: 50 } } },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 300, outputTokens: 80, cachedReadTokens: 150, cachedWriteTokens: 40 },
      },
    });
  }
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  // Case A: fresh non-persistent turn -> mode=auto forced to default, _meta.antigravity.systemPrompt.append used, session/close called, onUsage fired ONCE
  const usageCalls: unknown[] = [];
  const resA = await runAgyAcpTurn({
    agyBin: mockBin,
    systemPrompt: 'STUDIO_SYS',
    prompt: 'hello',
    mcpUrl: 'http://127.0.0.1:9999/mcp',
    toolNames: ['read_slide'],
    persistSession: false,
    onUsage: (u) => usageCalls.push(u),
  });
  assert.equal(resA.sessionId, undefined, 'persistSession=false must not return a reusable sessionId');
  assert.equal(usageCalls.length, 1, 'onUsage must fire exactly once at turn end');
  assert.deepEqual(usageCalls[0], {
    inputTokens: 300,
    outputTokens: 80,
    totalTokens: 380,
    cachedInputTokens: 150,
    cacheCreationTokens: 40,
  });

  const capA = JSON.parse(await readFile(capturePath, 'utf8')) as {
    requests: Array<{ method: string; params: Record<string, unknown> }>;
    permDecisions: Record<string, { outcome?: { optionId?: string } }>;
  };
  const newReq = capA.requests.find((r) => r.method === 'session/new');
  const metaSys = (newReq?.params._meta as { antigravity?: { systemPrompt?: { append?: string } } } | undefined)
    ?.antigravity?.systemPrompt?.append;
  assert.ok(metaSys?.includes('STUDIO_SYS'));
  assert.ok(metaSys?.includes('<skills>'));
  assert.ok(
    capA.requests.some(
      (r) => r.method === 'session/set_config_option' && r.params.configId === 'mode' && r.params.value === 'default',
    ),
    'mode=auto must be forced to mode=default',
  );
  assert.ok(capA.requests.some((r) => r.method === 'session/close'), 'persistSession=false must send session/close');
  assert.equal(capA.permDecisions.metaStudioRead?.outcome?.optionId, 'allow_once');

  // Case B: resumed session via session/load with effort='' -> restores default effort 'high' & blocks replayed call_1 pollution
  await runAgyAcpTurn({
    agyBin: mockBin,
    systemPrompt: 'STUDIO_SYS',
    prompt: 'followup',
    mcpUrl: 'http://127.0.0.1:9999/mcp',
    toolNames: ['read_slide'],
    resumeSessionId: 'sess-bound-1',
    effort: '',
  });
  const capB = JSON.parse(await readFile(capturePath, 'utf8')) as {
    requests: Array<{ method: string; params: Record<string, unknown> }>;
    permDecisions: Record<string, { outcome?: { optionId?: string } }>;
  };
  assert.equal(capB.permDecisions.reusedIdNative?.outcome?.optionId, 'reject_once');
  assert.ok(
    capB.requests.some(
      (r) =>
        r.method === 'session/set_config_option' &&
        r.params.configId === 'thought_level' &&
        r.params.value === 'high',
    ),
    'resuming with effort="" must restore the model default effort when remote session was on low',
  );
});

test('runAgyAcpTurn surfaces proxy/TLS hint on session/new and session/resume timeouts without cascading session/load or isResumeError', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-session-timeout.mjs');
  const capturePath = path.join(tmpRoot, 'agy-session-timeout.json');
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
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} },
          mcpCapabilities: { http: true },
        },
      },
    });
  }
  // Intentionally never reply to session/new or session/resume to simulate TLS handshake stall
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  // 1. session/new timeout shows actionable proxy/TLS hint
  await assert.rejects(
    () =>
      runAgyAcpTurn({
        agyBin: mockBin,
        systemPrompt: 'sys',
        prompt: 'hello',
        mcpUrl: 'http://127.0.0.1:9999/mcp',
        toolNames: ['write_outline'],
        sessionOpenTimeoutMs: 80,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /session\/new 超时/);
      assert.match(err.message, /本机代理或网络访问 Google 服务 TLS 握手超时/);
      return true;
    },
  );

  // 2. session/resume timeout skips session/load and is NOT tagged isResumeError (avoids burning another 60s on dead network)
  await assert.rejects(
    () =>
      runAgyAcpTurn({
        agyBin: mockBin,
        systemPrompt: 'sys',
        prompt: 'hello',
        resumeSessionId: 'sess-stall-1',
        mcpUrl: 'http://127.0.0.1:9999/mcp',
        toolNames: ['write_outline'],
        sessionOpenTimeoutMs: 80,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /session\/resume 超时/);
      assert.match(err.message, /请检查网络或切换代理节点后重试/);
      assert.equal((err as { isResumeError?: boolean }).isResumeError, undefined);
      return true;
    },
  );

  const methods = JSON.parse(await readFile(capturePath, 'utf8')) as string[];
  assert.deepEqual(methods, ['initialize', 'session/resume']);
});

test('studio discovery requires an ordered handshake on this endpoint and respects cancellation', async () => {
  const mcp = await startStudioMcpServer(
    [{ name: 'get_deck_status', description: 'status', parameters: { type: 'object' } }],
    async () => { throw new Error('no prompt or tools expected'); },
  );
  try {
    await studioMcpRequest(mcp.url, 'tools/list');
    await assert.rejects(mcp.waitForDiscovery(undefined, 20), /initialize/);
    await studioMcpRequest(mcp.url, 'initialize');
    await assert.rejects(mcp.waitForDiscovery(undefined, 20), /tools\/list/);
    const ctrl = new AbortController();
    const cancelled = mcp.waitForDiscovery(ctrl.signal);
    ctrl.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    const ready = mcp.waitForDiscovery();
    await studioMcpRequest(mcp.url, 'tools/list');
    await ready;
    await mcp.waitForDiscovery();
    assert.equal(mcp.callCount, 0);
  } finally {
    await mcp.close();
  }
});

test('Antigravity reconnects once with fresh tools, never resends after calls, denial or cancellation', async (t) => {
  // Clamp waitForDiscovery's 3s default AbortSignal.timeout to 40ms so missing-list exercises the exact same timeout & reconnect path without burning 3s real time.
  const origTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => origTimeout(Math.min(ms, 40)));

  const missing = '当前会话未挂载「PPT 创作坊」所需的 studio MCP 服务器工具集，以下核心工具不可用';
  for (const scenario of ['missing-list', 'missing-text', 'always', 'already-called', 'cancel', 'denied', 'normal']) {
    const endpoints = new Set<string>();
    const ctrl = new AbortController();
    let closed = 0;
    let prompts = 0;
    const driver = createMcpCliAgentDriver({
      id: 'antigravity-cli', cliLabel: 'Antigravity', progressPrefix: 'test', sessionTtlMs: 100,
      getModel: () => 'test', execTurn: async () => { throw new Error('unexpected fallback'); },
      openSession: async ({ mcpUrl }) => {
        assert.ok(!endpoints.has(mcpUrl));
        endpoints.add(mcpUrl);
        await studioMcpRequest(mcpUrl, 'initialize');
        if (scenario === 'cancel') ctrl.abort();
        if (scenario !== 'missing-list' || endpoints.size > 1) await studioMcpRequest(mcpUrl, 'tools/list');
        return {
          sessionId: 'test', isAlive: () => true, close: async () => { closed++; },
          runPrompt: async ({ onTextDelta, prompt }) => {
            assert.match(prompt, /检查测试文档/);
            prompts++;
            if (scenario === 'already-called') await studioMcpRequest(mcpUrl, 'tools/call', 'list_design_sources');
            const text = scenario === 'normal' || (endpoints.size > 1 && scenario !== 'always') || scenario === 'missing-list'
              ? '测试完成' : missing;
            onTextDelta?.(text);
            return { text, deniedTools: scenario === 'denied' ? ['terminal'] : [] };
          },
        };
      },
    });
    const now = new Date().toISOString();
    const host = createMockAgyAgentHost({
      id: 'test-bridge-' + scenario, kind: 'template', title: '验证', phase: 'intake',
      createdAt: now, updatedAt: now, deckVersion: 0, brief: { background: '', notes: '', files: [] },
      slides: [], messages: [], revisions: {}, designSources: [],
    });
    const pending = driver.run({
      host, mode: 'chat', userPrompt: '检查测试文档', onTurnUpdate: () => {}, signal: ctrl.signal,
    });
    if (scenario === 'always') {
      await assert.rejects(pending, /studio MCP 连接失败/);
    } else {
      const result = await pending;
      if (scenario === 'missing-text' || scenario === 'missing-list') assert.equal(result.text, '测试完成');
    }
    const retry = ['always', 'missing-list', 'missing-text'].includes(scenario);
    assert.equal(endpoints.size, retry ? 2 : 1, scenario);
    assert.equal(closed, endpoints.size, scenario);
    assert.equal(prompts, scenario === 'cancel' ? 0 : retry && scenario !== 'missing-list' ? 2 : 1, scenario);
  }
});

// ── Fail-Closed Mode, Post-Timeout Permission Cancel & Loud Stderr Probe ─────

test('P1-2: openAgyAcpSession fails closed when default mode is unavailable, switching fails, or configOptions does not confirm default', async () => {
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
});

test('P1-3: timed-out runPrompt sends session/cancel, sets isAlive()=false, and cancels late permission requests', async () => {
  const capturePath = path.join(tmpRoot, 'agy-timeout-capture.json');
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
    () => session.runPrompt({ prompt: 'hang now', timeoutMs: 80 }),
    /超时/,
  );
  assert.equal(session.isAlive(), false, 'session.isAlive() must become false immediately on runPrompt timeout');

  // Allow flush window for mock child to record session/cancel + late permission response before teardown
  await new Promise((r) => setTimeout(r, 120));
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
});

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
  clearAgyModelCache();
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

  const models = await listAgyModels({ agyBin: mockBin, timeoutMs: 4000, forceRefresh: true });
  assert.equal(models.length, 1);
  assert.equal(models[0].id, 'gemini-3-pro');
});

test('runStudioAgent with engine="antigravity-cli" runs ACP handshake, mounts HTTP MCP, enforces permission guard, and streams updates', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-acp.mjs');
  const capturePath = path.join(tmpRoot, 'agy-acp-capture.json');

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const captured = {
  argv: process.argv.slice(2),
  requests: [],
  permissionDecisions: {},
  mcpToolCalled: false,
};
const save = () => fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(captured, null, 2));

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let mcpUrl = '';
let pendingPerms = new Map();
let nextRevId = 1000;

const askPermission = (toolCall, options) =>
  new Promise((resolve) => {
    const id = nextRevId++;
    pendingPerms.set(id, resolve);
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId: 'sess-agy-001', toolCall, options },
    });
  });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Reverse response from client
  if (msg.method === undefined && msg.id !== undefined && pendingPerms.has(msg.id)) {
    const resolve = pendingPerms.get(msg.id);
    pendingPerms.delete(msg.id);
    resolve(msg.result);
    return;
  }

  captured.requests.push({ method: msg.method, params: msg.params });
  save();

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, systemPrompt: { mode: { append: true } } },
        },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    const studioSrv = (msg.params?.mcpServers ?? []).find((s) => s.name === 'studio');
    mcpUrl = studioSrv?.url ?? '';
    ${discoverStudioTools}
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-agy-001',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            options: [{ value: 'gemini-3.6-pro', name: 'Gemini 3.6 Pro' }],
          },
          {
            id: 'effort',
            category: 'thought_level',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/prompt') {
    // 1. Stream thinking
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-agy-001',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先规划一份三页大纲。' } },
      },
    });

    // 2. Test permission guard: disallowed native shell tool must be rejected
    const shellPerm = await askPermission(
      { toolCallId: 'tc-shell', name: 'run_command', title: 'Run shell ls' },
      [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    );
    captured.permissionDecisions.run_command = shellPerm;

    // 3. Test permission guard: Aside studio MCP tool must be approved
    const studioPerm = await askPermission(
      { toolCallId: 'tc-studio', name: 'mcp__studio__write_outline', title: 'studio: write_outline' },
      [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'allow_always', kind: 'allow_always', name: 'Always' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    );
    captured.permissionDecisions.write_outline = studioPerm;

    // 4. Call Aside's real loopback HTTP MCP server
    if (mcpUrl && studioPerm?.outcome?.optionId === 'allow_once') {
      const rpc = async (id, method, params) => {
        const res = await fetch(mcpUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(id === null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }),
        });
        return id === null ? null : res.json();
      };
      await rpc(0, 'initialize', { protocolVersion: '2025-06-18' });
      await rpc(null, 'notifications/initialized');
      const mcpJson = await rpc(1, 'tools/call', {
        name: 'write_outline',
        arguments: {
          projectName: 'Antigravity 方案汇报',
          brandName: 'Aside 研发组',
          audience: '研发团队',
          positioning: '基于 ACP 协议接入本机引擎',
          styleId: 'azure-white',
          talkSec: 600,
          qaSec: 300,
          slides: [
            {
              chapter: '封面',
              title: 'Antigravity 方案汇报',
              layoutId: 'cover',
              conclusion: 'ACP 接入实践',
              pointsMarkdown: '- 自动接入',
              budgetSec: 30,
            },
            {
              chapter: '架构',
              title: '核心架构',
              layoutId: 'auto',
              conclusion: 'HTTP MCP 挂载与权限隔离',
              pointsMarkdown: '- HTTP MCP 挂载\\n- 权限隔离',
              budgetSec: 90,
            },
          ],
        },
      });
      captured.mcpToolCalled = Boolean(mcpJson?.result && !mcpJson.result.isError);
    }
    save();

    // 5. Stream text reply and usage
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-agy-001',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '大纲已通过 ' } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-agy-001',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Antigravity 生成完成。' } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-agy-001',
        update: {
          sessionUpdate: 'usage_update',
          usage: { input_tokens: 900, output_tokens: 200, cache_read_tokens: 400 },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
`;

  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);
  const prevBin = process.env.AGY_BIN;
  process.env.AGY_BIN = mockBin;

  try {
    const project: StudioProject = {
      id: 'proj-agy-1',
      title: '测试 Antigravity 项目',
      phase: 'intake',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      deckVersion: 0,
      brief: { background: '写一个关于 ACP 接入的汇报 PPT', notes: '', files: [] },
      slides: [],
      messages: [],
      revisions: {},
    };

    const liveUpdates: Array<StudioChatMessage | null> = [];
    const host = createMockAgyAgentHost(project);
    const ac = new AbortController();

    const reply: StudioChatMessage = await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '请先生成大纲',
      engine: 'antigravity-cli',
      signal: ac.signal,
      onTurnUpdate: (turn) => liveUpdates.push(turn),
    });

    const captured = JSON.parse(await readFile(capturePath, 'utf8')) as {
      argv: string[];
      requests: Array<{ method: string; params: Record<string, unknown> }>;
      permissionDecisions: Record<string, { outcome?: { outcome?: string; optionId?: string } }>;
      mcpToolCalled: boolean;
    };

    assert.deepEqual(captured.argv, [
      'acp',
      '--process-per-session',
      '--include-default-customizations=false',
      '--sandbox',
    ]);
    assert.equal(captured.mcpToolCalled, true);
    assert.equal(captured.permissionDecisions.run_command?.outcome?.optionId, 'reject_once');
    assert.equal(captured.permissionDecisions.write_outline?.outcome?.optionId, 'allow_once');

    const sessionNewReq = captured.requests.find((r) => r.method === 'session/new');
    assert.ok(sessionNewReq);
    const mcpServers = sessionNewReq.params.mcpServers as Array<{ type: string; name: string; url: string; headers: unknown[] }>;
    assert.equal(mcpServers[0].type, 'http');
    assert.equal(mcpServers[0].name, 'studio');
    assert.ok(Array.isArray(mcpServers[0].headers));

    assert.equal(reply.engine, 'antigravity-cli');
    assert.equal(reply.kind, 'outline-ready');
    assert.equal(reply.runStatus, 'done');
    assert.equal(reply.text, '大纲已通过 Antigravity 生成完成。');
    const thinkingSteps = (reply.steps ?? []).filter((s) => s.kind === 'thinking');
    assert.equal(thinkingSteps.length, 1);
    assert.equal(thinkingSteps[0].text, '先规划一份三页大纲。');
    assert.ok(reply.steps?.some((s) => s.kind === 'tool' && s.toolName === 'write_outline' && s.status === 'done'));
    assert.equal(liveUpdates.at(-1), null);
    assert.equal(reply.usage?.inputTokens, 900);
    assert.equal(reply.usage?.outputTokens, 200);
    assert.equal(reply.usage?.cachedInputTokens, 400);
    assert.equal(project.outline?.projectName, 'Antigravity 方案汇报');
    assert.equal(project.outline?.slides.length, 2);
  } finally {
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
  }
});
