import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import type { AgyJsonSession, AgyJsonSessionOptions } from './agy-cli';
import { writeNodeCliMock } from './test-support/cli-mock';
import { decodeXml, MAX_PLAIN_BRIEF_BYTES, readBriefFile } from './brief-reader';
import { normalizeScriptResponse, normalizeSlideCardsResponse } from './card-generator';
import type { Part } from './llm';
import { normalizeProcessorOutput } from './meeting-processor';
import { mergeProjectProposals } from './project-proposals';
import { flushSettingsWrites, loadSettings, settingsView, updateSettings } from './settings';
import type {
  DeckSummary,
  StudioProjectSummary,
  WikiChatMessage,
  WikiConflictItem,
  WikiDetail,
  WikiRawSource,
} from './types';
import { extractQaDraftFromAnswer, resolveWikiModelRuntime } from './wiki-chat-agent';
import {
  applyConflictResolution,
  canRunWikiCompilerLlm,
  captureQaDraftsIntoWiki,
  commitMeetingFactsIntoWiki,
  compileSourceIntoWiki,
  extractSourceCitations,
  runWikiCompilerJson,
  suggestProposalClusters,
  type WikiLlmCaller,
} from './wiki-compiler';
import { MAX_HYDRATED_RAW_INDEXES, WikiService } from './wiki-service';
import {
  appendWikiLog,
  buildWikiRecallBundle,
  createWiki,
  detectSimilarQaItems,
  hydrateWikiRecallRawIndex,
  loadWiki,
  readWikiRawFile,
  removeWiki,
  resolveWikiRawFilePath,
  saveWikiDetail,
  wikiDir,
  wikiIndexPath,
  wikiLogPath,
  wikiPagePath,
  wikiQaMarkdownPath,
  wikiSchemaPath,
  writeWikiRawFile,
} from './wiki-store';

let tmpRoot = '';
let prevWikiRoot: string | undefined;
let prevSettingsRoot: string | undefined;
const ENV_KEY_NAMES = [
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'SILICONFLOW_API_KEY',
  'GEMINI_MODEL',
] as const;
const savedEnv: Record<string, string | undefined> = {};

function clearApiEnvVars(): void {
  for (const k of ENV_KEY_NAMES) {
    delete process.env[k];
  }
}

async function resetIsolatedSettings(subdir: string): Promise<void> {
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, subdir);
  clearApiEnvVars();
  await loadSettings();
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function createSparseFile(filePath: string, sizeBytes: number): Promise<void> {
  const fh = await open(filePath, 'w');
  try {
    await fh.truncate(sizeBytes);
  } finally {
    await fh.close();
  }
}

async function startTempServer(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-wiki-test-'));
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  for (const k of ENV_KEY_NAMES) savedEnv[k] = process.env[k];
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings-init');
  clearApiEnvVars();
  await loadSettings();
});

after(async () => {
  await flushSettingsWrites().catch(() => {});
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  for (const k of ENV_KEY_NAMES) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await loadSettings().catch(() => {});
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── Core WikiService CRUD, Compilation, Conflicts, Q&A Capture & Recall ──────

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

  // Card context recall hits both stance cache and compiled facts page
  const ctx = await svc.getCardContext(wiki.id, '你们的专项质控准确率是多少？数据出不出校？');
  assert.match(ctx.stanceBlock, /100% 不出校区/);
  assert.match(ctx.recalledBlock, /96\.4%/);

  // Adopt conflict updates the markdown page and removes pending conflict
  const afterResolve = await svc.resolveConflict(wiki.id, afterIngest.conflicts[0].id, 'adopt');
  assert.ok(afterResolve);
  assert.equal(afterResolve.conflicts.length, 0);
  const factsMd = await readFile(wikiPagePath(wiki.id, 'facts-and-metrics'), 'utf8');
  assert.match(factsMd, /标准交付 4 周/);
});

test('WikiService captures Q&A drafts with semantic dedup, updates qa-bank.md, and recalls them in card context', async () => {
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

  // Verify card recall immediately surfaces the merged real Q&A answer
  const ctx = await svc.getCardContext(wiki.id, '模型推理出不出校？能不能纯本地部署？');
  assert.match(ctx.recalledBlock, /历史答辩真题参考/);
  assert.match(ctx.recalledBlock, /拔掉外网线也能正常推理/);
});

test('WikiService suggestClusters groups uncategorized proposals cleanly via deterministic fallback', async () => {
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

  let claudeCaptured = null as { sys: string; user: string; model?: string; schema: Record<string, unknown> } | null;
  const rClaude = await runWikiCompilerJson<{ summary: string }>(
    'sys-claude',
    [{ text: 'claude-doc' }],
    schema,
    undefined,
    {
      selection: { engine: 'claude-cli', model: 'sonnet' },
      generateClaudeJsonFn: (async (
        sys: string,
        user: string,
        sc: Record<string, unknown>,
        opts?: { model?: string },
      ) => {
        claudeCaptured = { sys, user, model: opts?.model, schema: sc };
        return { summary: 'claude-ok' };
      }) as never,
    },
  );
  assert.equal(rClaude.summary, 'claude-ok');
  assert.equal(claudeCaptured?.sys, 'sys-claude');
  assert.equal(claudeCaptured?.user, 'claude-doc');
  assert.equal(claudeCaptured?.model, 'sonnet');
  assert.deepEqual(claudeCaptured?.schema, schema);

  let agyCaptured = null as {
    sys: string;
    user: string;
    model?: string;
    effort?: string;
    schema: Record<string, unknown>;
  } | null;
  const rAgy = await runWikiCompilerJson<{ summary: string }>(
    'sys-agy',
    [{ text: 'agy-doc' }],
    schema,
    undefined,
    {
      selection: { engine: 'antigravity-cli', model: 'gemini-4-neon', thinkingEffort: 'max' },
      generateAgyJsonFn: (async (
        sys: string,
        user: string,
        sc: Record<string, unknown>,
        opts?: { model?: string; effort?: string },
      ) => {
        agyCaptured = { sys, user, model: opts?.model, effort: opts?.effort, schema: sc };
        return { summary: 'agy-ok' };
      }) as never,
    },
  );
  assert.equal(rAgy.summary, 'agy-ok');
  assert.equal(agyCaptured?.sys, 'sys-agy');
  assert.equal(agyCaptured?.user, 'agy-doc');
  assert.equal(agyCaptured?.model, 'gemini-4-neon');
  assert.equal(agyCaptured?.effort, 'xhigh');
  assert.deepEqual(agyCaptured?.schema, schema);
});

// ── Wiki Compiler Model Routing, Profile Isolation & Safety Guards ───────────

