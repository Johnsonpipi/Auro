import { discoverStudioTools } from './test-support/mcp-discovery';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { currentSettings, detectAgyCli, studioAgentSettings, studioBatchConcurrency, updateSettings } from './settings';
import {
  decideAgyPermission,
  extractAgyChunkText,
  generateJsonViaAgyCli,
  isAllowedStudioAcpTool,
  listAgyModels,
  matchAgyConfigOption,
  parseAgyModelsOutput,
  parseAgyUsage,
  runAgyAcpTurn,
  withAgyJsonSession,
} from './agy-cli';
import {
  baseCodexExecArgs,
  buildCodexResumeArgs,
  parseCodexModelsCache,
  startStudioMcpServer,
  testStudioAgentChannel,
} from './codex-cli';
import { buildGeminiThinkingConfig } from './llm-agent';
import type { DeckInspectionResult } from './html-deck-inspector';
import { StudioService } from './studio-service';
import { editableFrame } from './studio-fixed-layout';
import { slideOutlineSpecHash, StudioSlideJobs } from './studio-slide-jobs';
import {
  applySurgicalSectionEdits,
  buildCliSystemPrompt,
  createMcpCliAgentDriver,
  resolveAgyUpstreamRetryEffort,
  runStudioAgent,
  TurnRecorder,
  type StudioAgentHost,
} from './studio-agent';
import { loadStudioProject, saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import type { DeckCheckReport, StudioChatMessage, StudioProject, StudioSlide } from './types';

let tmpRoot = '';
let prevAgyBin: string | undefined;
let prevStudioRoot: string | undefined;
let prevGeminiKey: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'agy-cli-test-'));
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
      throw new Error('not expected in agy outline test');
    },
  };
}

test('fixed slide fields preserve layout, asset URLs, escaping, and skip decorative punctuation with size hints', () => {
  const html =
    '<section style="color:red"><div style="font-size:210px">IOP</div><span>——</span><span>｜</span><h1> 品牌名称 </h1><img src="assets/logo.svg" alt="Logo"><image-slot placeholder="示例图片"></image-slot></section>';
  const frame = editableFrame(html)!;
  assert.deepEqual(Object.keys(frame.fields), ['f0', 'f1', 'f2', 'f3']);
  assert.match(frame.fields.f0, /210px.*超大装饰字/);
  assert.equal(frame.fill({ f0: 'AHS' }), undefined);
  const filled = frame.fill({ f0: 'AHS', f1: '<新> & 旧', f2: '双"引号', f3: '真实图示' });
  assert.match(filled!, /<div style="font-size:210px">AHS<\/div>/);
  assert.ok(filled!.includes('<span>——</span><span>｜</span>'), 'decorative dividers must stay intact');
  assert.match(filled!, /<h1> &lt;新&gt; &amp; 旧 <\/h1>/);
  assert.ok(filled!.includes('src="assets/logo.svg" alt="双&quot;引号"'));
  assert.ok(filled!.includes('placeholder="真实图示"'));
  assert.equal(editableFrame('<section><a href="mailto:demo@example.com">示例</a></section>'), null);
});

// ── Unit Tests: Pure ACP Helpers ─────────────────────────────────────────────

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

// ── End-to-End Mock ACP & Headless Subprocess Tests ──────────────────────────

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
  process.env.AGY_BIN = mockBin;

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
  const host = createMockHost(project);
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
});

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
  const abortTimer = setTimeout(() => ac.abort(), 120);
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
  // Give the fake process a brief tick to flush session/cancel log
  await new Promise((r) => setTimeout(r, 60));
  const abortLog = JSON.parse(await readFile(logPath, 'utf8')) as Array<{ method: string }>;
  assert.ok(abortLog.some((e) => e.method === 'session/cancel'));
  delete process.env.MOCK_AGY_MODE;
});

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

test('testStudioAgentChannel({ engine: "antigravity-cli" }) checks version, acp support, and login status', async () => {
  const mockOk = path.join(tmpRoot, 'mock-agy-check-ok.mjs');
  await writeFile(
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
    'utf8',
  );
  await chmod(mockOk, 0o755);

  const okRes = await testStudioAgentChannel({
    engine: 'antigravity-cli',
    agyBin: mockOk,
    agyModel: 'gemini-3.6-pro',
    agyEffort: 'high',
  });
  assert.equal(okRes.ok, true);
  assert.match(okRes.detail, /agy 2\.4\.0/);
  assert.match(okRes.detail, /2 个可用模型/);
  assert.match(okRes.detail, /studio MCP 工具发现成功/);
  assert.match(okRes.detail, /gemini-3\.6-pro/);
  assert.match(okRes.detail, /high/);

  const mockAuthFail = path.join(tmpRoot, 'mock-agy-check-auth-fail.mjs');
  await writeFile(
    mockAuthFail,
    `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('agy 2.4.0'); process.exit(0); }
if (a[0] === 'acp' && a[1] === '--help') { console.log('Usage: agy acp'); process.exit(0); }
if (a[0] === 'models') { console.error('Authentication required. Run agy login.'); process.exit(1); }
process.exit(1);
`,
    'utf8',
  );
  await chmod(mockAuthFail, 0o755);

  await assert.rejects(
    () => testStudioAgentChannel({ engine: 'antigravity-cli', agyBin: mockAuthFail }),
    /Antigravity CLI 未授权或登录失效/,
  );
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

test('real local agy binary accepts stream-json headless flags & strict settings without flag parse error (P0-1 smoke)', (t) => {
  const realBin = detectAgyCli('');
  if (!realBin) {
    t.skip('agy CLI not installed on this machine');
    return;
  }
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
    ],
    { input: '', encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(check.status, 0, `agy rejected headless stream-json flags: ${check.stderr || check.stdout}`);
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
await new Promise((r) => setTimeout(r, 60));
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
    minGapMs: 50,
  });
  const p2 = generateJsonViaAgyCli<{ tag: string }>('sys', 'JOB_2', { type: 'object', properties: { tag: { type: 'string' } } }, {
    agyBin: mockBin,
    minGapMs: 50,
    signal: acAborted.signal,
  });
  const p3 = generateJsonViaAgyCli<{ tag: string }>('sys', 'JOB_3', { type: 'object', properties: { tag: { type: 'string' } } }, {
    agyBin: mockBin,
    minGapMs: 50,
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
  assert.ok(events[2].ts - events[1].ts >= 40, 'must enforce pacing cooldown between consecutive agy headless calls');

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
    }, 260);
  }
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  let touch: (() => void) | null = null;
  const pulse = setInterval(() => touch?.(), 70);
  try {
    const res = await runAgyAcpTurn({
      agyBin: mockBin,
      systemPrompt: 'sys',
      prompt: 'long serial batch',
      mcpUrl: 'http://127.0.0.1:9999/mcp',
      toolNames: ['generate_slides_batch'],
      timeoutMs: 140, // shorter than total 260ms, but longer than 70ms activity pulse!
      registerActivityTouch: (fn) => {
        touch = fn;
      },
    });
    assert.equal(res.text, 'kept-alive');
  } finally {
    clearInterval(pulse);
  }
});

