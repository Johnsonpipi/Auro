import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import type { Part } from './llm';
import type { WikiLlmCaller } from './wiki-compiler';
import { WikiService } from './wiki-service';
import {
  detectSimilarQaItems,
  resolveWikiRawFilePath,
  wikiDir,
  wikiIndexPath,
  wikiLogPath,
  wikiPagePath,
  wikiQaMarkdownPath,
  wikiSchemaPath,
} from './wiki-store';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-wiki-test-'));
  process.env.WIKI_TEST_ROOT = tmpRoot;
});

after(async () => {
  delete process.env.WIKI_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

test('WikiService creates multi-wiki directories with SCHEMA, index, pages, log, and supports CRUD', async () => {
  const svc = new WikiService();
  const w1 = await svc.create({ name: '拾光书屋智慧校园', description: '校园产品线统一口径' });
  const w2 = await svc.create({ name: '售前方法论', description: '内部培训口径' });

  assert.equal(existsSync(wikiSchemaPath(w1.id)), true);
  assert.equal(existsSync(wikiIndexPath(w1.id)), true);
  assert.equal(existsSync(wikiLogPath(w1.id)), true);
  assert.equal(existsSync(wikiPagePath(w1.id, 'stance-and-redlines')), true);
  assert.equal(existsSync(wikiQaMarkdownPath(w1.id)), true);

  const list = await svc.refreshList();
  assert.equal(list.length, 2);
  assert.ok(list.some((w) => w.id === w1.id && w.name === '拾光书屋智慧校园'));
  assert.ok(list.some((w) => w.id === w2.id && w.name === '售前方法论'));

  const deleted = await svc.delete(w2.id);
  assert.equal(deleted, true);
  assert.equal((await svc.refreshList()).length, 1);
});

test('WikiService compiles ingested doc, detects conflicts, resolves them, and serves fast recall', async () => {
  const mockLlm: WikiLlmCaller = async <T>(systemPrompt: string) => {
    if (systemPrompt.includes('口径裁决') || systemPrompt.includes('采纳了一项新口径')) {
      return {
        markdown: '# 核心数据与事实\n\n- **单校私有化上线周期**：标准交付 4 周（含 2 周数据清洗） [来源: 实施SOP_v3.md]\n- **专项质控准确率**：96.4% [来源: 教学报告.md]',
      } as T;
    }
    return {
      summary: '提炼了定位红线与核心指标，发现上线周期口径冲突',
      factCount: 3,
      pageUpdates: [
        {
          slug: 'stance-and-redlines',
          markdown: '# 立场与底线红线\n\n- **安全底线**：校内服务器部署，学生笔记数据 100% 不出校区 [来源: 实施SOP_v3.md]\n- **商务红线**：现场不承诺免费定制接口与具体折扣 [来源: 实施SOP_v3.md]',
        },
        {
          slug: 'facts-and-metrics',
          markdown: '# 核心数据与事实\n\n- **单校私有化上线周期**：2 周内上线 [来源: 初稿.md]\n- **专项质控准确率**：96.4% [来源: 教学报告.md]',
        },
      ],
      conflicts: [
        {
          pageSlug: 'facts-and-metrics',
          topic: '单校私有化上线周期',
          existingClaim: '2 周内完成部署上线',
          existingSource: '初稿.md',
          incomingClaim: '标准交付 4 周（含 2 周数据清洗）',
        },
      ],
    } as T;
  };

  const svc = new WikiService(mockLlm);
  const wiki = await svc.create({ name: '教学质控方案' });
  const docPath = path.join(tmpRoot, '实施SOP_v3.md');
  await writeFile(docPath, '标准交付周期 4 周，校内私有化部署，数据不出校区，专项质控准确率 96.4%。', 'utf8');

  const afterIngest = await svc.ingestFiles(wiki.id, [docPath]);
  assert.ok(afterIngest);
  assert.equal(afterIngest.rawSources.length, 1);
  assert.equal(afterIngest.conflicts.length, 1);
  assert.equal(afterIngest.conflicts[0].topic, '单校私有化上线周期');

  // Synchronous Coach recall hits both stance cache and compiled facts page
  const ctx = svc.getCoachContextSync(wiki.id, '你们的专项质控准确率是多少？数据出不出校？');
  assert.match(ctx.stanceBlock, /100% 不出校区/);
  assert.match(ctx.recalledBlock, /96\.4%/);

  // Adopt conflict updates the markdown page and removes pending conflict
  const afterResolve = await svc.resolveConflict(wiki.id, afterIngest.conflicts[0].id, 'adopt');
  assert.ok(afterResolve);
  assert.equal(afterResolve.conflicts.length, 0);
  const factsMd = await readFile(wikiPagePath(wiki.id, 'facts-and-metrics'), 'utf8');
  assert.match(factsMd, /标准交付 4 周/);
});

test('WikiService captures Q&A drafts with semantic dedup, updates qa-bank.md, and recalls them in Coach', async () => {
  let callCount = 0;
  const mockLlm: WikiLlmCaller = async <T>(_systemPrompt: string, parts: Part[]) => {
    callCount += 1;
    const text = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    if (callCount === 1) {
      return {
        operations: [
          {
            action: 'create',
            targetId: '',
            badge: '数据安全',
            question: '大模型推理会不会把学生笔记上传公有云？',
            addedVariant: '',
            lead: '主任放心，校内服务器部署，笔记数据物理隔离绝不出校。',
            items: ['模型与检索全跑校内内网', '通过三级等保支持脱敏审计'],
            note: '可翻到 P08 配合展示隔离架构',
          },
        ],
      } as T;
    }
    const idMatch = text.match(/id:\s*(qa-[a-z0-9]+)/i);
    return {
      operations: [
        {
          action: 'merge',
          targetId: idMatch?.[1] ?? '',
          badge: '数据安全',
          question: '大模型推理会不会把学生笔记上传公有云？',
          addedVariant: '你们支持纯本地私有化部署、不连外网吗？',
          lead: '主任放心，校内服务器部署，拔掉外网线也能正常推理，笔记绝不出校。',
          items: ['推理与检索全跑校内服务器', '已通过三级等保与脱敏审计'],
          note: '可翻到 P08 配合展示隔离架构',
        },
      ],
    } as T;
  };

  const svc = new WikiService(mockLlm);
  const wiki = await svc.create({ name: '答辩复利测试库' });

  const first = await svc.captureQa(wiki.id, [
    {
      question: '大模型推理会不会把学生笔记传公有云？',
      lead: '校内私有化部署，绝不出校。',
      items: ['校内服务器运行'],
      deckName: 'AI研修方案',
    },
  ]);
  assert.equal(first.created, 1);
  assert.equal(first.merged, 0);
  assert.equal(first.wiki?.qaItems.length, 1);

  // Similarity detector spots near-duplicate before batch archive
  const matches = detectSimilarQaItems(first.wiki!.qaItems, [
    '笔记推理会不会上传到公有云？',
    '报价最低能打几折？',
  ]);
  assert.ok(matches[0].matchedId);
  assert.equal(matches[1].matchedId, null);

  // Second capture semantically merges into existing Q&A and bumps hits to 2
  const second = await svc.captureQa(
    wiki.id,
    [
      {
        question: '你们支持纯本地私有化部署、不连外网吗？',
        lead: '拔掉外网也能跑。',
        items: ['纯校内推理'],
      },
    ],
    { title: '试点评审答辩实录', markdown: '# 实录\n- 评委提问私有化部署' },
  );
  assert.equal(second.created, 0);
  assert.equal(second.merged, 1);
  assert.equal(second.wiki?.qaItems.length, 1);
  assert.equal(second.wiki?.qaItems[0].hits, 2);
  assert.ok(second.wiki?.qaItems[0].variants.includes('你们支持纯本地私有化部署、不连外网吗？'));
  assert.equal(second.wiki?.rawSources.some((r) => r.kind === 'session'), true);

  // Verify qa-bank.md on disk reflects merged item
  const qaMd = await readFile(wikiQaMarkdownPath(wiki.id), 'utf8');
  assert.match(qaMd, /实战频次\*\*：2 次/);
  assert.match(qaMd, /拔掉外网线也能正常推理/);

  // Verify Coach recall immediately surfaces the merged real Q&A answer!
  const ctx = svc.getCoachContextSync(wiki.id, '模型推理出不出校？能不能纯本地部署？');
  assert.match(ctx.recalledBlock, /历史答辩真题参考/);
  assert.match(ctx.recalledBlock, /拔掉外网线也能正常推理/);
});

test('WikiService project chat grounds replies in enabled scope, verifies citations, persists across reload, and supports clear', async () => {
  let capturedPrompt = '';
  const mockLlm: WikiLlmCaller = async <T>(_system: string, parts: Parameters<WikiLlmCaller>[1]) => {
    capturedPrompt = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    return {
      answer: '标准私有化底座 2 周交付，首场景 4–6 周验收。',
      citations: [
        { kind: 'page', slug: 'facts-and-metrics', sourceId: '', label: '核心数据与事实' },
        { kind: 'page', slug: 'nonexistent-slug', sourceId: '', label: '伪造页' },
        { kind: 'raw', slug: '', sourceId: 'missing-raw-id', label: '不存在文件' },
      ],
      suggestedQa: {
        badge: '交付周期',
        question: '私有化部署需要多久？',
        lead: '底座 2 周就绪，首场景 4–6 周验收。',
        items: ['第 1–2 周完成容器化底座', '第 3–6 周完成首业务场景联调'],
        note: '',
      },
    } as T;
  };

  const svc = new WikiService(mockLlm);
  const wiki = await svc.create({ name: '小岛书屋解决方案', description: 'AtlasX + OrbitX 全栈方案' });
  await svc.updatePage(wiki.id, 'facts-and-metrics', '# 核心数据与事实\n- 交付周期 2+4 周');
  await svc.upsertQaItem(wiki.id, {
    badge: '安全',
    question: '数据会不会出内网？',
    lead: '100% 纯内网部署。',
    items: ['无公有云回传'],
  });

  // Scope disables QA while keeping wiki pages enabled
  const afterChat = await svc.chat(wiki.id, '交付周期多久？', { wiki: true, raw: true, qa: false });
  assert.ok(afterChat);
  assert.match(capturedPrompt, /核心数据与事实/);
  assert.doesNotMatch(capturedPrompt, /已挂载：答辩真题库/);

  assert.equal(afterChat.chatMessages?.length, 2);
  const reply = afterChat.chatMessages![1];
  assert.equal(reply.role, 'assistant');
  assert.equal(reply.citations?.length, 1);
  assert.equal(reply.citations?.[0].slug, 'facts-and-metrics');
  assert.equal(reply.suggestedQa?.badge, '交付周期');

  // Mark reply saved to Q&A and confirm persistence across reload
  const marked = await svc.markChatMessageSavedQa(wiki.id, reply.id);
  assert.equal(marked?.chatMessages?.[1].savedToQa, true);

  const reopened = await svc.openWiki(wiki.id);
  assert.equal(reopened?.chatMessages?.length, 2);
  assert.equal(reopened?.chatMessages?.[1].savedToQa, true);

  // Clear chat history cleanly
  const cleared = await svc.clearChat(wiki.id);
  assert.equal(cleared?.chatMessages?.length, 0);
});

test('WikiService suggestClusters groups uncategorized proposals cleanly via deterministic fallback', async () => {
  // Pass an LLM caller that throws so we explicitly exercise deterministic fallback clustering
  const failingLlm: WikiLlmCaller = async () => {
    throw new Error('offline');
  };
  const svc = new WikiService(failingLlm);
  const existing = await svc.create({ name: '星澜智能体解决方案' });

  const suggestions = await svc.suggestClusters([
    { key: 's1', title: '星澜智能体产品全景介绍', sourceKind: 'studio', slideCount: 22 },
    { key: 's2', title: '星湾书社智慧校园商业计划书', sourceKind: 'studio', slideCount: 13 },
    { key: 's3', title: '星湾书社产品手册', sourceKind: 'ppt', slideCount: 11 },
    { key: 's4', title: '青页 · 校园阅读 AI 平台', sourceKind: 'studio', slideCount: 18 },
    { key: 's5', title: '青页校园阅读AI平台售前方案', sourceKind: 'studio', slideCount: 10 },
    { key: 's6', title: '怎样整理书单', sourceKind: 'studio', slideCount: 7 },
  ]);

  const assignCluster = suggestions.find((c) => c.action === 'assign' && c.targetProjectId === existing.id);
  assert.ok(assignCluster);
  assert.deepEqual(assignCluster.proposalKeys, ['s1']);

  const createClusters = suggestions.filter((c) => c.action === 'create');
  assert.equal(createClusters.length, 2);
  const allGroupedKeys = new Set(suggestions.flatMap((c) => c.proposalKeys));
  assert.equal(allGroupedKeys.has('s6'), false); // singleton stays ungrouped
});

test('WikiService resolves local paths and builds external Agent access guide safely', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({
    name: '校园阅读 AI 知识库',
    description: '供外部 Agent 读取的统一售前口径库',
  });
  await svc.updatePage(wiki.id, 'stance-and-redlines', '# 立场与底线红线\n\n- 100% 私有化部署');
  const afterNote = await svc.ingestNote(wiki.id, '客户访谈纪要', '学校要求数据不出校区，支持国产化算力。');
  assert.ok(afterNote);
  assert.equal(afterNote.rawSources.length, 1);
  const rawId = afterNote.rawSources[0].id;

  const dirResolved = await svc.getPath(wiki.id);
  assert.equal(dirResolved?.path, path.resolve(wikiDir(wiki.id)));
  assert.equal(dirResolved?.exists, true);

  const indexResolved = await svc.getPath(wiki.id, { kind: 'index' });
  assert.equal(indexResolved?.path, path.resolve(wikiIndexPath(wiki.id)));
  assert.equal(indexResolved?.exists, true);

  const schemaResolved = await svc.getPath(wiki.id, { kind: 'schema' });
  assert.equal(schemaResolved?.path, path.resolve(wikiSchemaPath(wiki.id)));
  assert.equal(schemaResolved?.exists, true);

  const logResolved = await svc.getPath(wiki.id, { kind: 'log' });
  assert.equal(logResolved?.path, path.resolve(wikiLogPath(wiki.id)));
  assert.equal(logResolved?.exists, true);

  const qaResolved = await svc.getPath(wiki.id, { kind: 'qa' });
  assert.equal(qaResolved?.path, path.resolve(wikiQaMarkdownPath(wiki.id)));
  assert.equal(qaResolved?.exists, true);

  const pageResolved = await svc.getPath(wiki.id, { kind: 'page', slug: 'stance-and-redlines' });
  assert.equal(pageResolved?.path, path.resolve(wikiPagePath(wiki.id, 'stance-and-redlines')));
  assert.equal(pageResolved?.exists, true);

  const rawResolved = await svc.getPath(wiki.id, { kind: 'raw', sourceId: rawId });
  assert.ok(rawResolved);
  assert.equal(rawResolved.exists, true);
  assert.ok(rawResolved.path.startsWith(path.resolve(wikiDir(wiki.id), 'raw') + path.sep));

  // Security & invalid input guards
  assert.equal(await svc.getPath('../escape'), null);
  assert.equal(await svc.getPath(wiki.id, { kind: 'page', slug: '../wiki.json' as never }), null);
  assert.equal(await svc.getPath(wiki.id, { kind: 'raw', sourceId: 'missing-id' }), null);
  assert.equal(resolveWikiRawFilePath(wiki.id, '../wiki.json'), null);
  assert.equal(resolveWikiRawFilePath(wiki.id, 'pages/stance-and-redlines.md'), null);

  // External Agent access info includes exact paths and structured prompt
  const access = await svc.getAgentAccess(wiki.id);
  assert.ok(access);
  assert.equal(access.rootDir, path.resolve(wikiDir(wiki.id)));
  assert.equal(access.indexPath, path.resolve(wikiIndexPath(wiki.id)));
  assert.equal(access.schemaPath, path.resolve(wikiSchemaPath(wiki.id)));
  assert.equal(access.qaPath, path.resolve(wikiQaMarkdownPath(wiki.id)));
  assert.equal(access.rawSources.length, 1);
  assert.equal(access.rawSources[0].path, rawResolved.path);
  assert.equal(
    access.pages.find((p) => p.slug === 'stance-and-redlines')?.hasContent,
    true,
  );
  assert.match(access.agentPrompt, /校园阅读 AI 知识库/);
  assert.ok(access.agentPrompt.includes(access.rootDir));
  assert.ok(access.agentPrompt.includes(access.indexPath));
  assert.ok(access.agentPrompt.includes(access.qaPath));
});

test('upsertQaItem initializes hits=0 (待实战) and increments on real Q&A absorption', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '真题实战频次语义测试' });
  const afterManual = await svc.upsertQaItem(wiki.id, {
    badge: '成本',
    question: '首年投入预算怎么估算？',
    lead: '按试点规模分两阶段评估。',
    items: ['先单点试点验证 ROI', '再按工种扩展订阅'],
  });
  assert.ok(afterManual);
  assert.equal(afterManual.qaItems.length, 1);
  assert.equal(afterManual.qaItems[0].hits, 0);

  const qaMd = await readFile(wikiQaMarkdownPath(wiki.id), 'utf8');
  assert.match(qaMd, /待实战/);
  assert.doesNotMatch(qaMd, /1 次/);

  // Real rehearsal/meeting Q&A match merges and increments hits from 0 -> 1
  const absorbed = await svc.captureQa(wiki.id, [
    {
      badge: '成本',
      question: '首年投入预算怎么估算？',
      lead: '按试点规模分两阶段评估。',
      items: ['先单点试点验证 ROI'],
    },
  ]);
  assert.equal(absorbed.wiki?.qaItems[0].hits, 1);
});