test('P1-16: canRunWikiCompilerLlm evaluates CLI engines, independent builtin profiles, local endpoints, and fallback accurately', async () => {
  await resetIsolatedSettings('settings-p1-16-matrix');

  assert.equal(settingsView().apiKeySource, 'none');
  assert.equal(canRunWikiCompilerLlm(), false);
  assert.equal(
    canRunWikiCompilerLlm(async () => ({}) as never),
    true,
    'explicit callLlm override must always return true',
  );

  for (const engine of ['claude-cli', 'codex-cli', 'antigravity-cli'] as const) {
    await updateSettings({ wikiCompilerModel: { engine } });
    assert.equal(canRunWikiCompilerLlm(), true, `${engine} must not be blocked by default apiKeySource === none`);
  }

  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-secondary-keyed',
      name: 'Secondary Paid API',
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-secondary-1234',
      activate: false,
    },
  });
  await updateSettings({
    wikiCompilerModel: { engine: 'builtin', profileId: 'prof-secondary-keyed', model: 'gpt-4o-mini' },
  });
  assert.equal(settingsView().apiKeySource, 'none', 'default active profile must remain keyless');
  assert.equal(canRunWikiCompilerLlm(), true, 'keyed secondary builtin profile must be runnable');

  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-local-ollama',
      name: 'Local Ollama',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:14b',
      apiKey: '',
      activate: false,
    },
  });
  await updateSettings({
    wikiCompilerModel: { engine: 'builtin', profileId: 'prof-local-ollama', model: 'qwen2.5:14b' },
  });
  assert.equal(canRunWikiCompilerLlm(), true, 'local OpenAI-compatible profile must be runnable without key');

  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-remote-keyless',
      name: 'Keyless Remote',
      provider: 'openai',
      baseUrl: 'https://remote-nokey.example.com/v1',
      model: 'remote-model',
      apiKey: '',
      activate: false,
    },
    activeLlmProfileId: 'prof-secondary-keyed',
  });
  await updateSettings({
    wikiCompilerModel: { engine: 'builtin', profileId: 'prof-remote-keyless', model: 'remote-model' },
  });
  assert.equal(settingsView().apiKeySource, 'settings');
  assert.equal(canRunWikiCompilerLlm(), false, 'selected keyless remote profile must return false');

  await updateSettings({
    activeLlmProfileId: 'prof-local-ollama',
    wikiCompilerModel: null,
  });
  assert.equal(canRunWikiCompilerLlm(), true, 'default active local endpoint must return true');
});

test('P1-16: all live wiki-compiler entries and extractQaDraftFromAnswer execute via independent wikiCompilerModel when default API has no key', async () => {
  await resetIsolatedSettings('settings-p1-16-e2e');

  const seenRequests: Array<{ auth: string; model: string; sys: string }> = [];
  const srv = await startTempServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
        messages?: Array<{ role?: string; content?: string }>;
      };
      const sys = String(body.messages?.find((m) => m.role === 'system')?.content ?? '');
      seenRequests.push({
        auth: String(req.headers.authorization ?? ''),
        model: String(body.model ?? ''),
        sys,
      });

      let payload: unknown;
      if (sys.includes('答辩真题编译器')) {
        payload = {
          operations: [
            {
              draftIndex: 1,
              action: 'create',
              targetId: '',
              badge: '性能实测',
              question: '吞吐指标是多少？',
              addedVariant: '',
              lead: '国产集群实测 8800 QPS。',
              items: ['三甲医院压测验证', '零公有云依赖'],
              note: '',
            },
          ],
        };
      } else if (sys.includes('采纳了一项新口径')) {
        payload = {
          markdown: '# 核心数据与事实\n\n- **交付周期**：LLM 融合更新为 3 周交付 [来源: 新标书.md]',
        };
      } else if (sys.includes('项目整理助手')) {
        payload = {
          clusters: [
            {
              action: 'create',
              targetProjectId: '',
              projectName: '星云医疗方案',
              description: '星云系列方案集合',
              proposalKeys: ['p1', 'p2'],
              reason: 'LLM 智能归类命中',
            },
          ],
        };
      } else if (sys.includes('答辩真题提炼专家')) {
        payload = {
          badge: '性能指标',
          question: '系统吞吐能力如何？',
          lead: '国产一体机实测吞吐 8800 QPS。',
          items: ['已通过三甲压测', '支持双活容灾'],
          note: '',
        };
      } else {
        const isMeeting = String(body.messages?.find((m) => m.role === 'user')?.content ?? '').includes('并发指标');
        payload = {
          summary: isMeeting ? '会议事实 LLM 编译成功' : '白皮书 LLM 编译成功',
          factCount: 1,
          pageUpdates: [
            {
              slug: 'facts-and-metrics',
              markdown: isMeeting
                ? '# 核心数据与事实\n\n- **吞吐指标**：实测 8800 QPS [来源: 架构白皮书.md]\n- **并发指标**：会议确认支持 9200 QPS [来源: 客户会议]'
                : '# 核心数据与事实\n\n- **吞吐指标**：实测 8800 QPS [来源: 架构白皮书.md]',
            },
          ],
          conflicts: [],
        };
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(payload) } }],
        }),
      );
    });
  });

  try {
    await updateSettings({
      upsertLlmProfile: {
        id: 'prof-wiki-dedicated',
        name: 'Dedicated Wiki Compiler',
        provider: 'openai',
        baseUrl: srv.url,
        model: 'wiki-custom-model',
        apiKey: 'sk-wiki-dedicated-key',
        activate: false,
      },
      wikiCompilerModel: {
        engine: 'builtin',
        profileId: 'prof-wiki-dedicated',
        model: 'wiki-custom-model',
      },
    });
    assert.equal(settingsView().apiKeySource, 'none', 'default active API must have no key');

    const wiki = await createWiki({ name: 'P1-16 全入口验证项目' });

    const compileRes = await compileSourceIntoWiki(wiki, '架构白皮书.md', '核心实测吞吐 8800 QPS，纯私有化部署。');
    assert.equal(compileRes.summary, '白皮书 LLM 编译成功');
    assert.doesNotMatch(compileRes.summary, /未配置模型 Key/);

    const meetingRes = await commitMeetingFactsIntoWiki(wiki, '客户会议', [
      { id: 'mf-1', targetSlug: 'facts-and-metrics', title: '并发指标', content: '会议确认支持 9200 QPS' },
    ]);
    assert.deepEqual(meetingRes.appliedFactIds, ['mf-1']);
    assert.match(
      wiki.pages.find((p) => p.slug === 'facts-and-metrics')!.markdown,
      /会议确认支持 9200 QPS/,
    );

    const qaRes = await captureQaDraftsIntoWiki(wiki, [
      { question: '吞吐指标是多少？', lead: '8800 QPS', items: ['压测实证'] },
    ]);
    assert.equal(qaRes.created, 1);
    assert.equal(wiki.qaItems[0].badge, '性能实测');

    const cf: WikiConflictItem = {
      id: 'cf-p1-16',
      pageSlug: 'facts-and-metrics',
      topic: '交付周期',
      existingClaim: '6 周交付',
      existingSource: '旧稿.md',
      incomingClaim: '3 周交付',
      incomingSource: '新标书.md',
      createdAt: new Date().toISOString(),
    };
    wiki.conflicts.push(cf);
    wiki.pages.find((p) => p.slug === 'facts-and-metrics')!.markdown =
      '# 核心数据与事实\n\n- **交付周期**：6 周交付 [来源: 旧稿.md]';
    const resolved = await applyConflictResolution(wiki, 'cf-p1-16', 'adopt');
    assert.ok(resolved);
    assert.match(
      wiki.pages.find((p) => p.slug === 'facts-and-metrics')!.markdown,
      /LLM 融合更新为 3 周交付/,
    );

    const clusters = await suggestProposalClusters(
      [
        { key: 'p1', title: '医疗方案甲', sourceKind: 'studio', slideCount: 10 },
        { key: 'p2', title: '影像汇报乙', sourceKind: 'studio', slideCount: 12 },
      ],
      [],
    );
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].reason, 'LLM 智能归类命中');

    const msg: WikiChatMessage = {
      id: 'msg-a1',
      role: 'assistant',
      text: '系统在国产一体机上实测吞吐 8800 QPS，并通过三甲压测与双活容灾验收。',
      createdAt: new Date().toISOString(),
    };
    const extracted = await extractQaDraftFromAnswer(wiki, msg, '系统吞吐能力如何？');
    assert.equal(extracted.draft.badge, '性能指标');
    assert.equal(extracted.draft.lead, '国产一体机实测吞吐 8800 QPS。');

    assert.equal(seenRequests.length, 6);
    for (const reqInfo of seenRequests) {
      assert.equal(reqInfo.auth, 'Bearer sk-wiki-dedicated-key');
      assert.equal(reqInfo.model, 'wiki-custom-model');
    }
  } finally {
    await srv.close();
  }
});