test('startStudioMcpServer lets read-only tools bypass callQueue and aborts mutating calls on HTTP disconnect', async () => {
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>((r) => {
    slowStarted = r;
  });
  let slowAborted = false;
  let slowFinishedAt = 0;

  const mcp = await startStudioMcpServer(
    [
      { name: 'generate_slides_batch', description: 'batch', parameters: { type: 'object', properties: {} } },
      { name: 'get_deck_status', description: 'status', parameters: { type: 'object', properties: {} } },
      { name: 'write_outline', description: 'outline', parameters: { type: 'object', properties: {} } },
    ],
    async (call, callSignal) => {
      if (call.name === 'get_deck_status') {
        return { callId: call.id, name: call.name, output: { ok: true, phase: 'generating' } };
      }
      if (call.name === 'write_outline') {
        return { callId: call.id, name: call.name, output: { ok: true, written: true } };
      }
      // Slow mutating tool
      slowStarted();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          slowFinishedAt = Date.now();
          resolve();
        }, 2500);
        callSignal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            slowAborted = true;
            slowFinishedAt = Date.now();
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
      return { callId: call.id, name: call.name, output: { ok: true } };
    },
  );

  try {
    const rpc = (name: string, id: number, signal?: AbortSignal) =>
      fetch(mcp.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } }),
        signal,
      });

    // 1. Kick off slow mutating batch call
    const batchAc = new AbortController();
    const slowReq = rpc('generate_slides_batch', 1, batchAc.signal).catch((err) => err);
    await slowStartedPromise;

    // 2. Concurrent read-only get_deck_status must bypass callQueue and return immediately!
    const tRead = Date.now();
    const statusRes = await rpc('get_deck_status', 2);
    const statusJson = (await statusRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.ok(Date.now() - tRead < 300, 'read-only MCP tool must not block behind long batch call');
    assert.deepEqual(JSON.parse(statusJson.result.content[0].text), { ok: true, phase: 'generating' });

    // 3. Disconnect/abort the slow HTTP client -> callSignal must abort and free callQueue promptly
    const tAbort = Date.now();
    batchAc.abort();
    await slowReq;

    const writeRes = await rpc('write_outline', 3);
    const writeJson = (await writeRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.equal(slowAborted, true, 'HTTP disconnect must abort in-flight MCP tool callSignal');
    assert.ok(slowFinishedAt - tAbort < 500, 'aborted batch tool must unwind promptly');
    assert.ok(Date.now() - tAbort < 500, 'next mutating tool must not wait for timed-out batch call');
    assert.deepEqual(JSON.parse(writeJson.result.content[0].text), { ok: true, written: true });
  } finally {
    await mcp.close();
  }
});