test('Wiki compiler model setting normalizes and routes structured JSON compilation across API and CLI engines', async () => {
  const { normalizeWikiCompilerModel } = await import('./settings');
  const { runWikiCompilerJson } = await import('./wiki-compiler');

  // Normalization validates engine and sanitizes optional fields
  assert.equal(normalizeWikiCompilerModel(null), null);
  assert.equal(normalizeWikiCompilerModel({ engine: 'evil-engine' }), null);
  assert.deepEqual(
    normalizeWikiCompilerModel({
      engine: 'antigravity-cli',
      profileId: 'should-be-dropped-for-cli',
      model: '  gemini-4-neon  ',
      thinkingEffort: 'HIGH',
    }),
    { engine: 'antigravity-cli', model: 'gemini-4-neon', thinkingEffort: 'high' },
  );
  assert.deepEqual(
    normalizeWikiCompilerModel({
      engine: 'builtin',
      profileId: 'prof-1',
      model: 'qwen-plus',
      thinkingEffort: 'low',
    }),
    { engine: 'builtin', profileId: 'prof-1', model: 'qwen-plus', thinkingEffort: 'low' },
  );

  const schema = {
    type: 'OBJECT',
    properties: { summary: { type: 'STRING' } },
    required: ['summary'],
  };

  // 1. Default (null) routes to generateJson
  let defaultCalled = 0;
  const rDefault = await runWikiCompilerJson<{ summary: string }>(
    'sys',
    [{ text: 'user-doc' }],
    schema,
    undefined,
    {
      selection: null,
      generateJsonFn: (async () => {
        defaultCalled += 1;
        return { summary: 'default-api' };
      }) as never,
    },
  );
  assert.equal(defaultCalled, 1);
  assert.equal(rDefault.summary, 'default-api');

  // 2. Codex CLI routes to generateJsonViaCodexCli with model & effort
  let codexCaptured = null as { model?: string; effort?: string; prompt: string } | null;
  const rCodex = await runWikiCompilerJson<{ summary: string }>(
    'sys',
    [{ text: 'doc-body' }],
    schema,
    undefined,
    {
      selection: { engine: 'codex-cli', model: 'gpt-5.3-codex', thinkingEffort: 'medium' },
      generateCodexJsonFn: (async (
        _sys: string,
        prompt: string,
        _schema: Record<string, unknown>,
        opts?: { model?: string; effort?: string },
      ) => {
        codexCaptured = { model: opts?.model, effort: opts?.effort, prompt };
        return { summary: 'codex-ok' };
      }) as never,
    },
  );
  assert.equal(rCodex.summary, 'codex-ok');
  assert.deepEqual(codexCaptured, { model: 'gpt-5.3-codex', effort: 'medium', prompt: 'doc-body' });

  // 3. Claude CLI runs with empty tools, no persistence, no webSearch, and parses fenced JSON
  let claudeCaptured = null as Record<string, unknown> | null;
  let mcpClosedCount = 0;
  const fakeStartMcp = (async () => ({
    url: 'http://127.0.0.1:0/mcp',
    close: async () => {
      mcpClosedCount += 1;
    },
  })) as never;

  const rClaude = await runWikiCompilerJson<{ summary: string }>(
    'sys-claude',
    [{ text: 'claude-doc' }],
    schema,
    undefined,
    {
      selection: { engine: 'claude-cli', model: 'sonnet' },
      startMcpServerFn: fakeStartMcp,
      runClaudeTurnFn: (async (params: unknown) => {
        claudeCaptured = params as Record<string, unknown>;
        return { text: '```json\n{"summary":"claude-ok"}\n```' };
      }) as never,
    },
  );
  assert.equal(rClaude.summary, 'claude-ok');
  assert.equal(mcpClosedCount, 1);
  assert.deepEqual(claudeCaptured?.toolNames, []);
  assert.equal(claudeCaptured?.persistSession, false);
  assert.equal(claudeCaptured?.webSearch, false);
  assert.equal(claudeCaptured?.model, 'sonnet');
  assert.match(String(claudeCaptured?.systemPrompt ?? ''), /输出格式要求/);

  // 4. Antigravity CLI runs with empty tools, workspaceKey='wiki-compiler', no webSearch, and strips <think>
  let agyCaptured = null as Record<string, unknown> | null;
  const rAgy = await runWikiCompilerJson<{ summary: string }>(
    'sys-agy',
    [{ text: 'agy-doc' }],
    schema,
    undefined,
    {
      selection: { engine: 'antigravity-cli', model: 'gemini-4-neon', thinkingEffort: 'max' },
      startMcpServerFn: fakeStartMcp,
      runAgyTurnFn: (async (params: unknown) => {
        agyCaptured = params as Record<string, unknown>;
        return { text: '<think>reasoning</think>\n{"summary":"agy-ok"}' };
      }) as never,
    },
  );
  assert.equal(rAgy.summary, 'agy-ok');
  assert.equal(mcpClosedCount, 2);
  assert.deepEqual(agyCaptured?.toolNames, []);
  assert.equal(agyCaptured?.persistSession, false);
  assert.equal(agyCaptured?.webSearch, false);
  assert.equal(agyCaptured?.workspaceKey, 'wiki-compiler');
  assert.equal(agyCaptured?.model, 'gemini-4-neon');
  assert.equal(agyCaptured?.effort, 'xhigh');
});