test('P1-16: CLI wikiCompilerModel executes compileSourceIntoWiki and extractQaDraftFromAnswer without default API key', async () => {
  await resetIsolatedSettings('settings-p1-16-cli');

  const mockBin = await writeNodeCliMock(
    path.join(tmpRoot, 'mock-agy-compiler.mjs'),
    `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (!args.includes('--json-schema') || !args.includes('--disable-slash-commands') || args.includes('acp')) {
  process.stderr.write('expected headless stream-json args without acp, got: ' + args.join(' '));
  process.exit(2);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.event === 'user') {
    const promptText = String(msg.message?.content ?? '');
    const json = promptText.includes('答辩真题提炼专家')
      ? { badge: 'CLI提炼', question: 'CLI 是否生效？', lead: 'CLI 通道正常提炼真题。', items: ['无默认 API Key 亦可运行'], note: '' }
      : {
          summary: 'CLI 引擎编译成功',
          factCount: 1,
          pageUpdates: [{ slug: 'facts-and-metrics', markdown: '# 核心数据与事实\\n\\n- CLI 编译事实 [来源: cli-doc.md]' }],
          conflicts: [],
        };
    send({ event: 'result', status: 'SUCCESS', structured_output: json });
  }
});
`,
  );

  const prevAgyBin = process.env.AGY_BIN;
  process.env.AGY_BIN = mockBin;
  try {
    await updateSettings({ wikiCompilerModel: { engine: 'antigravity-cli', model: 'gemini-2.5-pro' } });
    assert.equal(settingsView().apiKeySource, 'none');

    const wiki = await createWiki({ name: 'CLI 编译项目' });
    const compileRes = await compileSourceIntoWiki(wiki, 'cli-doc.md', 'CLI 编译验证正文内容');
    assert.equal(compileRes.summary, 'CLI 引擎编译成功');

    const extracted = await extractQaDraftFromAnswer(
      wiki,
      { id: 'm1', role: 'assistant', text: 'CLI 通道可正常运行。', createdAt: new Date().toISOString() },
      'CLI 是否生效？',
    );
    assert.equal(extracted.draft.badge, 'CLI提炼');
  } finally {
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
  }
});

test('P2-19: dangling profileId in resolveWikiModelRuntime and runWikiCompilerJson falls back to active provider default model', async () => {
  await resetIsolatedSettings('settings-p2-19');

  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-gemini-active',
      name: 'Active Gemini',
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      apiKey: 'AIza-test-gemini-key',
      activate: true,
    },
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-deepseek-temp',
      name: 'DeepSeek',
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      thinkingEffort: 'high',
      apiKey: 'sk-deepseek-temp',
      activate: false,
    },
  });
  await updateSettings({ deleteLlmProfileId: 'prof-deepseek-temp' });

  const runtime = resolveWikiModelRuntime({
    engine: 'builtin',
    profileId: 'prof-deepseek-temp',
    model: 'deepseek-chat',
    thinkingEffort: 'high',
  });
  assert.equal(runtime.engine, 'builtin');
  assert.equal(runtime.provider, 'gemini');
  assert.equal(runtime.model, 'gemini-2.5-pro', 'must not leak deleted profile model deepseek-chat to Gemini');
  assert.equal(runtime.modelLabel, 'gemini-2.5-pro');
  assert.equal(runtime.hasExplicitProfile, false);
  assert.equal(runtime.thinkingEffort, '');

  const explicitOverride = resolveWikiModelRuntime({
    engine: 'builtin',
    model: 'gemini-2.5-flash',
    thinkingEffort: 'medium',
  });
  assert.equal(explicitOverride.engine, 'builtin');
  assert.equal(explicitOverride.model, 'gemini-2.5-flash');
  assert.equal(explicitOverride.thinkingEffort, 'medium');

  let capturedModel = '';
  let capturedEffort: string | undefined;
  const res = await runWikiCompilerJson<{ ok: boolean }>(
    'sys',
    [{ text: 'doc' }],
    { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    undefined,
    {
      selection: {
        engine: 'builtin',
        profileId: 'prof-deepseek-temp',
        model: 'deepseek-chat',
        thinkingEffort: 'high',
      },
      generateGeminiJsonFn: (async (
        model: string,
        _sys: string,
        _parts: unknown,
        _schema: unknown,
        opts?: { thinkingEffort?: string },
      ) => {
        capturedModel = model;
        capturedEffort = opts?.thinkingEffort;
        return { ok: true };
      }) as never,
      generateOpenAiJsonFn: (async () => {
        throw new Error('must not route to OpenAI when active fallback provider is Gemini');
      }) as never,
    },
  );
  assert.equal(res.ok, true);
  assert.equal(capturedModel, 'gemini-2.5-pro');
  assert.equal(capturedEffort, undefined);
});