test('agy queues a durable slide job, survives planner exit, and resumes saved pages through QA', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-chunked-slides.mjs');
  const resultsPath = path.join(tmpRoot, 'agy-chunked-slides-results.json');

  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let mcpUrl = '';
const callResults = [];

async function callMcp(id, name, args, signal) {
  const res = await fetch(mcpUrl, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json = await res.json();
  return JSON.parse(json.result.content[0].text);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (msg.method === 'session/new') {
    mcpUrl = (msg.params?.mcpServers ?? []).find((s) => s.name === 'studio')?.url ?? '';
    ${discoverStudioTools}
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-chunk-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    if (!fs.existsSync(${JSON.stringify(resultsPath)})) {
      const dropMarker = ${JSON.stringify(resultsPath + '.drop')};
      if (fs.existsSync(dropMarker)) {
        const controller = new AbortController();
        const request = callMcp(0, 'generate_slides_batch', {}, controller.signal).catch(() => {});
        for (let i = 0; !fs.existsSync(dropMarker + '.saved') && i < 200; i++) {
          await new Promise(r => setTimeout(r, 10));
        }
        if (!fs.existsSync(dropMarker + '.saved')) process.exit(3);
        controller.abort();
        await request;
        fs.unlinkSync(dropMarker);
      }
      const accepted = await callMcp(1, 'generate_slides_batch', {});
      const duplicate = await callMcp(2, 'generate_slides_batch', {});
      const earlyQA = await callMcp(3, 'check_deck_layout', {});
      fs.writeFileSync(${JSON.stringify(resultsPath)}, JSON.stringify([accepted, duplicate, earlyQA]));
      process.exit(2);
    }
    await callMcp(5, 'check_deck_layout', {});
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-chunk-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '全篇 4 页已分段自动生成完毕。' } } } });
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
  process.env.AGY_BIN = mockBin;
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
  await updateSettings({ studioAgent: { engine: 'antigravity-cli' } });

  try {
    const nowIso = new Date().toISOString();
    const project: StudioProject = {
      id: 'agy-chunk-slides-proj',
      title: '分批测试',
      createdAt: nowIso,
      updatedAt: nowIso,
      deckVersion: 1,
      phase: 'outline',
      brief: {
        background: 'AtlasX',
        notes: '',
        files: [],
      },
      outline: {
        projectName: 'AtlasX',
        audience: '政企客户',
        positioning: '企业级数据平台',
        coreBase: '湖仓一体',
        boundaries: [],
        styleId: 'tech-blue',
        brandName: 'AtlasX',
        talkSec: 600,
        qaSec: 180,
        slides: [1, 2, 3, 4].map((n) => ({
          id: `s${n}`,
          layoutId: 'L01',
          chapter: '概览',
          title: `第 ${n} 页`,
          conclusion: `核心结论 ${n}`,
          pointsMarkdown: `- 要点 ${n}`,
          visualBrief: '结构示意图',
          speakerIntent: `讲清第 ${n} 页重点`,
          budgetSec: 45,
        })),
      },
      slides: [],
      messages: [],
      revisions: {},
    };
    await saveStudioProject(project);

    const dropMarker = resultsPath + '.drop';
    await writeFile(dropMarker, '');
    const generatedOrder: number[] = [];
    let checkpoint: StudioProject | null = null;
    let checks = 0;
    let transientFailure = true;
    const baseHost = createMockHost(project);
    const host: StudioAgentHost = {
      ...baseHost,
      saveProject: async () => {
        await baseHost.saveProject();
        if (await access(dropMarker).then(() => true, () => false)) {
          await writeFile(dropMarker + '.saved', '');
          for (let i = 0; i < 200 && await access(dropMarker).then(() => true, () => false); i++) {
            await new Promise(r => setTimeout(r, 10));
          }
        }
      },
      inspectDeck: async () => {
        checks++;
        return baseHost.inspectDeck();
      },
      writeDeckAndSyncCanvas: async (mode, idx) => {
        await baseHost.writeDeckAndSyncCanvas(mode, idx);
        if (idx === 0) checkpoint = await loadStudioProject(project.id);
      },
      generateSingleSlideFromSpec: async ({ slideIndex, slideSpec }) => {
        const slideNum = slideIndex + 1;
        if (slideNum === 1) {
          // Neither acknowledgement may depend on the currently generating page.
          for (let i = 0; i < 100 && !(await access(resultsPath).then(() => true, () => false)); i++) {
            await new Promise(r => setTimeout(r, 10));
          }
          await access(resultsPath);
        }
        generatedOrder.push(slideNum);
        if (slideNum === 3 && transientFailure) {
          transientFailure = false;
          throw new Error('ECONNRESET');
        }
        await new Promise((r) => setTimeout(r, 55));
        return {
          sectionHtml: `<section data-label="P0${slideNum}"><h1>${slideSpec.title}</h1></section>`,
          cards: {
            guidance: {
              headline: slideSpec.title,
              flow: [slideSpec.conclusion],
              keyFacts: [`第 ${slideNum} 页`],
              transition: `过渡 ${slideNum}`,
            },
            verbatim: { script: `第 ${slideNum} 页逐字稿：${slideSpec.conclusion}` },
          },
        };
      },
    };

    const res = await runStudioAgent({
      engine: 'antigravity-cli',
      mode: 'chat',
      host,
      userPrompt: '开始按大纲生成全部 4 页',
      signal: new AbortController().signal,
      disableSessionReuse: true,
      mcpBatchBudgetMs: 35,
      onTurnUpdate: () => {},
    });

    assert.match(res.text, /4 页/);
    assert.deepEqual(generatedOrder, [1, 2, 3, 3, 4]);
    assert.equal(checks, 1);
    assert.equal(project.slideJob?.phase, 'done');
    assert.equal(project.phase, 'ready');
    assert.equal(project.slides.length, 4);
    assert.ok(project.slides.every((s) => s.status === 'done'));

    const [accepted, duplicate, earlyQA] = JSON.parse(await readFile(resultsPath, 'utf8'));
    assert.equal(accepted.status, 'generating');
    assert.equal(duplicate.jobId, accepted.jobId);
    assert.equal(earlyQA.ok, false);
    assert.ok(checkpoint);
    const restored = checkpoint as StudioProject;
    assert.deepEqual(restored.slideJob?.pendingIds, ['s2', 's3', 's4']);
    assert.equal(restored.phase, 'generating');
    const stopSnapshot = structuredClone(restored);
    const failureSnapshot = structuredClone(restored);
    const firstHtml = restored.slides[0].sectionHtml;
    await saveStudioProject(restored);
    const quitting = new StudioService({ agentRunner: args => runStudioAgent({
      ...args,
      host: { ...args.host, generateSingleSlideFromSpec: async ({ signal }) => {
        // Quit while a recovered page is in-flight, as opposed to clicking Stop.
        void quitting.suspendSlideJobOnQuit();
        signal!.throwIfAborted();
        throw new Error('expected suspension');
      } },
    }) });
    await quitting.openProject(restored.id);
    await quitting.waitForIdle();
    const afterQuit = await loadStudioProject(restored.id);
    assert.equal(afterQuit?.slideJob?.phase, 'generating');
    assert.equal(
      afterQuit?.messages.some((m) => m.runStatus === 'stopped' || m.text.includes('已按指示停止')),
      false,
      'suspendSlideJobOnQuit must not append a bogus stopped message',
    );

    generatedOrder.length = 0;
    const reopened = new StudioService({ agentRunner: args => runStudioAgent({
      ...args,
      host: { ...args.host, generateSingleSlideFromSpec: host.generateSingleSlideFromSpec, inspectDeck: host.inspectDeck },
    }) });
    await reopened.openProject(restored.id);
    await reopened.waitForIdle();
    assert.deepEqual(generatedOrder, [2, 3, 4]);
    assert.equal(reopened.project!.slides[0].sectionHtml, firstHtml);
    assert.equal(reopened.project!.slideJob?.id, accepted.jobId);
    assert.equal(reopened.project!.slideJob?.phase, 'done');

    // Start a new 16-page request with six previously saved pages, just as an
    // interrupted deck from an older version would appear when reopened.
    const longDeck = structuredClone(project);
    longDeck.id = 'agy-resume-sixteen';
    longDeck.slideJob = undefined;
    longDeck.outline!.slides = Array.from({ length: 16 }, (_, i) => ({
      ...project.outline!.slides[0], id: 'long-' + i, title: '页面 ' + (i + 1),
    }));
    longDeck.slides = longDeck.outline!.slides.slice(0, 6).map((spec, i) => ({
      ...project.slides[0], id: spec.id, title: spec.title, outlineSpecHash: undefined, sectionHtml: `<section><h1>已保存 ${i + 1}</h1></section>`,
    }));
    await rm(resultsPath);
    generatedOrder.length = 0;
    await runStudioAgent({
      engine: 'antigravity-cli', mode: 'chat', userPrompt: '补齐 P07～P16 并质检',
      signal: new AbortController().signal, onTurnUpdate: () => {},
      host: { ...createMockHost(longDeck), generateSingleSlideFromSpec: host.generateSingleSlideFromSpec },
    });
    assert.deepEqual(generatedOrder, [7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    assert.ok(longDeck.slides.slice(0, 6).every((s, i) => s.sectionHtml.includes('已保存 ' + (i + 1))));
    assert.equal((await loadStudioProject(longDeck.id))?.slideJob?.phase, 'done');
    assert.equal(longDeck.checkReport?.ok, true);

    const stop = new AbortController();
    await runStudioAgent({
      engine: 'antigravity-cli', mode: 'build-deck', userPrompt: '恢复任务', recoverSlideJob: true,
      signal: stop.signal, onTurnUpdate: () => {},
      host: { ...createMockHost(stopSnapshot), generateSingleSlideFromSpec: async input => {
        assert.equal(input.slideIndex, 1);
        stop.abort();
        throw new Error('已取消');
      } },
    });
    assert.equal((await loadStudioProject(project.id))?.slideJob?.phase, 'stopped');
    assert.equal(stopSnapshot.slides[0].sectionHtml, firstHtml);

    const attempted: number[] = [];
    await assert.rejects(runStudioAgent({
      engine: 'antigravity-cli', mode: 'build-deck', userPrompt: '恢复任务', recoverSlideJob: true,
      signal: new AbortController().signal, onTurnUpdate: () => {},
      host: { ...createMockHost(failureSnapshot), generateSingleSlideFromSpec: async input => {
        attempted.push(input.slideIndex + 1);
        if (input.slideIndex === 1) throw new Error('超时');
        return host.generateSingleSlideFromSpec(input);
      } },
    }), /P2.*超时/);
    assert.deepEqual(attempted, [2, 2, 3, 4]);
    assert.equal(failureSnapshot.slideJob?.phase, 'failed');
    assert.equal(failureSnapshot.slides[3].status, 'done');
  } finally {
    await updateSettings({ studioAgent: { engine: prevEngine } }).catch(() => {});
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  }
});

