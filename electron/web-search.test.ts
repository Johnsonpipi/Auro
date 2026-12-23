import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { isAllowedStudioAcpTool } from './agy-cli';
import { buildClaudeTurnToolArgs, resetClaudeCliFlagCacheForTest } from './claude-cli';
import { baseCodexExecArgs, buildCodexResumeArgs } from './codex-cli';
import { resetAgentCapabilityCachesForTest, runAgentTurn } from './llm-agent';
import { buildAgentSystemPrompt } from './studio-agent';
import type { WikiCliTurnExecutionInput, WikiCliTurnRunner } from './wiki-chat-agent';
import { WikiService } from './wiki-service';
import { loadWikiChatStore } from './wiki-store';

let tmpRoot = '';
let prevWikiRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-web-search-test-'));
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  process.env.WIKI_TEST_ROOT = tmpRoot;
});

after(async () => {
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

test('Antigravity ACP policy: allowWebSearch permits ONLY search_web/web_fetch while keeping host FS/shell/browser blocked', () => {
  const studioTools = new Set(['search_wiki', 'read_wiki_page']);

  // Default: web search tools are denied
  assert.equal(isAllowedStudioAcpTool({ name: 'search_web', kind: 'search' }, studioTools), false);
  assert.equal(isAllowedStudioAcpTool({ name: 'web_fetch', kind: 'fetch' }, studioTools), false);

  // Opt-in: ONLY search_web / web_fetch are approved alongside studio MCP tools
  assert.equal(
    isAllowedStudioAcpTool({ name: 'search_web', kind: 'search' }, studioTools, { allowWebSearch: true }),
    true,
  );
  assert.equal(
    isAllowedStudioAcpTool({ name: 'web_fetch', kind: 'fetch' }, studioTools, { allowWebSearch: true }),
    true,
  );
  assert.equal(
    isAllowedStudioAcpTool({ name: 'mcp_studio_search_wiki', kind: 'read' }, studioTools, { allowWebSearch: true }),
    true,
  );

  // Host shell, filesystem, browser, execute kind, and foreign MCP servers remain strictly blocked
  for (const dangerous of [
    { name: 'run_command', kind: 'execute' },
    { name: 'search_web', kind: 'execute' },
    { name: 'read_file', kind: 'read' },
    { name: 'write_file', kind: 'edit' },
    { name: 'edit_file', kind: 'edit' },
    { name: 'grep_search', kind: 'search' },
    { name: 'find_by_name', kind: 'search' },
    { name: 'browser_navigate', kind: 'other' },
    { name: 'search_web', kind: 'search', _meta: { server_name: 'evil-mcp' } },
  ]) {
    assert.equal(
      isAllowedStudioAcpTool(dangerous, studioTools, { allowWebSearch: true }),
      false,
      `Expected ${JSON.stringify(dangerous)} to remain blocked`,
    );
  }
});

test('Claude CLI tool args: webSearch unlocks WebSearch/WebFetch only while preserving host tool bans', () => {
  resetClaudeCliFlagCacheForTest();

  const off = buildClaudeTurnToolArgs('/usr/local/bin/claude', ['search_wiki', 'read_wiki_page'], false);
  assert.deepEqual(off.allowedTools, ['mcp__studio__search_wiki', 'mcp__studio__read_wiki_page']);
  assert.match(off.disallowedTools, /\bWebSearch\b/);
  assert.match(off.disallowedTools, /\bWebFetch\b/);
  assert.match(off.disallowedTools, /\bBash\b/);
  const offToolsIdx = off.hardeningArgs.indexOf('--tools');
  assert.ok(offToolsIdx >= 0);
  assert.equal(off.hardeningArgs[offToolsIdx + 1], '');

  const on = buildClaudeTurnToolArgs('/usr/local/bin/claude', ['search_wiki', 'read_wiki_page'], true);
  assert.deepEqual(on.allowedTools, [
    'mcp__studio__search_wiki',
    'mcp__studio__read_wiki_page',
    'WebSearch',
    'WebFetch',
  ]);
  assert.doesNotMatch(on.disallowedTools, /\bWebSearch\b/);
  assert.doesNotMatch(on.disallowedTools, /\bWebFetch\b/);
  assert.match(on.disallowedTools, /\bBash\b/);
  assert.match(on.disallowedTools, /\bRead\b/);
  assert.match(on.disallowedTools, /\bWrite\b/);
  assert.match(on.disallowedTools, /\bEdit\b/);
  const onToolsIdx = on.hardeningArgs.indexOf('--tools');
  assert.ok(onToolsIdx >= 0);
  assert.equal(on.hardeningArgs[onToolsIdx + 1], 'WebSearch,WebFetch');
});

test('Codex CLI args: webSearch prepends --search before exec/resume while preserving read-only & shell_tool bans', () => {
  const offExec = baseCodexExecArgs('o4-mini', { ephemeral: true, webSearch: false });
  assert.equal(offExec[0], 'exec');
  assert.ok(!offExec.includes('--search'));

  const onExec = baseCodexExecArgs('o4-mini', { ephemeral: false, webSearch: true });
  assert.equal(onExec[0], '--search');
  assert.equal(onExec[1], 'exec');
  assert.ok(onExec.includes('read-only'));
  assert.ok(onExec.includes('shell_tool'));

  const onResume = buildCodexResumeArgs('thr-123', 'mcp_servers.studio={url="http://127.0.0.1:9999"}', 'o4-mini', '', [], {
    webSearch: true,
  });
  assert.equal(onResume[0], '--search');
  assert.equal(onResume[1], 'exec');
  assert.equal(onResume[2], 'resume');
  assert.ok(onResume.includes('sandbox_mode="read-only"'));
  assert.ok(onResume.includes('shell_tool'));
});

test('Builtin API webSearch sends google_search / enable_search and degrades gracefully on 400 incompatibility', async () => {
  resetAgentCapabilityCachesForTest();

  // 1. Gemini: sends { google_search: {} } alongside functionDeclarations, retries cleanly without it on 400
  const geminiBodies: Array<Record<string, unknown>> = [];
  const geminiFetch: typeof fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    geminiBodies.push(body);
    if (geminiBodies.length === 1) {
      return new Response(
        JSON.stringify({ error: { message: 'Tool use with function calling is unsupported with google_search' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: '已完成降级回复' }] }, finishReason: 'STOP' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const gRes = await runAgentTurn(
    '你是助手',
    [{ role: 'user', text: '查询最新行业数据' }],
    [
      {
        name: 'search_wiki',
        description: 'search wiki',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      },
    ],
    {
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      apiKey: 'test-key',
      webSearch: true,
      fetchImpl: geminiFetch,
    },
  );
  assert.equal(gRes.text, '已完成降级回复');
  assert.equal(geminiBodies.length, 2);
  const firstTools = geminiBodies[0].tools as Array<Record<string, unknown>>;
  assert.ok(firstTools.some((t) => 'google_search' in t));
  assert.ok(firstTools.some((t) => 'functionDeclarations' in t));
  const secondTools = geminiBodies[1].tools as Array<Record<string, unknown>>;
  assert.ok(!secondTools.some((t) => 'google_search' in t));
  assert.ok(secondTools.some((t) => 'functionDeclarations' in t));

  // 2. DashScope OpenAI-compatible: sends enable_search: true and retries cleanly if rejected
  const dashBodies: Array<Record<string, unknown>> = [];
  const dashFetch: typeof fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    dashBodies.push(body);
    if (dashBodies.length === 1) {
      return new Response(
        JSON.stringify({ error: { message: 'Unknown parameter: enable_search' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    const ssePayload = `data: ${JSON.stringify({
      choices: [{ delta: { content: '通义降级成功' }, finish_reason: 'stop' }],
    })}\n\ndata: [DONE]\n\n`;
    return new Response(ssePayload, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }) as typeof fetch;

  const dRes = await runAgentTurn(
    '你是助手',
    [{ role: 'user', text: '查询行业动态' }],
    [],
    {
      provider: 'openai',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-max',
      apiKey: 'test-key',
      webSearch: true,
      fetchImpl: dashFetch,
    },
  );
  assert.equal(dRes.text, '通义降级成功');
  assert.equal(dashBodies.length, 2);
  assert.equal(dashBodies[0].enable_search, true);
  assert.equal(dashBodies[1].enable_search, undefined);
});

test('Wiki Chat enforces strictGrounding over webSearch and invalidates CLI session when webSearch toggles', async () => {
  const cliCalls: WikiCliTurnExecutionInput[] = [];
  let seq = 0;
  const mockCliRunner: WikiCliTurnRunner = async (input) => {
    cliCalls.push(input);
    seq += 1;
    const text = `CLI 第 ${seq} 轮回答（webSearch=${input.webSearch}）`;
    input.onTextDelta(text);
    return {
      text,
      sessionId: input.resumeSessionId ?? `cli-sess-${seq}`,
    };
  };

  const svc = new WikiService(undefined, undefined, undefined, mockCliRunner);
  const wiki = await svc.create({ name: '联网开关测试项目' });

  // Turn 1: strictGrounding=true forces webSearch=false even if caller passes webSearch=true
  await svc.chat({
    wikiId: wiki.id,
    prompt: '项目红线是什么？',
    strictGrounding: true,
    webSearch: true,
    modelSelection: { engine: 'antigravity-cli', model: 'neon-medium' },
  });
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0].webSearch, false);

  // Turn 2: strictGrounding=false + webSearch=true -> cold start new CLI session with webSearch=true
  await svc.chat({
    wikiId: wiki.id,
    prompt: '帮我查查竞品 2026 最新动态',
    strictGrounding: false,
    webSearch: true,
    modelSelection: { engine: 'antigravity-cli', model: 'neon-medium' },
  });
  assert.equal(cliCalls.length, 2);
  assert.equal(cliCalls[1].webSearch, true);
  assert.equal(cliCalls[1].resumeSessionId, undefined);
  assert.match(cliCalls[1].systemPrompt, /联网搜索/);

  const storeAfterTurn2 = await loadWikiChatStore(wiki.id);
  const sessAfterTurn2 = storeAfterTurn2.sessions.find((s) => s.id === storeAfterTurn2.activeSessionId)!;
  assert.equal(sessAfterTurn2.cliSession?.webSearch, true);

  // Turn 3: same strictGrounding=false + webSearch=true -> warm resume!
  await svc.chat({
    wikiId: wiki.id,
    prompt: '展开第二点',
    strictGrounding: false,
    webSearch: true,
    modelSelection: { engine: 'antigravity-cli', model: 'neon-medium' },
  });
  assert.equal(cliCalls.length, 3);
  assert.equal(cliCalls[2].webSearch, true);
  assert.equal(cliCalls[2].resumeSessionId, 'cli-sess-2');

  // Turn 4: toggle webSearch back to false -> invalidates prior web-enabled session (cold start)
  await svc.chat({
    wikiId: wiki.id,
    prompt: '只整理我刚才的要点',
    strictGrounding: false,
    webSearch: false,
    modelSelection: { engine: 'antigravity-cli', model: 'neon-medium' },
  });
  assert.equal(cliCalls.length, 4);
  assert.equal(cliCalls[3].webSearch, false);
  assert.equal(cliCalls[3].resumeSessionId, undefined);
});

test('Studio system prompt includes web-search addendum only when webSearch is enabled', () => {
  const withoutWeb = buildAgentSystemPrompt();
  const withWeb = buildAgentSystemPrompt({ webSearch: true } as never);
  assert.doesNotMatch(withoutWeb, /联网搜索能力（本轮已开启）/);
  assert.match(withWeb, /联网搜索能力（本轮已开启）/);
  assert.notEqual(withoutWeb, withWeb);
});

test('StudioService.importPptxForRedesign forwards webSearch option into sendChat', async () => {
  const { StudioService } = await import('./studio-service');
  const { writeFile } = await import('node:fs/promises');
  const JSZip = (await import('jszip')).default;

  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
  );
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
  );
  zip.file(
    'ppt/slides/slide1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>原稿首页标题</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`,
  );

  const pptxPath = path.join(tmpRoot, 'sample-redesign.pptx');
  await writeFile(pptxPath, await zip.generateAsync({ type: 'nodebuffer' }));

  const prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  process.env.STUDIO_TEST_ROOT = tmpRoot;
  try {
    const svc = new StudioService();
    const sentInputs: Array<Record<string, unknown>> = [];
    (svc as any).sendChat = async (input: Record<string, unknown>) => {
      sentInputs.push(input);
      return svc.state();
    };

    await svc.importPptxForRedesign(pptxPath, {
      prompt: '补充 2026 行业对比',
      webSearch: true,
    });
    if ((svc as any).pendingHubChat) {
      await (svc as any).pendingHubChat;
    }

    assert.equal(sentInputs.length, 1);
    assert.equal(sentInputs[0].webSearch, true);
    assert.match(String(sentInputs[0].prompt ?? ''), /补充 2026 行业对比/);

    // Also verify webSearch=false/omitted does not pass webSearch: true
    await svc.importPptxForRedesign(pptxPath, {
      prompt: '仅本地润色',
      webSearch: false,
    });
    if ((svc as any).pendingHubChat) {
      await (svc as any).pendingHubChat;
    }

    assert.equal(sentInputs.length, 2);
    assert.equal(sentInputs[1].webSearch, undefined);
  } finally {
    if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  }
});