test('P1-15, P2-4 & P2-5: shrinkage guard protects wiki pages, saves bounded .history snapshots, uses Map-Reduce on 30k docs, deletes raw files, and aborts on shutdown', async () => {
  await resetIsolatedSettings('settings-p1-15');
  const svc = new WikiService();
  const created = await svc.create({ name: '编译器与服务保护测试' });
  const richContent = [
    '# 核心数据与事实',
    '',
    '- 私有化集群吞吐量达到 480 req/s，P99 延迟低于 180ms [来源: 压测报告A.pdf]',
    '- 三甲医院已落地 14 家，覆盖影像、病理、质控三大科室，全年无 P0 故障 [来源: 客户案例B.docx]',
    '- 通过等保三级与密评认证，支持全链路国密 SM4 存储加密与双活容灾 [来源: 合规白皮书C.pdf]',
  ].join('\n');
  await svc.updatePage(created.id, 'facts-and-metrics', richContent);
  const wiki = (await loadWiki(created.id))!;

  await assert.rejects(
    () =>
      compileSourceIntoWiki(wiki, '短补充.md', '新增一条补充说明', async () => ({
        summary: '覆盖测试',
        factCount: 1,
        pageUpdates: [
          {
            slug: 'facts-and-metrics',
            markdown: '# 核心数据与事实\n- 只剩一行 [来源: 压测报告A.pdf]',
          },
        ],
      }) as never),
    /疑似误删已有内容/,
  );
  assert.equal(wiki.pages.find((p) => p.slug === 'facts-and-metrics')?.markdown, richContent);

  const missingCitationMd = [
    '# 核心数据与事实',
    '',
    '- 私有化集群吞吐量达到 480 req/s，P99 延迟低于 180ms [来源: 压测报告A.pdf]',
    '- 三甲医院已落地 14 家，覆盖影像、病理、质控三大科室，全年无 P0 故障 [来源: 客户案例B.docx]',
    '- 新增一段很长的补充内容用来凑字数确保总长度超过原来的百分之八十但是把第三份来源删掉了 [来源: 新资料D.pdf]',
  ].join('\n');
  await assert.rejects(
    () =>
      compileSourceIntoWiki(wiki, '新资料D.pdf', '补充内容', async () => ({
        summary: '丢来源测试',
        factCount: 1,
        pageUpdates: [{ slug: 'facts-and-metrics', markdown: missingCitationMd }],
      }) as never),
    /遗漏了页面.*已有来源标注/,
  );
  assert.equal(wiki.pages.find((p) => p.slug === 'facts-and-metrics')?.markdown, richContent);

  let runningMd = richContent;
  for (let i = 1; i <= 17; i++) {
    const nextMd = `${runningMd}\n- 增量事实 #${i} [来源: 增量${i}.md]`;
    const body = i === 1 ? '长资料内容。'.repeat(5000) : `增量资料 ${i}`;
    const res = await compileSourceIntoWiki(wiki, `增量${i}.md`, body, async () => ({
      summary: `增量 ${i}`,
      factCount: 1,
      pageUpdates: [{ slug: 'facts-and-metrics', markdown: nextMd }],
    }) as never);
    if (i === 1) {
      assert.equal(res.truncated, undefined, '30k doc compiles via Map-Reduce without head+tail truncation');
      assert.ok((res.mapChunks ?? 0) >= 2, '30k doc triggers multi-chunk Map-Reduce');
    }
    runningMd = nextMd;
  }
  const historyDir = path.join(wikiDir(created.id), 'pages', '.history');
  const snaps = (await readdir(historyDir)).filter((f) => f.startsWith('facts-and-metrics-'));
  assert.equal(snaps.length, 15, 'pages/.history/ retains at most 15 snapshots per slug');

  const svc2 = new WikiService(async () => ({ summary: 'ingest ok', factCount: 1, pageUpdates: [] }) as never);
  await svc2.init();
  const opened = await svc2.openWiki(created.id);
  assert.ok(opened);
  const afterNote = await svc2.ingestNote(created.id, '测试待删除笔记', '这是一条用来验证删除落盘文件的笔记');
  assert.ok(afterNote);
  const noteSrc = afterNote.rawSources[0];
  assert.ok(noteSrc);
  const absRawPath = path.join(wikiDir(created.id), noteSrc.relPath);
  assert.equal(existsSync(absRawPath), true);
  await svc2.deleteRawSource(created.id, noteSrc.id);
  assert.equal(existsSync(absRawPath), false, 'deleteRawSource removes physical raw file on disk');

  const edited = await svc2.updatePage(created.id, 'product-and-tech', '# 产品架构\n\n最新手工修改的架构说明。');
  assert.ok(edited);
  assert.ok(edited.pages.find((p) => p.slug === 'product-and-tech')?.markdown.includes('最新手工修改'));
  await svc2.newChatSession(created.id, '第二个会话');
  const active = svc2.state().activeWiki;
  assert.ok(active?.pages.find((p) => p.slug === 'product-and-tech')?.markdown.includes('最新手工修改'));
  assert.equal(active?.chatSessions?.some((s) => s.title === '第二个会话'), true);

  let observedAbort = false;
  const svc3 = new WikiService(
    (_sys, _parts, _schema, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener(
          'abort',
          () => {
            observedAbort = true;
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          },
          { once: true },
        );
      }),
  );
  const pendingNote = svc3.ingestNote(created.id, '关机中断测试', '等待关机信号').catch((e: unknown) => e);
  await new Promise((r) => setTimeout(r, 20));
  await svc3.shutdown();
  await pendingNote;
  assert.equal(observedAbort, true, 'WikiService.shutdown() aborts active compile tasks');
});

test('P1-18: extractSourceCitations splits multi-source labels & strips quotes; compileSourceIntoWiki checks before soft limit', async () => {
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
    '# 立场与底线红线\n\n- 私有化部署数据不出院，支持信创环境适配与国产化数据库部署 [来源: 架构白皮书.pdf]\n- 商务报价严守底线不可松口，标准交付周期四周 [来源: 商务红线.docx]\n';

  const longFiller = '详细立场与合规条款补充说明，确保方案交付与客户验收口径完全对齐。'.repeat(170);
  assert.ok(longFiller.length > 4500);
  const llmLongStanceOk: WikiLlmCaller = async () =>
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
    }) as never;

  const okRes = await compileSourceIntoWiki(wiki, '新增资料.pdf', '补充合规要求', llmLongStanceOk);
  assert.deepEqual(okRes.updatedSlugs, ['stance-and-redlines']);
  assert.equal(okRes.stanceOverLimit, true);
  assert.ok((okRes.warnings?.length ?? 0) > 0, 'should emit non-destructive soft warning over 4500 chars');
  const updatedStance = wiki.pages.find((p) => p.slug === 'stance-and-redlines')!.markdown;
  assert.ok(updatedStance.length > 4500, 'stance-and-redlines must never be silently truncated');
  assert.ok(updatedStance.includes('原有要求汇总'), 'tail redlines must remain intact');

  const factsPage = wiki.pages.find((p) => p.slug === 'facts-and-metrics')!;
  factsPage.markdown =
    '# 核心数据与事实\n\n- 客户日均 CT 阅片量 1200 例，覆盖三甲医院 28 家核心科室与放射科工作站 [来源: 调研报告.pdf]\n- 系统平均响应延迟低于 200ms，稳定性达到 99.95% 可用性 [来源: 压测记录.md]\n';
  const llmMissingCitation: WikiLlmCaller = async () =>
    ({
      summary: '改写',
      factCount: 1,
      pageUpdates: [
        {
          slug: 'facts-and-metrics',
          markdown:
            '# 核心数据与事实\n\n- 客户日均 CT 阅片量 1200 例，覆盖三甲医院 28 家核心科室与放射科工作站 [来源: 调研报告.pdf]\n- 系统平均响应延迟低于 200ms，稳定性达到 99.95% 可用性，新增一条补充事实 [来源: 新文件.md]\n',
        },
      ],
      conflicts: [],
    }) as never;

  await assert.rejects(
    () => compileSourceIntoWiki(wiki, '新文件.md', '新内容', llmMissingCitation),
    /遗漏了页面.*压测记录\.md/,
  );
});