test('generate_template_layouts_batch auto-chunks off-canvas replacement draft without losing progress or clobbering existing slides', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-chunked-tpl.mjs');
  const resultsPath = path.join(tmpRoot, 'agy-chunked-tpl-results.json');

  const layouts = [
    { id: 'l01', name: '封面', usage: '主视觉封面' },
    { id: 'l02', name: '目录', usage: '章节导航' },
    { id: 'l03', name: '双栏对比', usage: '左右对比页' },
  ];

  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const layouts = ${JSON.stringify(layouts)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let mcpUrl = '';
const callResults = [];

async function callMcp(id, name, args) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json = await res.json();
  return JSON.parse(json.result.content[0].text);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (msg.method === 'session/new') {
    mcpUrl = (msg.params?.mcpServers ?? []).find((s) => s.name === 'studio')?.url ?? '';
    ${discoverStudioTools}
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-tpl-chunk-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    let nextLayouts = layouts;
    for (let i = 1; i <= 4; i++) {
      const r = await callMcp(i, 'generate_template_layouts_batch', { layouts: nextLayouts });
      callResults.push(r);
      if (!r.partial) break;
      // Verify subset continuation: pass ONLY remainingLayoutIds on follow-up chunks!
      const rem = new Set(r.remainingLayoutIds || []);
      nextLayouts = layouts.filter((l) => rem.has(l.id));
    }
    await callMcp(10, 'check_deck_layout', {});
    fs.writeFileSync(${JSON.stringify(resultsPath)}, JSON.stringify(callResults, null, 2));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-tpl-chunk-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '模板 3 套版式已分段重建完成。' } } } });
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
  process.env.AGY_BIN = mockBin;
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
  await updateSettings({ studioAgent: { engine: 'antigravity-cli' } });

  try {
    const nowIso = new Date().toISOString();
    const project: StudioProject = {
      id: 'agy-chunk-tpl-proj',
      kind: 'template',
      title: '模板分批测试',
      createdAt: nowIso,
      updatedAt: nowIso,
      deckVersion: 1,
      phase: 'ready',
      brief: {
        background: '品牌模板',
        notes: '',
        files: [],
      },
      templateDraft: {
        name: '品牌模板',
        vibe: '科技蓝',
        suitableFor: '政企方案汇报',
        pageBg: '#FFFFFF',
        accentColor: '#1A56C2',
        palette: ['#1A56C2', '#FFFFFF'],
        dnaSummary: '科技蓝白',
        styleMd: '# Style',
        shellHtml: '<!doctype html><html><body><!-- SLIDES --></body></html>',
        sampleTextTokens: [],
        keepTextTokens: [],
      },
      slides: layouts.map((l) => ({
        id: `old-${l.id}`,
        layoutId: l.id,
        chapter: '模板版式',
        title: l.name,
        conclusion: l.usage,
        status: 'done',
        sectionHtml: `<section data-old="1">${l.id} OLD</section>`,
        budgetSec: 60,
        templateMeta: { id: l.id, name: l.name, usage: l.usage, capacity: '常规', images: '无' },
      })),
      messages: [],
      revisions: {},
    };
    await saveStudioProject(project);

    const generatedLayoutIds: string[] = [];
    const seenMidwayHtml: string[] = [];
    const baseHost = createMockHost(project);
    const host: StudioAgentHost = {
      ...baseHost,
      generateTemplateLayout: async ({ layout }) => {
        generatedLayoutIds.push(layout.id);
        // Before final chunk commits, existing project.slides must remain the old draft!
        seenMidwayHtml.push(project.slides[0]?.sectionHtml ?? '');
        await new Promise((r) => setTimeout(r, 55));
        return `<section data-new="1">${layout.id} NEW</section>`;
      },
    };

    const res = await runStudioAgent({
      engine: 'antigravity-cli',
      mode: 'chat',
      host,
      userPrompt: '重新生成全部 3 套模板版式',
      signal: new AbortController().signal,
      disableSessionReuse: true,
      mcpBatchBudgetMs: 35,
      onTurnUpdate: () => {},
    });

    assert.match(res.text, /3 套版式/);
    assert.deepEqual(generatedLayoutIds, ['l01', 'l02', 'l03'], 'each layout must be generated exactly once');
    assert.ok(seenMidwayHtml.every((h) => h.includes('data-old="1"')), 'old draft must stay intact on canvas until final chunk commits');
    assert.equal(project.phase, 'ready');
    assert.ok(project.slides.every((s) => s.sectionHtml?.includes('data-new="1"')));

    const chunks = JSON.parse(await readFile(resultsPath, 'utf8')) as Array<{
      ok: boolean;
      partial?: boolean;
      remainingLayoutIds?: string[];
    }>;
    assert.equal(chunks.length, 3);
    assert.equal(chunks[0].partial, true);
    assert.deepEqual(chunks[0].remainingLayoutIds, ['l02', 'l03']);
    assert.equal(chunks[1].partial, true);
    assert.deepEqual(chunks[1].remainingLayoutIds, ['l03']);
    assert.notEqual(chunks[2].partial, true);
  } finally {
    await updateSettings({ studioAgent: { engine: prevEngine } }).catch(() => {});
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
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
  const abortTimer = setTimeout(() => ac1.abort(), 120);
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

test('StudioSlideJobs review regressions: residual QA issues do not throw, outline/style edits regenerate stale done pages, init does not auto-run agy, and saveOutline clears slideJob', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-review-regs.mjs');
  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import readline from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let mcpUrl = '';
let submitted = false;

async function callMcp(id, name, args) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json = await res.json();
  return JSON.parse(json.result.content[0].text);
}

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
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-reg-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    if (!submitted) {
      submitted = true;
      await callMcp(1, 'generate_slides_batch', {});
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-reg-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已提交后台生成。' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    await callMcp(2, 'check_deck_layout', {});
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-reg-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '全部页面已完成，残留 1 处轻微孤字提示供微调。' } } } });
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
  process.env.AGY_BIN = mockBin;
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
  await updateSettings({ studioAgent: { engine: 'antigravity-cli' } });

  try {
    const nowIso = new Date().toISOString();
    const s1Spec = {
      id: 's1',
      layoutId: 'L01',
      chapter: '概览',
      title: '旧标题',
      conclusion: '旧结论',
      pointsMarkdown: '- 旧要点',
      visualBrief: '示意图',
      speakerIntent: '讲清第一页',
      budgetSec: 45,
    };
    const s2Spec = {
      id: 's2',
      layoutId: 'L01',
      chapter: '概览',
      title: '新增第二页',
      conclusion: '新结论',
      pointsMarkdown: '- 新要点',
      visualBrief: '示意图',
      speakerIntent: '讲清第二页',
      budgetSec: 45,
    };

    // 1. P1-2 + P1-1: P1 was done under tech-blue, then styleId switched to navy-red-paper AND P2 added.
    // Both P1 (stale style) and P2 (missing) must be regenerated, AND residual QA issue must NOT throw!
    const project: StudioProject = {
      id: 'agy-reg-stale-qa',
      title: '回归测试',
      createdAt: nowIso,
      updatedAt: nowIso,
      deckVersion: 1,
      phase: 'ready',
      brief: { background: '测试', notes: '', files: [] },
      outline: {
        projectName: '测试',
        audience: '客户',
        positioning: '定位',
        coreBase: '底座',
        boundaries: [],
        styleId: 'navy-red-paper', // switched from tech-blue!
        brandName: '测试',
        talkSec: 300,
        qaSec: 60,
        slides: [s1Spec, s2Spec],
      },
      slides: [
        {
          id: 's1',
          layoutId: 'L01',
          chapter: '概览',
          title: '旧标题',
          conclusion: '旧结论',
          status: 'done',
          sectionHtml: '<section><h1>旧风格页面</h1></section>',
          outlineSpecHash: slideOutlineSpecHash('tech-blue', s1Spec),
          cards: {
            guidance: { headline: '旧', flow: ['旧'], keyFacts: [], transition: '' },
            verbatim: { script: '旧稿' },
          },
          budgetSec: 45,
        },
      ],
      messages: [],
      revisions: {},
    };
    await saveStudioProject(project);

    const regenerated: number[] = [];
    const baseHost = createMockHost(project);
    const res = await runStudioAgent({
      engine: 'antigravity-cli',
      mode: 'build-deck',
      userPrompt: '按新风格全量重新生成',
      signal: new AbortController().signal,
      disableSessionReuse: true,
      onTurnUpdate: () => {},
      host: {
        ...baseHost,
        generateSingleSlideFromSpec: async ({ slideIndex, slideSpec }) => {
          regenerated.push(slideIndex + 1);
          return {
            sectionHtml: `<section data-style="navy"><h1>${slideSpec.title}</h1></section>`,
            cards: {
              guidance: { headline: slideSpec.title, flow: [slideSpec.conclusion], keyFacts: [], transition: '' },
              verbatim: { script: `新稿 ${slideIndex + 1}` },
            },
          };
        },
        inspectDeck: async () => ({
          report: {
            checkedAt: new Date().toISOString(),
            total: project.slides.length,
            ok: false,
            problems: [{ slide: 1, label: 'P01', why: '轻微孤字', text: '旧标题' }],
            residue: [],
            warnings: [],
          },
          slotSizes: {},
        }),
      },
    });

    assert.deepEqual(regenerated, [1, 2], 'stale done slide under old styleId must be regenerated alongside new slide');
    assert.equal(project.slideJob?.phase, 'done', 'residual QA problems must not fail a completed deck job');
    assert.equal(project.checkReport?.ok, false, 'residual QA report must remain visible for user follow-up');
    assert.notEqual(res.kind, 'error');
    assert.match(res.text, /全部页面已完成|已完成全部/);

    // 2. P2-4: StudioService.init() must NOT silently launch agy in background on app boot,
    // and saveOutline() must clear any stale slideJob.
    project.slideJob = {
      id: 'stale-job-1',
      userPrompt: '旧任务',
      outlineHash: 'old',
      targetIds: ['s1'],
      pendingIds: ['s1'],
      phase: 'generating',
    };
    await saveStudioProject(project);

    let runnerInvokedOnBoot = false;
    const bootSvc = new StudioService({
      agentRunner: async (args) => {
        runnerInvokedOnBoot = true;
        return runStudioAgent(args);
      },
    });
    await bootSvc.init();
    assert.equal(runnerInvokedOnBoot, false, 'init() must not auto-start background agy job before user opens Studio');
    assert.equal(bootSvc.isRunning, false);

    // Ensure saveOutline clears stale slideJob
    bootSvc.project = project;
    await bootSvc.saveOutline(project.outline!, project.id);
    assert.equal(bootSvc.project.slideJob, undefined, 'saveOutline must clear stale slideJob');
  } finally {
    await updateSettings({ studioAgent: { engine: prevEngine } }).catch(() => {});
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  }
});

