import { discoverStudioTools } from './test-support/mcp-discovery';
import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { startStudioMcpServer } from './codex-cli';
import { studioAgentSettings, updateSettings } from './settings';
import {
  applySurgicalSectionEdits,
  buildCliSystemPrompt,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import { editableFrame } from './studio-fixed-layout';
import { StudioService } from './studio-service';
import { slideOutlineSpecHash, StudioSlideJobs } from './studio-slide-jobs';
import { loadStudioProject, saveStudioProject } from './studio-store';
import { createMockAgyAgentHost } from './test-support/agy-cli-helpers';
import type { StudioProject } from './types';

let tmpRoot = '';
let prevAgyBin: string | undefined;
let prevStudioRoot: string | undefined;
let prevGeminiKey: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'agy-cli-tools-test-'));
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
  const host = createMockAgyAgentHost(project);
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
          await new Promise(r => setTimeout(r, 5));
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
        background: 'Northstar',
        notes: '',
        files: [],
      },
      outline: {
        projectName: 'Northstar',
        audience: '政企客户',
        positioning: '企业级数据平台',
        coreBase: '湖仓一体',
        boundaries: [],
        styleId: 'tech-blue',
        brandName: 'Northstar',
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
    let slideDelayMs = 15;
    const baseHost = createMockAgyAgentHost(project);
    const host: StudioAgentHost = {
      ...baseHost,
      saveProject: async () => {
        await baseHost.saveProject();
        if (await access(dropMarker).then(() => true, () => false)) {
          await writeFile(dropMarker + '.saved', '');
          for (let i = 0; i < 200 && await access(dropMarker).then(() => true, () => false); i++) {
            await new Promise(r => setTimeout(r, 5));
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
            await new Promise(r => setTimeout(r, 5));
          }
          await access(resultsPath);
        }
        generatedOrder.push(slideNum);
        if (slideNum === 3 && transientFailure) {
          transientFailure = false;
          throw new Error('ECONNRESET');
        }
        if (slideDelayMs > 0) await new Promise((r) => setTimeout(r, slideDelayMs));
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
      mcpBatchBudgetMs: 10,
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

    slideDelayMs = 0;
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
      host: { ...createMockAgyAgentHost(longDeck), generateSingleSlideFromSpec: host.generateSingleSlideFromSpec },
    });
    assert.deepEqual(generatedOrder, [7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    assert.ok(longDeck.slides.slice(0, 6).every((s, i) => s.sectionHtml.includes('已保存 ' + (i + 1))));
    assert.equal((await loadStudioProject(longDeck.id))?.slideJob?.phase, 'done');
    assert.equal(longDeck.checkReport?.ok, true);

    const stop = new AbortController();
    await runStudioAgent({
      engine: 'antigravity-cli', mode: 'build-deck', userPrompt: '恢复任务', recoverSlideJob: true,
      signal: stop.signal, onTurnUpdate: () => {},
      host: { ...createMockAgyAgentHost(stopSnapshot), generateSingleSlideFromSpec: async input => {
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
      host: { ...createMockAgyAgentHost(failureSnapshot), generateSingleSlideFromSpec: async input => {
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
    const baseHost = createMockAgyAgentHost(project);
    const host: StudioAgentHost = {
      ...baseHost,
      generateTemplateLayout: async ({ layout }) => {
        generatedLayoutIds.push(layout.id);
        // Before final chunk commits, existing project.slides must remain the old draft!
        seenMidwayHtml.push(project.slides[0]?.sectionHtml ?? '');
        await new Promise((r) => setTimeout(r, 30));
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
      mcpBatchBudgetMs: 18,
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
    const baseHost = createMockAgyAgentHost(project);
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
    const baseHost = createMockAgyAgentHost(project);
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
    const longBriefDoc = Array.from({ length: 160 }, (_, i) => `需求段落 ${String(i + 1).padStart(3, '0')}：医院临床业务系统零侵入集成方案 ${'Z'.repeat(30)}`).join('\n');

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

    const baseHost = createMockAgyAgentHost(project);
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

    const templateHost = createMockAgyAgentHost({ ...project, kind: 'template' });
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