test('P2-3: captureQaDraftsIntoWiki maps by explicit draftIndex and normalized question without blind fallback on partial batch', async () => {
  const wiki = await createWiki({ name: 'QA 精准归档测试库' });
  let seenPrompt = '';
  const seenSchemas: Array<{ properties?: { operations?: { items?: { required?: string[] } } } }> = [];

  const partialExplicitLlm: WikiLlmCaller = async <T>(_sys: string, parts: Part[], schema: object) => {
    seenPrompt = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    seenSchemas.push(schema as (typeof seenSchemas)[number]);
    return {
      operations: [
        {
          draftIndex: 2,
          action: 'create',
          targetId: '',
          badge: '交付周期',
          question: '私有化上线周期需要几周？',
          addedVariant: '',
          lead: '标准单院私有化 3 周完成上线。',
          items: ['第 1 周环境部署', '第 2-3 周接口联调'],
          note: '',
        },
      ],
    } as T;
  };

  const res1 = await captureQaDraftsIntoWiki(
    wiki,
    [
      {
        sourceId: 'cand_q1',
        question: '你们的医保飞检准确率能达到多少？',
        lead: '核心规则准确率 96.4%。',
        items: ['三甲临床验证'],
      },
      {
        sourceId: 'cand_q2',
        question: '私有化上线周期需要几周？',
        lead: '3 周上线。',
        items: ['标准容器镜像'],
      },
    ],
    partialExplicitLlm,
  );

  assert.match(seenPrompt, /\[draftIndex=1\]/);
  assert.match(seenPrompt, /\[draftIndex=2\]/);
  assert.ok(seenSchemas[0]?.properties?.operations?.items?.required?.includes('draftIndex'));
  assert.equal(res1.created, 1);
  assert.equal(res1.merged, 0);
  assert.deepEqual(res1.appliedDraftIds, ['cand_q2']);
  assert.deepEqual(res1.appliedDraftIndices, [2]);
  assert.equal(res1.skippedCount, 1);

  const partialNormalizedLlm: WikiLlmCaller = async <T>() =>
    ({
      operations: [
        {
          action: 'create',
          targetId: '',
          badge: '合规',
          question: '是否支持国产化信创适配?',
          addedVariant: '',
          lead: '全面兼容麒麟与鲲鹏环境。',
          items: ['已获互认证书'],
          note: '',
        },
      ],
    }) as T;

  const res2 = await captureQaDraftsIntoWiki(
    wiki,
    [
      {
        sourceId: 'cand_a',
        question: '收费模式是按并发还是按院区？',
        lead: '按院区授权。',
        items: ['标准年费'],
      },
      {
        sourceId: 'cand_b',
        question: '是否支持国产化信创适配？',
        lead: '支持信创。',
        items: ['麒麟与鲲鹏'],
      },
    ],
    partialNormalizedLlm,
  );

  assert.deepEqual(res2.appliedDraftIds, ['cand_b'], 'must match draft #2 by normalized question, NOT validDrafts[0]');
  assert.deepEqual(res2.appliedDraftIndices, [2]);
  assert.equal(res2.skippedCount, 1);

  const partialUnrecognizedLlm: WikiLlmCaller = async <T>() =>
    ({
      operations: [
        {
          action: 'create',
          targetId: '',
          badge: '其他',
          question: '完全不相关的改写问题',
          addedVariant: '',
          lead: '示例回应',
          items: ['要点一'],
          note: '',
        },
      ],
    }) as T;

  const res3 = await captureQaDraftsIntoWiki(
    wiki,
    [
      { sourceId: 'cand_x', question: 'SLA 可用性保障是多少？', lead: '99.9%', items: ['双活'] },
      { sourceId: 'cand_y', question: '是否支持多院区统一管控？', lead: '支持集团版', items: ['分级权限'] },
    ],
    partialUnrecognizedLlm,
  );

  assert.deepEqual(res3.appliedDraftIds, []);
  assert.deepEqual(res3.appliedDraftIndices, []);
  assert.equal(res3.skippedCount, 2);
});

test('wiki-compiler: captureQaDraftsIntoWiki clones qaItems before LLM apply so fallback never double-counts', async () => {
  const wiki: WikiDetail = await createWiki({ name: 'QA Clone Test' });
  wiki.qaItems.push({
    id: 'qa-existing',
    badge: '安全',
    question: '数据是否支持私有化部署？',
    variants: [],
    lead: '完全支持院内私有化。',
    items: ['数据不出院'],
    hits: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const explodingOp = {
    get action() {
      throw new Error('mid-loop failure');
    },
  };
  const res = await captureQaDraftsIntoWiki(
    wiki,
    [
      {
        question: '数据是否支持私有化部署？',
        lead: '支持完全本地化私有部署。',
        items: ['符合等保三级'],
      },
      {
        question: '交付周期需要多久？',
        lead: '标准交付两周上线。',
        items: ['含接口联调'],
      },
    ],
    (async () => ({
      operations: [
        {
          action: 'merge',
          targetId: 'qa-existing',
          badge: '安全',
          question: '数据是否支持私有化部署？',
          addedVariant: '能不能私有化？',
          lead: 'LLM merged lead',
          items: ['LLM bullet'],
          note: '',
        },
        explodingOp,
      ],
    })) as never,
  );

  assert.equal(res.merged, 1);
  assert.equal(res.created, 1);
  const existing = wiki.qaItems.find((q) => q.id === 'qa-existing')!;
  assert.equal(existing.hits, 2, 'hits must increment exactly once in fallback, not twice');
  assert.equal(existing.variants.includes('能不能私有化？'), false, 'partial LLM mutation must not leak');
  assert.equal(wiki.qaItems.length, 2);
});

test('wiki-service: ingestFiles isolates failed file, leaves no orphan raw file/false log, and clears busy', async () => {
  await withTempDir('auro-wiki-ingest-', async (dir) => {
    const fileA = path.join(dir, 'fail.txt');
    const fileB = path.join(dir, 'ok.txt');
    await writeFile(fileA, '这是会编译失败的文档A', 'utf8');
    await writeFile(fileB, '这是会编译成功的文档B', 'utf8');

    let call = 0;
    const svc = new WikiService(async () => {
      call += 1;
      if (call === 1) throw new Error('LLM 503 overloaded');
      return {
        summary: '提炼文档B',
        factCount: 1,
        pageUpdates: [{ slug: 'facts-and-metrics', markdown: '# 核心数据与事实\n\n- 文档B指标 99% [来源: ok.txt]' }],
        conflicts: [],
      } as never;
    });
    await svc.init();
    const created = await svc.create({ name: 'Ingest Isolation' });
    const after = await svc.ingestFiles(created.id, [fileA, fileB]);
    assert.ok(after);
    assert.equal(svc.state().busy, null);

    const reloaded = await loadWiki(created.id);
    assert.ok(reloaded);
    assert.equal(reloaded.rawSources.length, 1);
    assert.equal(reloaded.rawSources[0].name, 'ok.txt');

    const rawDocsDir = path.join(wikiDir(created.id), 'raw', 'docs');
    const rawFiles = await readdir(rawDocsDir);
    assert.equal(rawFiles.length, 1, 'failed ingest must not leave orphaned raw file on disk');
    assert.match(rawFiles[0], /ok\.txt\.md$/);

    const logContent = await readFile(wikiLogPath(created.id), 'utf8');
    assert.doesNotMatch(logContent, /fail\.txt/, 'log.md must not contain failed file');
    assert.match(logContent, /ok\.txt/);
  });
});

test('wiki-store & wiki-service: slug validation, openWiki ordering, delete vs ensureBundle, serialized saves', async () => {
  const w1 = await createWiki({ name: 'Alpha' });
  const w2 = await createWiki({ name: 'Beta' });

  assert.throws(() => wikiPagePath(w1.id, '../../escape' as never), /Invalid wiki page slug/);

  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      saveWikiDetail({
        ...w1,
        description: `desc-${i}`,
      }),
    ),
  );
  const loadedW1 = await loadWiki(w1.id);
  assert.ok(loadedW1 && /^desc-\d$/.test(loadedW1.description));

  const svc = new WikiService();
  await svc.init();
  await Promise.all([svc.openWiki(w1.id), svc.openWiki(w2.id)]);
  assert.equal(svc.state().activeWiki?.id, w2.id);

  await svc.delete(w1.id);
  const bundle = await svc.ensureBundle(w1.id);
  assert.equal(bundle, null);
});