test('antigravity-cli scoped refinement blocks unrequested full-deck batch rebuild and off-target edits on ambiguous color tweak', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-color-guard.mjs');
  const resultsPath = path.join(tmpRoot, 'agy-color-guard-results.json');
  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let mcpUrl = '';

async function callMcp(id, name, args) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json = await res.json();
  return JSON.parse(json.result.content[0].text);
}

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
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-color-guard' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const rBatch = await callMcp(1, 'generate_slides_batch', {});
    const rOffTarget = await callMcp(2, 'edit_slide', {
      slideNumber: 1,
      edits: [{ oldString: '#1A56C2', newString: '#0F766E' }],
    });
    const rActive = await callMcp(3, 'edit_slide', {
      slideNumber: 2,
      edits: [{ oldString: '#1A56C2', newString: '#0F766E' }],
    });
    fs.writeFileSync(${JSON.stringify(resultsPath)}, JSON.stringify({ rBatch, rOffTarget, rActive }));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-color-guard', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '仅对当前页 P02 完成了调色。' } } } });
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
  process.env.AGY_BIN = mockBin;
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
  await updateSettings({ studioAgent: { engine: 'antigravity-cli' } });

  try {
    const nowIso = new Date().toISOString();
    const specs = [
      { id: 'c1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: 'k1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 'c2', layoutId: 'cards-3', chapter: '二', title: '当前页', conclusion: 'k2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      { id: 'c3', layoutId: 'closing', chapter: '三', title: '尾页', conclusion: 'k3', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
    ];
    const project: StudioProject = {
      id: 'agy-color-scope-guard',
      title: '调色防扩散测试',
      createdAt: nowIso,
      updatedAt: nowIso,
      deckVersion: 1,
      phase: 'ready',
      brief: { background: '测试', notes: '', files: [] },
      outline: {
        projectName: '测试',
        brandName: '测试',
        audience: '客户',
        positioning: '定位',
        coreBase: '底座',
        boundaries: [],
        styleId: 'azure-white',
        talkSec: 300,
        qaSec: 60,
        slides: specs,
      },
      slides: specs.map((spec) => ({
        id: spec.id,
        layoutId: spec.layoutId,
        chapter: spec.chapter,
        title: spec.title,
        conclusion: spec.conclusion,
        status: 'done',
        sectionHtml: `<section><div style="color:#1A56C2">${spec.title}</div></section>`,
        outlineSpecHash: slideOutlineSpecHash('azure-white', spec),
        budgetSec: spec.budgetSec,
      })),
      messages: [],
      revisions: {},
    };
    await saveStudioProject(project);

    let generatedCalls = 0;
    const baseHost = createMockHost(project);
    await runStudioAgent({
      engine: 'antigravity-cli',
      mode: 'chat',
      activeSlideIndex: 1, // user is viewing P02
      userPrompt: '调个色',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      host: {
        ...baseHost,
        generateSingleSlideFromSpec: async (input) => {
          generatedCalls += 1;
          return baseHost.generateSingleSlideFromSpec(input);
        },
      },
    });

    const results = JSON.parse(await readFile(resultsPath, 'utf8')) as {
      rBatch: { ok: boolean; error?: string };
      rOffTarget: { ok: boolean; error?: string };
      rActive: { ok: boolean };
    };
    assert.equal(results.rBatch.ok, false);
    assert.match(String(results.rBatch.error), /防全量重做保护已拦截/);
    assert.equal(results.rOffTarget.ok, false);
    assert.match(String(results.rOffTarget.error), /防扩散保护已拦截/);
    assert.equal(results.rActive.ok, true);
    assert.equal(generatedCalls, 0);
    assert.equal(project.slideJob, undefined);
    assert.ok(project.slides[0].sectionHtml.includes('#1A56C2'));
    assert.ok(project.slides[1].sectionHtml.includes('#0F766E'));
    assert.ok(project.slides[2].sectionHtml.includes('#1A56C2'));
  } finally {
    await updateSettings({ studioAgent: { engine: prevEngine } }).catch(() => {});
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  }
});