test('P2-18: readWikiRawFile & resolveWikiRawFilePath enforce realpath(raw/) containment and appendWikiLog serializes with removeWiki', async () => {
  const wiki = await createWiki({ name: '路径安全与日志串行测试' });
  const legitRel = await writeWikiRawFile(wiki.id, 'docs', 'legit.md', 'legit-content');
  assert.equal(await readWikiRawFile(wiki.id, legitRel), 'legit-content');
  assert.ok(resolveWikiRawFilePath(wiki.id, legitRel));

  await assert.rejects(() => readWikiRawFile(wiki.id, 'wiki.json'), /Invalid raw file path/);
  await assert.rejects(() => readWikiRawFile(wiki.id, 'pages/facts-and-metrics.md'), /Invalid raw file path/);

  const symlinkPath = path.join(wikiDir(wiki.id), 'raw', 'docs', 'escape-link.md');
  await symlink(path.join(wikiDir(wiki.id), 'wiki.json'), symlinkPath);
  await assert.rejects(() => readWikiRawFile(wiki.id, 'raw/docs/escape-link.md'), /Invalid raw file path/);
  assert.equal(resolveWikiRawFilePath(wiki.id, 'raw/docs/escape-link.md'), null);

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

  const detailAfterPageEdit: WikiDetail = { ...wiki, updatedAt: '2026-12-02T00:00:00.000Z' };
  await hydrateWikiRecallRawIndex(bundle, detailAfterPageEdit);
  assert.equal(bundle.rawIndex, firstIndex, 'rawIndex must be reused when only updatedAt changes');

  const detailAfterRawChange: WikiDetail = {
    ...detailAfterPageEdit,
    rawSources: [{ ...rawEntry, compiledAt: '2026-12-02T01:00:00.000Z' }],
  };
  await hydrateWikiRecallRawIndex(bundle, detailAfterRawChange);
  assert.notEqual(bundle.rawIndex, firstIndex, 'rawIndex must rebuild when rawSources fingerprint changes');
});

test('P1 #4: commitMeetingMemories aborts cleanly without overwriting or deleting history when existing archive is unreadable', async () => {
  const wikiService = new WikiService();
  const wiki = await wikiService.create({ name: '归档保护专项' });

  const firstRes = await wikiService.commitMeetingMemories(wiki.id, {
    meetingId: 'mtg_hist_001',
    meetingTitle: '核心方案评审',
    meetingDate: '2026-12-22',
    facts: [
      {
        id: 'fact_hist_1',
        targetSlug: 'facts-and-metrics',
        title: '一期验收节点',
        content: '第一批确认记忆：一期验收节点为 Q2 末',
      },
    ],
    questions: [],
  });
  assert.equal(firstRes.factCount, 1);

  const afterFirst = await loadWiki(wiki.id);
  assert.ok(afterFirst);
  const entry = afterFirst.rawSources.find((r) => r.id === 'mtg-mtg_hist_001');
  assert.ok(entry?.relPath);
  const fullArchivePath = resolveWikiRawFilePath(wiki.id, entry.relPath);
  assert.ok(fullArchivePath && existsSync(fullArchivePath));
  const originalContent = await readWikiRawFile(wiki.id, entry.relPath);
  assert.match(originalContent, /第一批确认记忆/);

  if (process.platform !== 'win32') {
    await chmod(fullArchivePath, 0o000);
    try {
      await assert.rejects(
        () =>
          wikiService.commitMeetingMemories(wiki.id, {
            meetingId: 'mtg_hist_001',
            meetingTitle: '核心方案评审',
            meetingDate: '2026-12-22',
            facts: [
              {
                id: 'fact_hist_2',
                targetSlug: 'facts-and-metrics',
                title: '二期预算',
                content: '第二批确认记忆：二期预算 80 万',
              },
            ],
            questions: [],
          }),
        /读取已有会议归档文件失败/,
      );
    } finally {
      await chmod(fullArchivePath, 0o600);
    }
  }

  assert.ok(existsSync(fullArchivePath), 'original archive file must not be deleted');
  const intactContent = await readWikiRawFile(wiki.id, entry.relPath);
  assert.equal(intactContent, originalContent, 'original archive history must remain 100% untouched');
  const reloadedWiki = await loadWiki(wiki.id);
  assert.equal(reloadedWiki?.rawSources.filter((r) => r.id === 'mtg-mtg_hist_001').length, 1);
});