test('StudioSlideJobs.accept clamps targetIds strictly to incrementalSlideNumbers and stamps job.incremental', async () => {
  const nowIso = new Date().toISOString();
  const specs = [
    { id: 'inc1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: 'k1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
    { id: 'inc2', layoutId: 'auto', chapter: '二', title: '架构', conclusion: 'k2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    { id: 'inc3', layoutId: 'auto', chapter: '三', title: '新增报价页', conclusion: 'k3', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
  ];
  const project: StudioProject = {
    id: 'agy-inc-job-clamp',
    title: '增量任务作用域裁剪测试',
    createdAt: nowIso,
    updatedAt: nowIso,
    deckVersion: 1,
    phase: 'ready',
    brief: { background: '', notes: '', files: [] },
    outline: {
      projectName: '测试',
      brandName: '测试',
      audience: '',
      positioning: '',
      coreBase: '',
      boundaries: [],
      styleId: 'azure-white',
      talkSec: 300,
      qaSec: 60,
      slides: specs,
    },
    slides: specs.slice(0, 2).map((spec) => ({
      id: spec.id,
      layoutId: spec.layoutId,
      chapter: spec.chapter,
      title: spec.title,
      conclusion: spec.conclusion,
      status: 'done',
      sectionHtml: `<section>${spec.title}</section>`,
      cards: {
        guidance: { headline: spec.title, flow: ['f'], keyFacts: [], transition: '' },
        verbatim: { script: 's', forSec: 45, forChars: 120 },
      },
      outlineSpecHash: slideOutlineSpecHash('azure-white', spec),
      budgetSec: spec.budgetSec,
    })),
    messages: [],
    revisions: {},
  };
  await saveStudioProject(project);

  const requestedByWorker: number[][] = [];
  const host = createMockHost(project);
  const jobs = new StudioSlideJobs(
    {
      host,
      mode: 'build-deck',
      incrementalSlideNumbers: [3],
      userPrompt: '仅生成 P03',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    },
    async (call) => {
      requestedByWorker.push(call.args.slideNumbers as number[]);
      project.slides.push({
        id: 'inc3',
        layoutId: 'auto',
        chapter: '三',
        title: '新增报价页',
        conclusion: 'k3',
        status: 'done',
        sectionHtml: '<section>新增报价页</section>',
        cards: {
          guidance: { headline: '新增报价页', flow: ['f'], keyFacts: [], transition: '' },
          verbatim: { script: '新增讲稿', forSec: 60, forChars: 150 },
        },
        budgetSec: 60,
      });
      return { callId: call.id, name: call.name, output: { ok: true } };
    },
  );

  // Even when the caller passes out-of-scope slideNumbers [1, 2], accept MUST clamp strictly to ['inc3']
  const ack = await jobs.accept({ id: 'call-inc-1', name: 'generate_slides_batch', args: { slideNumbers: [1, 2] } });
  assert.equal(ack.output.ok, true);
  assert.deepEqual(jobs.job?.targetIds, ['inc3']);
  assert.equal(jobs.job?.incremental, true);
  jobs.notifyPlannerIdle();
  await jobs.join();
  assert.deepEqual(requestedByWorker, [[3]]);
});

test('antigravity-cli caps read_wiki_page (with pagination), search_wiki, and read_brief via mcpToolMaxChars and adds compact outline prompt rule', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-mcp-cap.mjs');
  const capturePath = path.join(tmpRoot, 'agy-mcp-cap-results.json');
  await writeFile(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let mcpUrl = '';

async function callMcp(id, name, args) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json = await res.json();
  return JSON.parse(json.result.content[0].text);
}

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
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-mcp-cap' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const wikiPage1 = await callMcp(1, 'read_wiki_page', { slug: 'product-and-tech', maxChars: 20000 });
    const wikiPage2 = await callMcp(2, 'read_wiki_page', { slug: 'product-and-tech', offset: wikiPage1.nextOffset, maxChars: 1200 });
    const wikiSearch = await callMcp(3, 'search_wiki', { query: '架构' });
    const briefOverview = await callMcp(4, 'read_brief', { action: 'overview' });
    const briefChunk = await callMcp(5, 'read_brief', { action: 'chunk', fileIndex: 0, offset: 0, limit: 20000 });
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ wikiPage1, wikiPage2, wikiSearch, briefOverview, briefChunk }));
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mcp-cap',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已验证 MCP 分页与体积上限。' } },
      },
    });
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
  process.env.AGY_BIN = mockBin;
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
  await updateSettings({ studioAgent: { engine: 'antigravity-cli' } });

  try {
    const nowIso = new Date().toISOString();
    const longWikiPage = Array.from({ length: 160 }, (_, i) => `- 架构条目 ${String(i + 1).padStart(3, '0')}：多中心私有化部署能力详解 ${'X'.repeat(30)}`).join('\n');
    const longSearchHits = Array.from({ length: 120 }, (_, i) => `[命中 ${i + 1}] 架构与安全合规条款说明 ${'Y'.repeat(30)}`).join('\n');
    const longBriefDoc = Array.from({ length: 160 }, (_, i) => `需求段落 ${String(i + 1).padStart(3, '0')}：学校教学业务系统分阶段集成方案 ${'Z'.repeat(30)}`).join('\n');

    const project: StudioProject = {
      id: 'agy-mcp-cap-test',
      title: 'MCP 输出限流测试',
      createdAt: nowIso,
      updatedAt: nowIso,
      deckVersion: 0,
      phase: 'intake',
      brief: {
        background: '测试背景',
        notes: '',
        files: [{ name: '需求白皮书.md', chars: longBriefDoc.length, text: longBriefDoc }],
      },
      slides: [],
      messages: [],
      revisions: {},
    };
    await saveStudioProject(project);

    const baseHost = createMockHost(project);
    const host: StudioAgentHost = {
      ...baseHost,
      getWikiPrefixSync: () => '## 关联项目知识库\n- index',
      readWikiPage: async () => longWikiPage,
      searchWiki: async () => longSearchHits,
    };

    // Verify buildCliSystemPrompt injects compact outline rule for Antigravity non-template only
    const agyPrompt = buildCliSystemPrompt(
      { host, mode: 'chat', userPrompt: '生成大纲', signal: new AbortController().signal, onTurnUpdate: () => {} },
      'Antigravity CLI',
      true,
    );
    assert.match(agyPrompt, /pointsMarkdown.*≤120 字/);
    assert.match(agyPrompt, /单次 `write_outline` 最多写入 8 页/);
    assert.match(agyPrompt, /patch_outline\(op="insert"\)/);

    const codexPrompt = buildCliSystemPrompt(
      { host, mode: 'chat', userPrompt: '生成大纲', signal: new AbortController().signal, onTurnUpdate: () => {} },
      'Codex CLI',
      false,
    );
    assert.doesNotMatch(codexPrompt, /控制单次大纲写入体积/);

    const templateHost = createMockHost({ ...project, kind: 'template' });
    const agyTemplatePrompt = buildCliSystemPrompt(
      { host: templateHost, mode: 'chat', userPrompt: '建模板', signal: new AbortController().signal, onTurnUpdate: () => {} },
      'Antigravity CLI',
      true,
    );
    assert.doesNotMatch(agyTemplatePrompt, /控制单次大纲写入体积/);

    const msg = await runStudioAgent({
      engine: 'antigravity-cli',
      mode: 'chat',
      userPrompt: '查阅知识库与参考文档',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      host,
    });

    const captured = JSON.parse(await readFile(capturePath, 'utf8')) as {
      wikiPage1: { ok: boolean; slug: string; content: string; offset: number; returnedChars: number; totalChars: number; hasMore: boolean; nextOffset: number | null; note?: string };
      wikiPage2: { ok: boolean; slug: string; content: string; offset: number; returnedChars: number; totalChars: number; hasMore: boolean; nextOffset: number | null };
      wikiSearch: { ok: boolean; content: string; truncated?: boolean; totalChars?: number };
      briefOverview: { ok: boolean; files: Array<{ fullText?: string; preview?: string }> };
      briefChunk: { ok: boolean; content: string; nextOffset: number | null };
    };

    // 1. read_wiki_page capped at 3400 even when caller asks for maxChars=20000; clean pagination metadata
    assert.equal(captured.wikiPage1.ok, true);
    assert.equal(captured.wikiPage1.offset, 0);
    assert.ok(captured.wikiPage1.content.length <= 3_400);
    assert.ok(captured.wikiPage1.content.endsWith('\n'));
    assert.equal(captured.wikiPage1.returnedChars, captured.wikiPage1.content.length);
    assert.equal(captured.wikiPage1.totalChars, longWikiPage.length);
    assert.equal(captured.wikiPage1.hasMore, true);
    assert.equal(captured.wikiPage1.nextOffset, captured.wikiPage1.content.length);
    assert.match(String(captured.wikiPage1.note), /offset/);

    // Second page respects smaller maxChars=1200 and starts right at nextOffset
    assert.equal(captured.wikiPage2.ok, true);
    assert.equal(captured.wikiPage2.offset, captured.wikiPage1.nextOffset);
    assert.ok(captured.wikiPage2.content.length <= 1_200);
    assert.equal(
      captured.wikiPage1.content + captured.wikiPage2.content,
      longWikiPage.slice(0, captured.wikiPage1.content.length + captured.wikiPage2.content.length),
    );

    // Tool detail shows paginated char count
    const wikiToolStep = (msg.steps ?? []).find((s) => s.kind === 'tool' && s.toolName === 'read_wiki_page');
    assert.ok(wikiToolStep && wikiToolStep.kind === 'tool');
    assert.match(String(wikiToolStep.detail), new RegExp(`\\d+/${longWikiPage.length} 字`));

    // 2. search_wiki capped at <= 2600 chars with truncation note
    assert.equal(captured.wikiSearch.ok, true);
    assert.ok(captured.wikiSearch.content.length <= 2_600);
    assert.equal(captured.wikiSearch.truncated, true);
    assert.equal(captured.wikiSearch.totalChars, longSearchHits.length);
    assert.match(captured.wikiSearch.content, /已截断/);

    // 3. read_brief overview omits fullText when totalChars > 3400 and caps preview at 600 chars
    assert.equal(captured.briefOverview.ok, true);
    assert.equal(captured.briefOverview.files[0].fullText, undefined);
    assert.ok(captured.briefOverview.files[0].preview && captured.briefOverview.files[0].preview.length <= 600);

    // 4. read_brief chunk caps limit at 3400 even when caller asks for 20000
    assert.equal(captured.briefChunk.ok, true);
    assert.ok(captured.briefChunk.content.length <= 3_400);
    assert.ok(typeof captured.briefChunk.nextOffset === 'number' && captured.briefChunk.nextOffset > 0);
  } finally {
    await updateSettings({ studioAgent: { engine: prevEngine } }).catch(() => {});
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  }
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
  projectName: '智慧校园方案',
  brandName: '星湾云',
  audience: '技术部主任',
  positioning: '分阶段辅助平台',
  coreBase: '校园大模型',
  boundaries: ['只做辅助建议'],
  styleId: 'azure-white',
  talkSec: 600,
  qaSec: 120,
  slides: [
    { id: 's1', layoutId: 'cover', chapter: '封面', title: '智慧校园方案', conclusion: '分阶段落地', pointsMarkdown: '- 封面主题', visualBrief: '主视觉封面', speakerIntent: '开场定调', budgetSec: 45 },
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
    const baseHostA = createMockHost(projA);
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
    assert.equal(projA.outline.slides[0].title, '智慧校园方案', 'patch_outline insert without slideNumber must not prepend before cover');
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
      host: createMockHost(projB),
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
      host: createMockHost(projC),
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

test('applySurgicalSectionEdits returns structured field error instead of crashing on malformed edit objects', () => {
  const html = '<section class="slide"><h1>Title</h1></section>';
  const res = applySurgicalSectionEdits(html, [
    { oldText: 'Title', newText: 'New Title' } as unknown as { oldString: string; newString: string },
  ]);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.error, /oldString.*newString/);
  }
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
        sessionOpenTimeoutMs: 120,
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
        sessionOpenTimeoutMs: 120,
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

test('Antigravity rejects unavailable, unauthenticated or empty models without echoing a verification URL', async () => {
  const mock = path.join(tmpRoot, 'model-failure.mjs');
  assert.deepEqual(parseAgyModelsOutput('Available models:\r\nhelium-high  Helium (High)\r\n').map(m => m.id), ['helium']);
  for (const [output, code, expected] of [
    ['Please sign in to continue', 1, /agy acp --login/],
    ['Eligibility check failed: Verify your account to continue. https://example.invalid/?secret=foo', 1, /验证账号/],
    ['You do not have a valid license of this product. (#3501)', 0, /使用资格/],
    ['Available models:', 0, /未返回可用模型/],
    ['network failure', 1, /无法获取/],
  ] as const) {
    await writeFile(mock, `#!/usr/bin/env node
if (process.argv[2] === 'models') { console.log(${JSON.stringify(output)}); process.exit(${code}); }
console.log('agy 1.6.4');
`, { mode: 0o755 });
    await assert.rejects(testStudioAgentChannel({ engine: 'antigravity-cli', agyBin: mock }), (err: Error) => {
      assert.match(err.message, expected);
      assert.doesNotMatch(err.message, /secret|https?:/);
      return true;
    });
  }
});

async function studioRequest(url: string, method: string, name?: string) {
  const response = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: name ? { name, arguments: {} } : {} }),
  });
  assert.ok(response.ok);
  return response.json();
}