test('P2 #7: commitMeetingFactsIntoWiki verifies each same-slug fact individually so omitted facts stay pending', async () => {
  const makeWiki = (): WikiDetail => ({
    id: 'wiki_p2_7',
    name: '同页多事实校验',
    description: '',
    accentColor: '#1a56c2',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    pages: [
      { slug: 'stance-and-redlines', title: '立场与底线红线', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
      { slug: 'facts-and-metrics', title: '核心数据与事实', summary: '', updatedAt: new Date().toISOString(), markdown: '# 核心数据与事实\n' },
      { slug: 'product-and-tech', title: '产品与技术架构', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
      { slug: 'objections-and-comp', title: '竞品与异议拆解', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
    ],
    rawSources: [],
    qaItems: [],
    conflicts: [],
    chatMessages: [],
    chatSessions: [],
    activeChatSessionId: '',
    logTail: '',
  });

  const partialLlm: WikiLlmCaller = async () =>
    ({
      summary: '仅写入一条并发指标',
      factCount: 1,
      pageUpdates: [
        {
          slug: 'facts-and-metrics',
          markdown: '# 核心数据与事实\n\n- 系统峰值处理能力达 5000 QPS [来源: 会议记录 2026-12-22 架构会]\n',
        },
      ],
      conflicts: [],
    }) as never;

  const wiki = makeWiki();
  const res = await commitMeetingFactsIntoWiki(
    wiki,
    '会议记录 2026-12-22 架构会',
    [
      {
        id: 'f_written',
        targetSlug: 'facts-and-metrics',
        title: '并发峰值',
        content: '系统支持高并发峰值达到 5000 QPS',
      },
      {
        id: 'f_omitted',
        targetSlug: 'facts-and-metrics',
        title: '私有化报价',
        content: '单院私有化标准报价为 120 万元',
      },
    ],
    partialLlm,
  );

  assert.deepEqual(res.appliedFactIds, ['f_written'], 'only the fact actually written into the page may be marked applied');
  assert.equal(res.factCount, 1);
  assert.equal(res.skippedCount, 1);

  const bothParaphrasedLlm: WikiLlmCaller = async () =>
    ({
      summary: '写入两条事实',
      factCount: 2,
      pageUpdates: [
        {
          slug: 'facts-and-metrics',
          markdown: [
            '# 核心数据与事实',
            '',
            '- 系统峰值处理能力达 5000 QPS [来源: 会议记录 2026-12-22 架构会]',
            '- 单院私有化部署定价 120 万元 [来源: 会议记录 2026-12-22 架构会]',
          ].join('\n'),
        },
      ],
      conflicts: [],
    }) as never;

  const wiki2 = makeWiki();
  const resBoth = await commitMeetingFactsIntoWiki(
    wiki2,
    '会议记录 2026-12-22 架构会',
    [
      {
        id: 'f_written',
        targetSlug: 'facts-and-metrics',
        title: '并发峰值',
        content: '系统支持高并发峰值达到 5000 QPS',
      },
      {
        id: 'f_second',
        targetSlug: 'facts-and-metrics',
        title: '私有化报价',
        content: '单院私有化标准报价为 120 万元',
      },
    ],
    bothParaphrasedLlm,
  );
  assert.deepEqual(resBoth.appliedFactIds, ['f_written', 'f_second']);
  assert.equal(resBoth.skippedCount, 0);
});

// ── Malformed LLM JSON, Brief Reader Security & Project Proposal Merging ─────

test('card-generator, wiki-compiler & meeting-processor handle malformed LLM JSON gracefully', async () => {
  assert.throws(() => normalizeSlideCardsResponse(null), /提词卡/);
  assert.throws(() => normalizeSlideCardsResponse({ guidance: { headline: 'ok' } }), /缺少必要字段/);
  const okCard = normalizeSlideCardsResponse({
    guidance: { headline: '核心结论', flow: ['点1', 123], keyFacts: 'not-an-array', transition: '下一页' },
    verbatim: { script: '大家好，这页讲重点。' },
  });
  assert.deepEqual(okCard.guidance.flow, ['点1']);
  assert.deepEqual(okCard.guidance.keyFacts, []);

  assert.equal(normalizeScriptResponse({ verbatim: { script: '嵌套稿件' } }), '嵌套稿件');
  assert.throws(() => normalizeScriptResponse({ script: '   ' }), /为空/);

  const proc = normalizeProcessorOutput(
    {
      summary: {
        headline: 42 as unknown as string,
        keyPoints: 'not-array' as unknown as string[],
        decisions: null as unknown as string[],
        actionItems: 'bad' as unknown as Array<{ text?: string; owner?: string }>,
      },
      facts: 'bad' as unknown as Array<Record<string, unknown>>,
      questions: [{ question: '问题1', items: 'not-array' as unknown as string[] }],
    },
    60_000,
  );
  assert.equal(proc.summary.headline, '42');
  assert.deepEqual(proc.summary.keyPoints, []);
  assert.equal(proc.candidates.length, 1);
  assert.deepEqual(proc.candidates[0].items, []);

  const wiki = await createWiki({ name: 'Malformed LLM' });
  const compileRes = await compileSourceIntoWiki(
    wiki,
    'doc.txt',
    '原始内容',
    (async () => ({
      summary: 123,
      factCount: 'NaN',
      pageUpdates: { bad: true },
      conflicts: [{ pageSlug: 'facts-and-metrics', topic: 99, existingClaim: 10, incomingClaim: 20 }],
    })) as never,
  );
  assert.equal(compileRes.summary, '123');
  assert.equal(compileRes.newConflicts.length, 1);
  assert.equal(compileRes.newConflicts[0].incomingClaim, '20');

  const clusters = await suggestProposalClusters(
    [
      { key: 'deck:1', title: '智慧医院一期方案', sourceKind: 'ppt', slideCount: 10 },
      { key: 'deck:2', title: '智慧医院二期方案', sourceKind: 'ppt', slideCount: 12 },
    ],
    [],
    (async () => ({ clusters: 'not-array' })) as never,
  );
  assert.ok(clusters.length >= 1, 'must fall back to heuristic clusters cleanly');
});

test('brief-reader: decodeXml bounds-checks code points and readBriefFile enforces size limit for non-plain formats', async () => {
  assert.equal(decodeXml('A&#65;&#x4e2d;&amp;&lt;&gt;'), 'AA中&<>');
  assert.equal(decodeXml('bad:&#x110000;and&#99999999;ok&#x31;'), 'bad:&#x110000;and&#99999999;ok1');

  await withTempDir('auro-brief-size-', async (dir) => {
    const bigPdf = path.join(dir, 'huge.pdf');
    await createSparseFile(bigPdf, MAX_PLAIN_BRIEF_BYTES + 1024);
    await assert.rejects(() => readBriefFile(bigPdf), /文件过大/);

    const bigHtml = path.join(dir, 'huge.html');
    await createSparseFile(bigHtml, MAX_PLAIN_BRIEF_BYTES + 1024);
    await assert.rejects(() => readBriefFile(bigHtml), /文件过大/);
  });
});

test('brief-reader: osascript uses -- separator and resolved path; textutil receives resolved path', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS osascript/textutil brief-reader test');
    return;
  }
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const briefPath = require.resolve('./brief-reader');
  const prevBrief = require.cache[briefPath];
  delete require.cache[briefPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'child_process') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('child_process');
      return {
        ...actual,
        execFile: (
          cmd: string,
          args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          calls.push({ cmd, args: [...args] });
          cb(null, 'extracted brief content', '');
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    await withTempDir('auro-brief-exec-', async (dir) => {
      const pdfFile = path.join(dir, '-leading.pdf');
      const htmlFile = path.join(dir, '-leading.html');
      await writeFile(pdfFile, '%PDF-1.4\n', 'utf8');
      await writeFile(htmlFile, '<p>hello</p>', 'utf8');

      const { readBriefFile: mockedRead } = require('./brief-reader') as typeof import('./brief-reader');
      const relPdf = path.relative(process.cwd(), pdfFile);
      const relHtml = path.relative(process.cwd(), htmlFile);

      const pdfOut = await mockedRead(relPdf);
      assert.equal(pdfOut.text, 'extracted brief content');
      assert.equal(calls[0].cmd, 'osascript');
      const dashDashIdx = calls[0].args.indexOf('--');
      assert.ok(dashDashIdx > 0, 'osascript must include -- separator');
      assert.equal(calls[0].args[dashDashIdx + 1], path.resolve(pdfFile));

      const htmlOut = await mockedRead(relHtml);
      assert.equal(htmlOut.text, 'extracted brief content');
      assert.equal(calls[1].cmd, '/usr/bin/textutil');
      assert.equal(calls[1].args.at(-1), path.resolve(htmlFile));
    });
  } finally {
    modAny._load = origLoad;
    if (prevBrief) require.cache[briefPath] = prevBrief;
    else delete require.cache[briefPath];
  }
});

test('P2-10 & P2-17: mergeProjectProposals falls back to linked.wikiId, excludes already-consumed decks, and unifies readyCount', () => {
  const studioProjects1: StudioProjectSummary[] = [
    {
      id: 'st-1',
      title: '智慧医疗汇报',
      phase: 'ready',
      slideCount: 10,
      updatedAt: '2026-01-02T00:00:00.000Z',
      linkedDeckId: 'dk-1',
      wikiId: 'wiki-deleted-old',
    },
  ];
  const decks1: DeckSummary[] = [
    {
      id: 'dk-1',
      name: '智慧医疗汇报.pptx',
      sourcePath: '/tmp/a.pptx',
      slideCount: 10,
      readyCount: 10,
      failedCount: 0,
      updatedAt: '2026-01-03T00:00:00.000Z',
      studioId: 'st-1',
      wikiId: 'wiki-live-current',
    },
  ];
  const merged1 = mergeProjectProposals(studioProjects1, decks1, [{ id: 'wiki-live-current' }]);
  assert.equal(merged1.length, 1);
  assert.equal(merged1[0].projectId, 'wiki-live-current');

  const studios2: StudioProjectSummary[] = [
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
  const decks2: DeckSummary[] = [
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
  const merged2 = mergeProjectProposals(studios2, decks2);
  const propA = merged2.find((p) => p.key === 'studio:st-a')!;
  const propB = merged2.find((p) => p.key === 'studio:st-b')!;
  assert.equal(propA.deck?.id, 'dk-shared');
  assert.equal(propA.readyCount, 6);
  assert.equal(propB.deck, undefined);
  assert.equal(propB.readyCount, 0);
});

test('P0-5: Map-Reduce wiki compilation on antigravity-cli reuses ONE withAgyJsonSession across all map chunks', async () => {
  const wiki = await createWiki({ name: 'Agy MapReduce 复用项目' });
  const longDoc = [
    '[P1]\n' + '临床专病建设背景说明与院内信息科协同目标。'.repeat(900),
    '[P12]\n专病质控准确率实测 96.8%，平均延迟 140ms。' + '详细实验对照记录与数据核对说明。'.repeat(900),
    '[P24]\n交付周期 4 周，维保三年。' + '商务交付标准描述与售后保障条款。'.repeat(900),
  ].join('\n\n');
  assert.ok(longDoc.length > 35_000);

  let sessionOpenCount = 0;
  const sessionPrompts: string[] = [];
  let reduceCalls = 0;

  const res = await compileSourceIntoWiki(wiki, '长白皮书.pdf', longDoc, undefined, {
    executorDeps: {
      selection: { engine: 'antigravity-cli', model: 'gemini-4-neon', thinkingEffort: 'high' },
      withAgyJsonSessionFn: async <T>(
        _schema: Record<string, unknown>,
        opts: AgyJsonSessionOptions | undefined,
        run: (session: AgyJsonSession) => Promise<T>,
      ): Promise<T> => {
        sessionOpenCount += 1;
        assert.equal(opts?.model, 'gemini-4-neon');
        assert.equal(opts?.effort, 'high');
        let alive = true;
        return run({
          conversationId: 'conv-map-1',
          get alive() {
            return alive;
          },
          sendTurn: async <R>(prompt: string): Promise<R> => {
            sessionPrompts.push(prompt);
            return {
              chunkSummary: `分段 ${sessionPrompts.length} 摘要`,
              items: [
                {
                  targetSlug: 'facts-and-metrics',
                  locator: `P${sessionPrompts.length * 10}`,
                  claim: `分段 ${sessionPrompts.length} 核心实测数据`,
                  quote: '原文实测依据',
                },
              ],
            } as R;
          },
          close: async () => {
            alive = false;
          },
        });
      },
      generateAgyJsonFn: (async () => {
        reduceCalls += 1;
        return {
          summary: 'Agy MapReduce 持久化编译完成',
          factCount: 3,
          pageUpdates: [
            {
              slug: 'facts-and-metrics',
              markdown: '# 核心数据与事实\n\n- 专病质控准确率 96.8% [来源: 长白皮书.pdf P12]',
            },
          ],
          conflicts: [],
        };
      }) as never,
    },
  });

  assert.equal(res.summary, 'Agy MapReduce 持久化编译完成');
  assert.equal(sessionOpenCount, 1, 'all map chunks must share ONE persistent withAgyJsonSession');
  assert.ok(sessionPrompts.length >= 3, `expected >= 3 map turns, got ${sessionPrompts.length}`);
  assert.match(sessionPrompts[0], /分段事实提炼器/, 'turn 1 sends full map system prompt');
  assert.doesNotMatch(sessionPrompts[1], /分段事实提炼器/, 'turn 2+ omits repeated map system prompt for KV-cache reuse');
  assert.equal(reduceCalls, 1, 'reduce stage executes once via generateJsonViaAgyCli');
});

test('P1-12: WikiService enforces hydrated rawIndex LRU eviction cap (max 5), writes only dirty pages, and coalesces commitWithLog emits', async () => {
  assert.equal(MAX_HYDRATED_RAW_INDEXES, 5);
  const svc = new WikiService();

  const wikis: WikiDetail[] = [];
  for (let i = 0; i < 7; i++) {
    const w = await svc.create({ name: `LRU项目_${i}` });
    const rawText = `[P${i + 1}]\n项目 ${i} 专属关键指标 TOKEN_LRU_${i} = ${100 + i} QPS。`;
    const relPath = await writeWikiRawFile(w.id, 'docs', `doc_${i}.md`, rawText);
    const loaded = (await loadWiki(w.id))!;
    loaded.rawSources = [
      {
        id: `raw-lru-${i}`,
        kind: 'doc',
        name: `doc_${i}.md`,
        relPath,
        chars: rawText.length,
        summary: `原始资料 ${i}`,
        addedAt: new Date().toISOString(),
        compiledAt: new Date().toISOString(),
      },
    ];
    wikis.push(await saveWikiDetail(loaded));
  }

  // Hydrate wikis 0..4 (fills cap=5)
  for (let i = 0; i < 5; i++) {
    const ctx = await svc.getCardContext(wikis[i].id, `TOKEN_LRU_${i}`);
    assert.match(ctx.recalledBlock, new RegExp(`TOKEN_LRU_${i}`));
  }
  assert.equal(svc.getHydratedRawIndexIds().length, 5);

  // Touch wiki 0 so it becomes MRU, making wiki 1 the oldest LRU entry
  await svc.getCardContext(wikis[0].id, 'TOKEN_LRU_0');
  assert.equal(svc.getHydratedRawIndexIds()[4], wikis[0].id);

  // Hydrate wiki 5 and wiki 6 -> evicts wikis 1 and 2, keeping wiki 0 + 3,4,5,6
  await svc.searchForAgent(wikis[5].id, 'TOKEN_LRU_5');
  await svc.searchForAgent(wikis[6].id, 'TOKEN_LRU_6');
  const hydratedAfter = svc.getHydratedRawIndexIds();
  assert.equal(hydratedAfter.length, 5);
  assert.ok(hydratedAfter.includes(wikis[0].id), 'recently touched wiki 0 must survive LRU eviction');
  assert.ok(!hydratedAfter.includes(wikis[1].id), 'oldest unused wiki 1 must be evicted');
  assert.ok(!hydratedAfter.includes(wikis[2].id), 'second oldest unused wiki 2 must be evicted');

  // Evicted wiki 1 re-hydrates transparently on demand without data loss
  const rehydrated = await svc.getCardContext(wikis[1].id, 'TOKEN_LRU_1');
  assert.match(rehydrated.recalledBlock, /TOKEN_LRU_1/);
  assert.equal(svc.getHydratedRawIndexIds().length, 5);

  // Dirty-page-only writes + single changed emit on updatePage (commitWithLog)
  const targetWiki = wikis[0];
  await svc.openWiki(targetWiki.id);
  const unchangedPath = wikiPagePath(targetWiki.id, 'product-and-tech');
  const dirtyPath = wikiPagePath(targetWiki.id, 'facts-and-metrics');
  const unchangedBefore = await stat(unchangedPath);
  const dirtyBefore = await stat(dirtyPath);

  let changedEvents = 0;
  const onChanged = () => {
    changedEvents += 1;
  };
  svc.on('changed', onChanged);
  try {
    const updated = await svc.updatePage(
      targetWiki.id,
      'facts-and-metrics',
      '# 核心数据与事实\n\n- 新增脏页指标：99.1% [来源: 手动维护]',
    );
    assert.ok(updated);
    assert.match(updated.logTail, /手动修订页面/);
  } finally {
    svc.off('changed', onChanged);
  }

  const unchangedAfter = await stat(unchangedPath);
  const dirtyAfter = await stat(dirtyPath);
  assert.equal(unchangedAfter.ino, unchangedBefore.ino, 'unchanged page file must not be atomically rewritten');
  assert.equal(unchangedAfter.mtimeMs, unchangedBefore.mtimeMs, 'unchanged page mtime must remain untouched');
  assert.notEqual(dirtyAfter.size, dirtyBefore.size, 'dirty page must be updated on disk');
  assert.equal(changedEvents, 1, 'commitWithLog must coalesce save + log append into ONE changed emit');
});