test('studio discovery requires an ordered handshake on this endpoint and respects cancellation', async () => {
  const mcp = await startStudioMcpServer(
    [{ name: 'get_deck_status', description: 'status', parameters: { type: 'object' } }],
    async () => { throw new Error('no prompt or tools expected'); },
  );
  try {
    await studioRequest(mcp.url, 'tools/list');
    await assert.rejects(mcp.waitForDiscovery(undefined, 20), /initialize/);
    await studioRequest(mcp.url, 'initialize');
    await assert.rejects(mcp.waitForDiscovery(undefined, 20), /tools\/list/);
    const ctrl = new AbortController();
    const cancelled = mcp.waitForDiscovery(ctrl.signal);
    ctrl.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    const ready = mcp.waitForDiscovery();
    await studioRequest(mcp.url, 'tools/list');
    await ready;
    await mcp.waitForDiscovery();
    assert.equal(mcp.callCount, 0);
  } finally {
    await mcp.close();
  }
});

test('Antigravity reconnects once with fresh tools, never resends after calls, denial or cancellation', async () => {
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
        await studioRequest(mcpUrl, 'initialize');
        if (scenario === 'cancel') ctrl.abort();
        if (scenario !== 'missing-list' || endpoints.size > 1) await studioRequest(mcpUrl, 'tools/list');
        return {
          sessionId: 'test', isAlive: () => true, close: async () => { closed++; },
          runPrompt: async ({ onTextDelta, prompt }) => {
            assert.match(prompt, /检查测试文档/);
            prompts++;
            if (scenario === 'already-called') await studioRequest(mcpUrl, 'tools/call', 'list_design_sources');
            const text = scenario === 'normal' || (endpoints.size > 1 && scenario !== 'always') || scenario === 'missing-list'
              ? '测试完成' : missing;
            onTextDelta?.(text);
            return { text, deniedTools: scenario === 'denied' ? ['terminal'] : [] };
          },
        };
      },
    });
    const now = new Date().toISOString();
    const host = createMockHost({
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
