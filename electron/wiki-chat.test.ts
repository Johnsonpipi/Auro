import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { createOpenAiStreamAccumulator } from './llm-agent';
import type { WikiChatTurnPayload, WikiConflictItem, WikiRawSource } from './types';
import {
  inspectWikiChatAttachments,
  isStaleCliSessionError,
  parseAndValidateWikiCitations,
  runWikiChatTurn,
  stripWikiCitationTokens,
  type WikiChatTurnRunner,
  type WikiCliTurnExecutionInput,
  type WikiCliTurnRunner,
} from './wiki-chat-agent';
import type { WikiLlmCaller } from './wiki-compiler';
import { cleanSnippet, highlightSegments, searchTerms } from './quick-search';
import { WikiService } from './wiki-service';
import {
  buildWikiRecallBundle,
  hydrateWikiRecallRawIndex,
  loadWiki,
  loadWikiChatStore,
  saveWikiChatStore,
  saveWikiDetail,
  searchWikiForChat,
  wikiChatPath,
  wikiChatSessionsPath,
  writeWikiRawFile,
} from './wiki-store';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-wiki-chat-test-'));
  process.env.WIKI_TEST_ROOT = tmpRoot;
});

after(async () => {
  delete process.env.WIKI_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

test('global search finds local knowledge without changing the active project or retaining deleted results', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '检索测试' });
  await svc.updatePage(wiki.id, 'facts-and-metrics', '# 交付指标\n\n第二季度上线，目标 QPS 1200。');
  await svc.upsertQaItem(wiki.id, { question: '交付时间？', lead: '第二季度', items: ['目标 QPS 1200'] });
  const other = await svc.create({ name: '当前项目', open: true });
  const hits = await svc.searchKnowledge('Ｑｐｓ　第二季度');
  assert.deepEqual(hits.map((hit) => hit.citation.kind).sort(), ['page', 'qa']);
  assert.ok(hits.every((hit) => hit.wikiId === wiki.id && hit.citation.snippet?.includes('1200')));
  assert.equal(svc.state().activeWiki?.id, other.id);
  assert.deepEqual(await svc.searchKnowledge('  '), []);
  await svc.delete(wiki.id);
  assert.deepEqual(await svc.searchKnowledge('QPS'), []);
});

test('knowledge search ranks all hits but only builds snippets for the best 30', async (t) => {
  const wiki = await new WikiService().create({ name: '摘要范围测试' });
  const detail = (await loadWiki(wiki.id))!;
  const keyword = '摘要预算测试';
  detail.qaItems = Array.from({ length: 45 }, (_, i) => ({
    id: 'qa-budget-' + i, question: i === 44 ? keyword : '问题 ' + i, lead: keyword,
    badge: '真题', variants: [], items: [], hits: 0, createdAt: wiki.updatedAt, updatedAt: wiki.updatedAt,
  }));
  await saveWikiDetail(detail);
  const svc = new WikiService();
  await svc.refreshList();
  const clean = t.mock.method(require('./quick-search'), 'cleanSnippet');
  const hits = await svc.searchKnowledge(keyword);
  assert.equal(hits.length, 30);
  assert.equal(hits[0].citation.label, keyword);
  assert.ok(hits.every(hit => hit.citation.snippet?.includes(keyword)));
  assert.equal(clean.mock.callCount(), 30);
});

test('quick-search highlights NFKC matches cleanly and strips markdown from knowledge snippets', () => {
  const segs = highlightSegments('某大型水务集团DataOS落地案例', searchTerms('dataos 水务'));
  assert.equal(segs.map((s) => s.text).join(''), '某大型水务集团DataOS落地案例');
  assert.deepEqual(
    segs.filter((s) => s.hit).map((s) => s.text),
    ['水务', 'DataOS'],
  );

  const fullWidth = highlightSegments('目标 QPS 1200', searchTerms('Ｑｐｓ'));
  assert.deepEqual(
    fullWidth.filter((s) => s.hit).map((s) => s.text),
    ['QPS'],
  );

  const snippet = cleanSnippet('# 核心指标\n\n- 季度转化率提升至 **37%**，目标 `QPS 1200`。', searchTerms('Ｑｐｓ'), 96);
  assert.ok(!snippet.includes('#') && !snippet.includes('**') && !snippet.includes('`'));
  assert.ok(snippet.includes('37%') && snippet.includes('QPS 1200'));
});

test('BM25 raw source passage retrieval finds deep content inside raw docs and surfaces unresolved conflicts', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '校园图像大模型项目', description: '示范学校私有化方案' });

  const relA = await writeWikiRawFile(
    wiki.id,
    'docs',
    'alpha-overview.md',
    '项目整体背景介绍，覆盖课堂与自习流程。',
  );
  const relB = await writeWikiRawFile(
    wiki.id,
    'docs',
    'beta-notes.md',
    `${'通用背景铺垫内容。'.repeat(60)}\n\n第三章 安全合规：单校私有化部署支持双活容灾与等保三级审计，国产化昇腾910B集群实测吞吐 420 req/s。`,
  );

  const loaded = (await loadWiki(wiki.id))!;
  const rawA: WikiRawSource = {
    id: 'raw-aaaa1111',
    kind: 'doc',
    name: 'alpha-overview.md',
    relPath: relA,
    chars: 40,
    summary: '项目概述',
    addedAt: '2026-01-01T00:00:00.000Z',
    compiledAt: '2026-01-01T00:00:00.000Z',
  };
  const rawB: WikiRawSource = {
    id: 'raw-bbbb2222',
    kind: 'doc',
    name: 'beta-notes.md',
    relPath: relB,
    chars: 900,
    summary: '补充记录', // deliberately omits "昇腾" / "等保三级" so naive summary substring ranking would miss it
    addedAt: '2026-01-02T00:00:00.000Z',
    compiledAt: '2026-01-02T00:00:00.000Z',
  };
  const conflict: WikiConflictItem = {
    id: 'cf-11223344',
    pageSlug: 'facts-and-metrics',
    topic: '单校私有化交付周期',
    existingClaim: '标准交付 6 周',
    existingSource: '旧方案.pdf',
    incomingClaim: '敏捷交付 4 周',
    incomingSource: '新标书.docx',
    createdAt: '2026-01-03T00:00:00.000Z',
  };
  loaded.rawSources = [rawA, rawB];
  loaded.conflicts = [conflict];
  const saved = await saveWikiDetail(loaded);

  const bundle = buildWikiRecallBundle(saved);
  await hydrateWikiRecallRawIndex(bundle, saved);
  const retrieved = searchWikiForChat(bundle, saved, '国产化昇腾910B 等保三级 交付周期', {
    wiki: true,
    raw: true,
    qa: true,
  });

  assert.ok(retrieved.rawExcerpts.some((r) => r.sourceId === 'raw-bbbb2222' && r.content.includes('昇腾910B')));
  assert.ok(retrieved.hits.some((h) => h.kind === 'raw' && h.id === 'raw-bbbb2222' && (h.score ?? 0) > 0));
  assert.ok(retrieved.conflictExcerpts.some((c) => c.id === 'cf-11223344'));
  assert.ok(retrieved.hits.some((h) => h.kind === 'conflict' && h.id === 'cf-11223344'));
});

test('Legacy chat.json auto-migrates to chat-sessions.json and supports multi-session CRUD + model selection', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '迁移测试项目' });

  // Simulate pre-upgrade legacy wiki directory (only chat.json, no chat-sessions.json)
  await rm(wikiChatSessionsPath(wiki.id), { force: true });
  const legacy = [
    { id: 'msg-u1', role: 'user', text: '旧版对话里的首条提问关于定价', createdAt: '2026-02-01T10:00:00.000Z' },
    { id: 'msg-a1', role: 'assistant', text: '旧版回答内容', createdAt: '2026-02-01T10:00:05.000Z' },
  ];
  await writeFile(wikiChatPath(wiki.id), JSON.stringify(legacy, null, 2), 'utf8');

  const reopened = await svc.openWiki(wiki.id);
  assert.ok(reopened);
  assert.equal(existsSync(wikiChatSessionsPath(wiki.id)), true);
  assert.equal(reopened.chatMessages?.length, 2);
  assert.equal(reopened.chatSessions?.length, 1);
  assert.match(reopened.chatSessions![0].title, /旧版对话里的首条提问/);
  const firstSessionId = reopened.activeChatSessionId!;

  // Persist per-wiki chat model selection without clobbering global settings
  const withModel = await svc.setChatModelSelection(wiki.id, {
    engine: 'builtin',
    profileId: 'prof-custom',
    model: 'deepseek-reasoner',
    thinkingEffort: 'high',
  });
  assert.equal(withModel?.chatModelSelection?.model, 'deepseek-reasoner');
  assert.equal(withModel?.chatModelSelection?.thinkingEffort, 'high');

  // Create second session, rename, switch back, delete
  const withSecond = await svc.newChatSession(wiki.id, '客户异议演练');
  assert.equal(withSecond?.chatSessions?.length, 2);
  assert.equal(withSecond?.chatMessages?.length, 0);
  const secondSessionId = withSecond!.activeChatSessionId!;
  assert.notEqual(secondSessionId, firstSessionId);

  const renamed = await svc.renameChatSession(wiki.id, secondSessionId, '标书红线核查');
  assert.ok(renamed?.chatSessions?.some((s) => s.id === secondSessionId && s.title === '标书红线核查'));

  const switched = await svc.switchChatSession(wiki.id, firstSessionId);
  assert.equal(switched?.activeChatSessionId, firstSessionId);
  assert.equal(switched?.chatMessages?.length, 2);

  const afterDelete = await svc.deleteChatSession(wiki.id, firstSessionId);
  assert.equal(afterDelete?.chatSessions?.length, 1);
  assert.equal(afterDelete?.activeChatSessionId, secondSessionId);

  const storeOnDisk = await loadWikiChatStore(wiki.id);
  assert.equal(storeOnDisk.modelSelection?.model, 'deepseek-reasoner');
  assert.equal(storeOnDisk.sessions.length, 1);
});

test('Streaming Wiki Chat emits retrieval/thinking/tool steps, validates inline citations, respects strictGrounding, and settles atomically', async () => {
  let capturedSystemPrompt = '';
  let capturedMessagesText = '';
  let roundCount = 0;

  const mockRunner: WikiChatTurnRunner = async (systemPrompt, messages, tools, options) => {
    roundCount += 1;
    capturedSystemPrompt = systemPrompt;
    capturedMessagesText = messages
      .map((m) => (m.role === 'user' ? m.text : m.role === 'assistant' ? m.text : JSON.stringify(m.results)))
      .join('\n');

    if (roundCount === 1) {
      assert.equal(tools.length, 3);
      assert.deepEqual(
        tools.map((t) => t.name),
        ['search_wiki', 'read_wiki_page', 'read_raw_source'],
      );
      options.onThinkingDelta?.('先主动检索再核查项目产品架构页面与未裁决冲突…');
      return {
        text: '',
        thinking: '先主动检索再核查项目产品架构页面与未裁决冲突…',
        toolCalls: [
          { id: 'tc-0', name: 'search_wiki', args: { query: '云舟平台 部署' } },
          { id: 'tc-1', name: 'read_wiki_page', args: { slug: 'product-and-tech' } },
        ],
        usage: { inputTokens: 800, outputTokens: 60, totalTokens: 860, cachedInputTokens: 500 },
      };
    }

    options.onThinkingDelta?.('已确认部署形态，组织结论。');
    const answer =
      '系统采用纯内网容器化部署 [脉络:product-and-tech]，同时需注意交付周期存在待裁决口径冲突 [冲突:cf-99887766]；无效引用 [脉络:fake-slug] 应被过滤。';
    for (const ch of [answer.slice(0, 20), answer.slice(20)]) {
      options.onTextDelta?.(ch);
    }
    return {
      text: answer,
      thinking: '已确认部署形态，组织结论。',
      toolCalls: [],
      usage: { inputTokens: 1200, outputTokens: 140, totalTokens: 1340, cachedInputTokens: 900 },
    };
  };

  const svc = new WikiService(undefined, mockRunner);
  const wiki = await svc.create({ name: '云舟平台' });
  await svc.updatePage(wiki.id, 'product-and-tech', '# 产品与技术架构\n- 纯内网 K8s 容器化部署，支持离线镜像。');
  const loaded = (await loadWiki(wiki.id))!;
  loaded.conflicts = [
    {
      id: 'cf-99887766',
      pageSlug: 'facts-and-metrics',
      topic: '交付周期',
      existingClaim: '6 周',
      existingSource: 'A.pdf',
      incomingClaim: '4 周',
      incomingSource: 'B.pdf',
      createdAt: '2026-03-01T00:00:00.000Z',
    },
  ];
  await saveWikiDetail(loaded);

  const turnEvents: WikiChatTurnPayload[] = [];
  svc.on('chat-turn', (p: WikiChatTurnPayload) => turnEvents.push(p));

  const res = await svc.chat({
    wikiId: wiki.id,
    prompt: '我们怎么部署？有没有口径风险？',
    scope: { wiki: true, raw: true, qa: true },
    strictGrounding: true,
    modelSelection: { engine: 'builtin', model: 'gemini-2.5-pro', thinkingEffort: 'medium' },
  });

  assert.ok(res);
  assert.match(capturedSystemPrompt, /严守模式/);
  assert.match(capturedMessagesText, /cf-99887766/);
  assert.equal(roundCount, 2);

  // Architecture B: no forced pre-retrieval step before the model runs; final event clears active turn atomically (`message: null`)
  assert.ok(turnEvents.length >= 2);
  assert.equal(turnEvents[0].message?.steps, undefined);
  assert.equal(turnEvents[turnEvents.length - 1].message, null);

  assert.equal(res.chatMessages?.length, 2);
  const reply = res.chatMessages![1];
  assert.equal(reply.runStatus, 'done');
  assert.equal(reply.streaming, false);
  assert.equal(reply.modelLabel, 'gemini-2.5-pro');
  assert.equal(reply.thinkingEffort, 'medium');
  assert.match(reply.thinking ?? '', /核查项目产品架构/);
  assert.ok(reply.steps?.some((s) => s.kind === 'tool' && s.name === 'search_wiki' && s.status === 'done'));
  assert.ok(reply.steps?.some((s) => s.kind === 'tool' && s.name === 'read_wiki_page' && s.status === 'done'));
  assert.equal(reply.usage?.totalTokens, 2200);
  assert.equal(reply.usage?.cachedInputTokens, 1400);

  // Validated citations keep product-and-tech + cf-99887766 and reject fake-slug,
  // while raw inline `[脉络:...]` / `[冲突:...]` tokens are stripped cleanly from prose for reading & copying.
  assert.ok(reply.citations?.some((c) => c.kind === 'page' && c.slug === 'product-and-tech'));
  assert.ok(reply.citations?.some((c) => c.kind === 'conflict' && c.conflictId === 'cf-99887766'));
  assert.ok(!reply.citations?.some((c) => c.slug === ('fake-slug' as never)));
  assert.doesNotMatch(reply.text, /\[(?:脉络|资料|真题|冲突):/);
  assert.match(reply.text, /系统采用纯内网容器化部署，同时需注意交付周期存在待裁决口径冲突；/);

  // Verify strictGrounding=false switches system prompt mode + regenerate via truncateFromMessageId avoids duplicate user bubble
  roundCount = 0;
  const regen = await svc.chat({
    wikiId: wiki.id,
    prompt: '我们怎么部署？有没有口径风险？',
    strictGrounding: false,
    truncateFromMessageId: reply.id,
  });
  assert.match(capturedSystemPrompt, /补充模式/);
  assert.equal(regen?.chatMessages?.length, 2);
});

test('stopChat aborts streaming mid-turn and persists partial output with runStatus="stopped"', async () => {
  const abortingRunner: WikiChatTurnRunner = async (_sys, _msgs, _tools, options) => {
    options.onThinkingDelta?.('正在比对投标条款…');
    options.onTextDelta?.('第一部分已输出结论');
    await new Promise<void>((_resolve, reject) => {
      if (options.signal?.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      options.signal?.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        { once: true },
      );
    });
    return { text: '', thinking: '', toolCalls: [] };
  };

  const svc = new WikiService(undefined, abortingRunner);
  const wiki = await svc.create({ name: '中止测试项目' });

  const chatPromise = svc.chat({ wikiId: wiki.id, prompt: '给我梳理完整投标应答方案' });
  await new Promise((r) => setTimeout(r, 30));
  svc.stopChat(wiki.id);

  const afterStop = await chatPromise;
  assert.ok(afterStop);
  assert.equal(afterStop.chatMessages?.length, 2);
  const stoppedReply = afterStop.chatMessages![1];
  assert.equal(stoppedReply.runStatus, 'stopped');
  assert.equal(stoppedReply.text, '第一部分已输出结论');
  assert.equal(stoppedReply.thinking, '正在比对投标条款…');
});

test('extractQaFromChat generates structured draft and detects similar existing QA items', async () => {
  const mockLlm: WikiLlmCaller = async <T>() =>
    ({
      badge: '数据安全',
      question: '客户担心数据会不会出内网？',
      lead: '100% 私有化纯内网部署，零公有云数据回传。',
      items: ['支持本地离线镜像与内网鉴权', '通过等保三级审计校验'],
      note: '严禁承诺开放公网 SaaS 调试口',
    }) as T;

  const runner: WikiChatTurnRunner = async (_sys, _msgs, _tools, options) => {
    const txt = '全链路纯内网运行，无公网回传。';
    options.onTextDelta?.(txt);
    return { text: txt, thinking: '', toolCalls: [] };
  };

  const svc = new WikiService(mockLlm, runner);
  const wiki = await svc.create({ name: '真题提炼测试' });
  await svc.upsertQaItem(wiki.id, {
    badge: '安全',
    question: '数据会不会出内网？',
    lead: '纯内网运行。',
    items: ['无外网回传'],
  });

  const afterChat = await svc.chat({ wikiId: wiki.id, prompt: '客户问数据会不会出内网怎么答？' });
  const assistantId = afterChat!.chatMessages![1].id;

  const extracted = await svc.extractQaFromChat(wiki.id, assistantId);
  assert.ok(extracted);
  assert.equal(extracted.draft.badge, '数据安全');
  assert.equal(extracted.draft.items.length, 2);
  assert.equal(extracted.similar.length, 1);
  assert.ok(extracted.similar[0].matchedId, 'should flag near-duplicate QA item');
});

test('OpenAI stream accumulator supports both delta.reasoning_content and OpenRouter delta.reasoning fallback', () => {
  const thinkingChunks: string[] = [];
  const textChunks: string[] = [];
  const acc = createOpenAiStreamAccumulator({
    onThinkingDelta: (d) => thinkingChunks.push(d),
    onTextDelta: (d) => textChunks.push(d),
  });

  acc.feedEvent(JSON.stringify({ choices: [{ delta: { reasoning: 'OpenRouter Claude thinking... ' } }] }));
  acc.feedEvent(JSON.stringify({ choices: [{ delta: { reasoning_content: 'DeepSeek reasoning.' } }] }));
  acc.feedEvent(JSON.stringify({ choices: [{ delta: { content: '最终结论' } }] }));

  const res = acc.finish();
  assert.equal(res.thinking, 'OpenRouter Claude thinking... DeepSeek reasoning.');
  assert.equal(res.text, '最终结论');
  assert.equal(thinkingChunks.length, 2);
  assert.equal(textChunks.join(''), '最终结论');
});

test('inspectWikiChatAttachments reads ad-hoc text & image files without writing to wiki rawSources', async () => {
  const sampleTxt = path.join(tmpRoot, 'client-rfp.txt');
  const samplePng = path.join(tmpRoot, 'screenshot.png');
  await writeFile(sampleTxt, '客户 RFP 需求：支持 500 并发且必须国产化信创适配。', 'utf8');
  // Minimal 1x1 PNG header bytes
  await writeFile(samplePng, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));

  const atts = await inspectWikiChatAttachments([sampleTxt, samplePng]);
  assert.equal(atts.length, 2);
  const fileAtt = atts.find((a) => a.kind === 'file');
  const imgAtt = atts.find((a) => a.kind === 'image');
  assert.ok(fileAtt?.textExcerpt?.includes('500 并发'));
  assert.ok(imgAtt?.dataUrl?.startsWith('data:image/png;base64,'));
});

test('wiki chat rejects excess images before sending and names only delivered images when replaying a draft', async () => {
  const svc = new WikiService();
  const created = await svc.create({ name: '图片数量测试' });
  const wiki = (await loadWiki(created.id))!;
  const images = Array.from({ length: 5 }, (_, i) => ({
    id: 'pic-' + i, kind: 'image' as const, name: `pic-${i}.png`, dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  }));
  await assert.rejects(svc.chat({ wikiId: wiki.id, prompt: '对比', attachments: images }), /最多发送 4 张图片/);
  const history = (await loadWikiChatStore(wiki.id)).sessions;
  assert.ok(history.every(session => session.messages.length === 0));

  // Existing drafts can contain both missing files and more than four images.
  let prompt = '';
  let imageCount = 0;
  await runWikiChatTurn({
    wiki, bundle: buildWikiRecallBundle(wiki), sessionId: 'cs-images', history: [], userPrompt: '对比',
    attachments: [{ id: 'unreadable', name: 'missing.png', kind: 'image' }, ...images],
    turnRunner: async (_sys, messages) => {
      const user = messages.find(m => m.role === 'user');
      prompt = user?.text ?? '';
      imageCount = user?.images?.length ?? 0;
      return { text: '完成', thinking: '', hadReasoningField: false, toolCalls: [] };
    },
  });
  assert.equal(imageCount, 4);
  assert.ok(prompt.includes('已附带图片：pic-0.png、pic-1.png、pic-2.png、pic-3.png'));
  assert.doesNotMatch(prompt, /missing\.png|pic-4\.png/);
  assert.match(prompt, /2 张图片未能传入/);
});

test('parseAndValidateWikiCitations handles qaId, sourceId, slug, and conflictId accurately', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '引用解析测试' });
  const withQa = (await svc.upsertQaItem(wiki.id, {
    badge: '定价',
    question: '怎么收费？',
    lead: '按节点授权。',
    items: ['含首年维保'],
  }))!;
  const qaId = withQa.qaItems[0].id;
  const cites = parseAndValidateWikiCitations(
    `参考 [真题:${qaId}] 和 [脉络:stance-and-redlines] 以及伪造 [真题:qa-nonexistent]`,
    withQa,
    [],
  );
  assert.equal(cites.length, 2);
  assert.equal(cites[0].kind, 'qa');
  assert.equal(cites[0].qaId, qaId);
  assert.equal(cites[1].kind, 'page');
  assert.equal(cites[1].slug, 'stance-and-redlines');

  // Also verify backtick-wrapped and indented inline tokens are cleanly stripped without breaking Markdown indentation
  const messy = [
    '- **高管关注点**：避免被供应商绑定 `[脉络:objections-and-comp]` `[资料:raw-99cce73b]`。',
    '  - **按工种计费**：规避全员普及成本飙升 `[脉络:stance-and-redlines]` [资料:raw-99cce73b] 。',
  ].join('\n');
  assert.equal(
    stripWikiCitationTokens(messy),
    [
      '- **高管关注点**：避免被供应商绑定。',
      '  - **按工种计费**：规避全员普及成本飙升。',
    ].join('\n'),
  );
});

test('Superseded turns (new turn / clearChat / deleteChatSession) never overwrite newer state or unrelated sessions', async () => {
  let callIndex = 0;
  let releaseTurn1Abort!: () => void;
  const turn1AbortReady = new Promise<void>((resolve) => {
    releaseTurn1Abort = resolve;
  });

  const slowRunner: WikiChatTurnRunner = async (_sys, _msgs, _tools, options) => {
    const idx = ++callIndex;
    if (idx === 1) {
      options.onTextDelta?.('旧轮次半成品');
      await new Promise<void>((_resolve, reject) => {
        options.signal?.addEventListener(
          'abort',
          async () => {
            // Delay abort completion slightly so the superseding operation already wrote to disk.
            await turn1AbortReady;
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          },
          { once: true },
        );
      });
      return { text: '', thinking: '', toolCalls: [] };
    }
    options.onTextDelta?.('第二轮完整回答');
    return { text: '第二轮完整回答', thinking: '', toolCalls: [] };
  };

  // Case A: Turn 2 supersedes Turn 1
  const svc = new WikiService(undefined, slowRunner);
  const wiki = await svc.create({ name: '竞态保护项目' });
  const turn1Promise = svc.chat({ wikiId: wiki.id, prompt: '第一轮慢提问' });
  await new Promise((r) => setTimeout(r, 25));

  const turn2Promise = svc.chat({ wikiId: wiki.id, prompt: '第二轮新提问' });
  await new Promise((r) => setTimeout(r, 25));
  releaseTurn1Abort();

  await Promise.all([turn1Promise, turn2Promise]);
  const afterTurn2 = (await loadWiki(wiki.id))!;
  assert.ok(afterTurn2.chatMessages?.some((m) => m.role === 'assistant' && m.text === '第二轮完整回答'));
  assert.ok(!afterTurn2.chatMessages?.some((m) => m.text === '旧轮次半成品'));

  // Case B: clearChat while a turn is in flight must stay cleared
  let releaseClearAbort!: () => void;
  const clearAbortReady = new Promise<void>((resolve) => {
    releaseClearAbort = resolve;
  });
  const clearRunner: WikiChatTurnRunner = async (_sys, _msgs, _tools, options) => {
    options.onTextDelta?.('清空前残留输出');
    await new Promise<void>((_resolve, reject) => {
      options.signal?.addEventListener(
        'abort',
        async () => {
          await clearAbortReady;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        },
        { once: true },
      );
    });
    return { text: '', thinking: '', toolCalls: [] };
  };
  const svcClear = new WikiService(undefined, clearRunner);
  const wClear = await svcClear.create({ name: '清空竞态项目' });
  const pClearTurn = svcClear.chat({ wikiId: wClear.id, prompt: '正在生成时点清空' });
  await new Promise((r) => setTimeout(r, 25));
  await svcClear.clearChat(wClear.id);
  releaseClearAbort();
  await pClearTurn;
  const reloadedClear = (await loadWiki(wClear.id))!;
  assert.equal(reloadedClear.chatMessages?.length, 0);

  // Case C: deleteChatSession while streaming must never overwrite sibling session
  let releaseDelAbort!: () => void;
  const delAbortReady = new Promise<void>((resolve) => {
    releaseDelAbort = resolve;
  });
  const delRunner: WikiChatTurnRunner = async (_sys, _msgs, _tools, options) => {
    options.onTextDelta?.('被删会话的残留');
    await new Promise<void>((_resolve, reject) => {
      options.signal?.addEventListener(
        'abort',
        async () => {
          await delAbortReady;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        },
        { once: true },
      );
    });
    return { text: '', thinking: '', toolCalls: [] };
  };
  const svcDel = new WikiService(undefined, delRunner);
  const wDel = await svcDel.create({ name: '删会话竞态项目' });
  const keepSessionId = wDel.activeChatSessionId!;
  await svcDel.renameChatSession(wDel.id, keepSessionId, '保留会话');
  const storeBefore = await loadWikiChatStore(wDel.id);
  storeBefore.sessions[0].messages = [
    { id: 'msg-keep', role: 'user', text: '不要被覆盖的会话消息', createdAt: '2026-04-01T00:00:00.000Z' },
  ];
  await saveWikiChatStore(wDel.id, storeBefore);
  await svcDel.newChatSession(wDel.id, '将被删除的会话');
  // Seed keepSession message directly via store before deleting second session
  const withSecond = await loadWikiChatStore(wDel.id);
  const victimSessionId = withSecond.activeSessionId;
  assert.notEqual(victimSessionId, keepSessionId);

  const pDelTurn = svcDel.chat({ wikiId: wDel.id, sessionId: victimSessionId, prompt: '在将被删除会话里提问' });
  await new Promise((r) => setTimeout(r, 25));
  await svcDel.deleteChatSession(wDel.id, victimSessionId);
  releaseDelAbort();
  await pDelTurn;

  const storeAfterDel = await loadWikiChatStore(wDel.id);
  assert.equal(storeAfterDel.sessions.some((s) => s.id === victimSessionId), false);
  const kept = storeAfterDel.sessions.find((s) => s.id === keepSessionId);
  assert.ok(kept);
  assert.ok(!kept.messages.some((m) => m.text.includes('被删会话的残留')));
});

test('Chat session & model selection handlers reject invalid runtime inputs safely', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '参数校验测试' });
  const sid = wiki.activeChatSessionId!;

  // Non-string title / invalid wiki id should return null instead of throwing
  assert.equal(await svc.renameChatSession(wiki.id, sid, null as unknown as string), null);
  assert.equal(await svc.renameChatSession(123 as unknown as string, sid, '合法标题'), null);
  assert.equal(await svc.setChatModelSelection(wiki.id, null as unknown as never), null);

  // Unknown engine & effort normalize safely to builtin / omitted effort
  const normalized = await svc.setChatModelSelection(wiki.id, {
    engine: 'evil-engine' as never,
    model: 'gemini-2.5-pro',
    thinkingEffort: 'bogus-effort' as never,
  });
  assert.equal(normalized?.chatModelSelection?.engine, 'builtin');
  assert.equal(normalized?.chatModelSelection?.model, 'gemini-2.5-pro');
  assert.equal(normalized?.chatModelSelection?.thinkingEffort, undefined);
});

test('File attachments survive regenerate and edit-and-resend by re-hydrating textExcerpt from att.path', async () => {
  const rfpPath = path.join(tmpRoot, 'regen-rfp.md');
  await writeFile(rfpPath, '关键招标条款：要求支持国密 SM4 加密与 99.99% 可用性 SLA。', 'utf8');

  const seenPrompts: string[] = [];
  const runner: WikiChatTurnRunner = async (_sys, messages, _tools, options) => {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    seenPrompts.push(lastUser?.role === 'user' ? lastUser.text : '');
    const reply = '已核对招标条款。';
    options.onTextDelta?.(reply);
    return { text: reply, thinking: '', toolCalls: [] };
  };

  const svc = new WikiService(undefined, runner);
  const wiki = await svc.create({ name: '附件重发测试项目' });
  const inspected = await svc.inspectChatAttachments([rfpPath]);
  assert.equal(inspected.length, 1);

  // Initial turn with file attachment
  const turn1 = (await svc.chat({
    wikiId: wiki.id,
    prompt: '核查这份标书里的合规要求',
    attachments: inspected,
  }))!;
  assert.match(seenPrompts[0], /国密 SM4 加密/);
  const userMsg = turn1.chatMessages![0];
  const assistantMsg = turn1.chatMessages![1];
  // Persisted attachment omits textExcerpt, keeping path
  assert.equal(userMsg.attachments?.[0].path, rfpPath);
  assert.equal(userMsg.attachments?.[0].textExcerpt, undefined);

  // Case 1: Regenerate passing persisted attachment (no textExcerpt)
  await svc.chat({
    wikiId: wiki.id,
    prompt: '核查这份标书里的合规要求',
    attachments: userMsg.attachments,
    truncateFromMessageId: assistantMsg.id,
  });
  assert.match(seenPrompts[1], /国密 SM4 加密/);

  // Case 2: Regenerate omitting attachments arg (inherits from persisted user bubble)
  const latestAfterRegen = (await loadWiki(wiki.id))!;
  await svc.chat({
    wikiId: wiki.id,
    prompt: '核查这份标书里的合规要求',
    truncateFromMessageId: latestAfterRegen.chatMessages![1].id,
  });
  assert.match(seenPrompts[2], /国密 SM4 加密/);
});

test('Wiki Chat antigravity-cli caps read_wiki_page and read_raw_source to 3400 chars and supports offset pagination', async () => {
  const mockBin = path.join(tmpRoot, 'mock-agy-wiki-chat-cap.mjs');
  const capturePath = path.join(tmpRoot, 'agy-wiki-chat-cap-results.json');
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
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-wiki-cap' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const page1 = await callMcp(1, 'read_wiki_page', { slug: 'facts-and-metrics' });
    const page2 = await callMcp(2, 'read_wiki_page', { slug: 'facts-and-metrics', offset: page1.nextOffset });
    const page3 = page2.hasMore
      ? await callMcp(3, 'read_wiki_page', { slug: 'facts-and-metrics', offset: page2.nextOffset })
      : null;
    const raw1 = await callMcp(4, 'read_raw_source', { sourceId: 'raw-longdoc1' });
    const raw2 = await callMcp(5, 'read_raw_source', { sourceId: 'raw-longdoc1', offset: raw1.nextOffset });
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ page1, page2, page3, raw1, raw2 }));
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-wiki-cap',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成分页查阅 [脉络:facts-and-metrics]。' } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  );
  await chmod(mockBin, 0o755);

  const prevAgyBin = process.env.AGY_BIN;
  process.env.AGY_BIN = mockBin;
  try {
    const svc = new WikiService();
    const wiki = await svc.create({ name: 'AGY 分页限流测试' });
    const longPageLines = Array.from({ length: 140 }, (_, i) => `- 指标项 ${String(i + 1).padStart(3, '0')}：示范学校日均处理量与吞吐量实测数据记录 ${'A'.repeat(30)}`);
    const longPageMarkdown = `# 核心事实与指标\n${longPageLines.join('\n')}`;
    assert.ok(longPageMarkdown.length > 7_000);
    await svc.updatePage(wiki.id, 'facts-and-metrics', longPageMarkdown);

    const longRawLines = Array.from({ length: 110 }, (_, i) => `第 ${String(i + 1).padStart(3, '0')} 行原始标书条款：国产化私有部署与高可用要求说明 ${'B'.repeat(28)}`);
    const longRawText = longRawLines.join('\n');
    assert.ok(longRawText.length > 5_500);
    const relPath = await writeWikiRawFile(wiki.id, 'docs', 'long-rfp.md', longRawText);
    const loaded = (await loadWiki(wiki.id))!;
    loaded.rawSources = [
      {
        id: 'raw-longdoc1',
        kind: 'doc',
        name: 'long-rfp.md',
        relPath,
        chars: longRawText.length,
        summary: '超长标书文档',
        addedAt: '2026-04-01T00:00:00.000Z',
        compiledAt: '2026-04-01T00:00:00.000Z',
      },
    ];
    await saveWikiDetail(loaded);

    const updated = await svc.chat({
      wikiId: wiki.id,
      prompt: '请分页核查指标和标书全文',
      modelSelection: { engine: 'antigravity-cli', model: 'gemini-2.5-pro' },
    });
    assert.ok(updated);
    const reply = updated.chatMessages![updated.chatMessages!.length - 1];
    assert.equal(reply.runStatus, 'done');
    assert.match(reply.text, /已完成分页查阅/);

    const captured = JSON.parse(await readFile(capturePath, 'utf8')) as {
      page1: { ok: boolean; content: string; offset: number; returnedChars: number; totalChars: number; hasMore: boolean; nextOffset: number | null; note?: string };
      page2: { ok: boolean; content: string; offset: number; returnedChars: number; totalChars: number; hasMore: boolean; nextOffset: number | null };
      page3: { ok: boolean; content: string; offset: number; returnedChars: number; totalChars: number; hasMore: boolean; nextOffset: number | null } | null;
      raw1: { ok: boolean; content: string; offset: number; returnedChars: number; totalChars: number; hasMore: boolean; nextOffset: number | null; note?: string };
      raw2: { ok: boolean; content: string; offset: number; returnedChars: number; totalChars: number; hasMore: boolean; nextOffset: number | null };
    };

    // read_wiki_page capped <= 3400, sliced cleanly at newline boundary, lossless concatenation across pages
    assert.equal(captured.page1.ok, true);
    assert.ok(captured.page1.content.length <= 3_400);
    assert.ok(captured.page1.content.endsWith('\n'));
    assert.equal(captured.page1.offset, 0);
    assert.equal(captured.page1.returnedChars, captured.page1.content.length);
    assert.equal(captured.page1.totalChars, longPageMarkdown.length);
    assert.equal(captured.page1.hasMore, true);
    assert.equal(captured.page1.nextOffset, captured.page1.content.length);
    assert.ok(captured.page1.note);

    assert.equal(captured.page2.ok, true);
    assert.ok(captured.page2.content.length <= 3_400);
    assert.equal(captured.page2.offset, captured.page1.nextOffset);
    const reconstructedPage = captured.page1.content + captured.page2.content + (captured.page3?.content ?? '');
    assert.equal(reconstructedPage, longPageMarkdown);
    if (captured.page3) {
      assert.equal(captured.page3.hasMore, false);
      assert.equal(captured.page3.nextOffset, null);
    }

    // read_raw_source capped <= 3400, wrapped in <untrusted_document>, with lossless pagination
    const unwrapRaw = (wrapped: string): string => {
      const m = /^<untrusted_document\b[^>]*>\n([\s\S]*)\n<\/untrusted_document>$/.exec(wrapped);
      assert.ok(m, 'read_raw_source content must be isolated inside <untrusted_document>');
      return m[1];
    };
    assert.equal(captured.raw1.ok, true);
    assert.ok(captured.raw1.content.length <= 3_400);
    const raw1Body = unwrapRaw(captured.raw1.content);
    assert.ok(raw1Body.endsWith('\n'));
    assert.equal(captured.raw1.returnedChars, raw1Body.length);
    assert.equal(captured.raw1.totalChars, longRawText.length);
    assert.equal(captured.raw1.hasMore, true);
    assert.equal(captured.raw1.nextOffset, raw1Body.length);
    assert.equal(captured.raw2.ok, true);
    assert.ok(captured.raw2.content.length <= 3_400);
    const raw2Body = unwrapRaw(captured.raw2.content);
    assert.equal(captured.raw2.returnedChars, raw2Body.length);
    assert.equal(raw1Body + raw2Body, longRawText);
    assert.equal(captured.raw2.hasMore, false);
    assert.equal(captured.raw2.nextOffset, null);
  } finally {
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
  }
});

test('Architecture B pure follow-up turn skips forced retrieval and produces zero spurious citations', async () => {
  const seenPrompts: string[] = [];
  const runner: WikiChatTurnRunner = async (_sys, messages, _tools, options) => {
    const lastMsg = messages[messages.length - 1];
    seenPrompts.push(lastMsg.role === 'user' ? lastMsg.text : '');
    const replyText =
      seenPrompts.length === 1
        ? '本方案采用三层解耦架构，支持离线私有部署。'
        : '精简版：三层解耦，纯离线私有部署。';
    options.onTextDelta?.(replyText);
    return { text: replyText, thinking: '', toolCalls: [] };
  };

  const svc = new WikiService(undefined, runner);
  const wiki = await svc.create({ name: '架构B上下文测试' });
  await svc.updatePage(wiki.id, 'product-and-tech', '# 产品架构\n- 三层解耦，支持纯离线私有化。');

  await svc.chat({ wikiId: wiki.id, prompt: '介绍一下产品架构' });
  const followUp = await svc.chat({ wikiId: wiki.id, prompt: '精简成一句话' });

  const reply2 = followUp!.chatMessages![3];
  assert.equal(reply2.text, '精简版：三层解耦，纯离线私有部署。');
  // Follow-up user prompt is sent cleanly without pre-dumped BM25 excerpts or forced retrieval steps.
  assert.equal(seenPrompts[1], '精简成一句话');
  assert.ok(!reply2.steps?.some((s) => s.kind === 'retrieval'));
  assert.equal(reply2.citations, undefined);
});

test('CLI engines persist and resume native multi-turn sessions, inject wiki delta notices, recover from stale sessions, and invalidate on branch/reset', async () => {
  const calls: WikiCliTurnExecutionInput[] = [];
  let failNextResumeWithStale = false;
  let seq = 0;

  const mockCliRunner: WikiCliTurnRunner = async (input) => {
    calls.push(input);
    if (input.resumeSessionId && failNextResumeWithStale) {
      failNextResumeWithStale = false;
      throw new Error('Session not found: expired cli cache');
    }
    const sid = input.resumeSessionId || `cli-sess-${++seq}`;
    const reply = `CLI回复#${calls.length} (${sid})`;
    input.onTextDelta(reply);
    return { text: reply, sessionId: sid };
  };

  const svc = new WikiService(undefined, undefined, undefined, mockCliRunner);
  const wiki = await svc.create({ name: 'CLI多轮会话测试' });
  await svc.updatePage(wiki.id, 'product-and-tech', '# 产品与技术架构\n- DataOS 支持多源异构接入。');

  const sel = { engine: 'antigravity-cli' as const, model: 'gemini-2.5-pro' };

  // Turn 1: Cold start -> persistSession=true, no resumeSessionId, includes staticPrefix directory map
  await svc.chat({ wikiId: wiki.id, prompt: '介绍一下 DataOS', modelSelection: sel });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].persistSession, true);
  assert.equal(calls[0].resumeSessionId, undefined);
  assert.match(calls[0].prompt, /当前项目空间/);
  assert.ok(calls[0].toolNames.includes('search_wiki'));

  const storeAfter1 = await loadWikiChatStore(wiki.id);
  assert.equal(storeAfter1.sessions[0].cliSession?.sessionId, 'cli-sess-1');

  // Turn 2: Warm resume -> reuses cli-sess-1 and sends ONLY the follow-up message (no redundant staticPrefix)
  await svc.chat({ wikiId: wiki.id, prompt: '展开说说第二点', modelSelection: sel });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resumeSessionId, 'cli-sess-1');
  assert.equal(calls[1].prompt, '展开说说第二点');
  assert.doesNotMatch(calls[1].prompt, /此前对话脉络/);

  // Turn 3: Mid-session wiki update -> STILL resumes cli-sess-1 and prepends incremental wiki update notice
  await new Promise((r) => setTimeout(r, 15));
  await svc.updatePage(wiki.id, 'facts-and-metrics', '# 核心数据\n- 交付周期 4 周。');
  await svc.chat({ wikiId: wiki.id, prompt: '那交付周期是多久？', modelSelection: sel });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].resumeSessionId, 'cli-sess-1');
  assert.match(calls[2].prompt, /项目知识库增量更新提示/);
  assert.match(calls[2].prompt, /那交付周期是多久/);

  // Turn 4: Stale CLI session error -> auto-falls back to fresh cold start with hydrated history
  failNextResumeWithStale = true;
  await svc.chat({ wikiId: wiki.id, prompt: '改成高管口吻', modelSelection: sel });
  assert.equal(calls.length, 5); // call 4 tried resume & failed, call 5 fell back cleanly
  assert.equal(calls[3].resumeSessionId, 'cli-sess-1');
  assert.equal(calls[4].resumeSessionId, undefined);
  assert.match(calls[4].prompt, /此前对话脉络/);
  const storeAfter4 = await loadWikiChatStore(wiki.id);
  assert.equal(storeAfter4.sessions[0].cliSession?.sessionId, 'cli-sess-2');

  // Turn 5: Regenerate / branch via truncateFromMessageId -> invalidates cliSession and starts fresh
  const lastAssistantId = storeAfter4.sessions[0].messages[storeAfter4.sessions[0].messages.length - 1].id;
  await svc.chat({
    wikiId: wiki.id,
    prompt: '改成高管口吻',
    modelSelection: sel,
    truncateFromMessageId: lastAssistantId,
  });
  assert.equal(calls.length, 6);
  assert.equal(calls[5].resumeSessionId, undefined);

  // clearChat clears persisted cliSession
  await svc.clearChat(wiki.id);
  const storeAfterClear = await loadWikiChatStore(wiki.id);
  assert.equal(storeAfterClear.sessions[0].cliSession, undefined);
});

test('P2-3: CLI resume fallback honors structured isResumeError even with localized Chinese error messages', async () => {
  const localizedErr = Object.assign(new Error('无法恢复历史会话：服务端上下文已清理'), { isResumeError: true });
  assert.equal(isStaleCliSessionError(localizedErr), true);
  assert.equal(isStaleCliSessionError(new Error('网络超时')), false);

  const calls: WikiCliTurnExecutionInput[] = [];
  let seq = 0;
  const mockCliRunner: WikiCliTurnRunner = async (input) => {
    calls.push(input);
    if (input.resumeSessionId === 'cli-cn-1') {
      throw Object.assign(new Error('会话恢复失败：上游未找到对应历史'), { isResumeError: true });
    }
    const sid = input.resumeSessionId || `cli-cn-${++seq}`;
    const reply = `中文恢复容错回复#${calls.length} (${sid})`;
    input.onTextDelta(reply);
    return { text: reply, sessionId: sid };
  };

  const svc = new WikiService(undefined, undefined, undefined, mockCliRunner);
  const wiki = await svc.create({ name: '中文恢复错误测试' });
  const sel = { engine: 'antigravity-cli' as const, model: 'neon-medium' };

  await svc.chat({ wikiId: wiki.id, prompt: '第一轮问题', modelSelection: sel });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].resumeSessionId, undefined);

  // Turn 2: fails resume with Chinese message + isResumeError=true -> falls back cleanly to cold start cli-cn-2
  const afterTurn2 = await svc.chat({ wikiId: wiki.id, prompt: '第二轮追问', modelSelection: sel });
  assert.equal(calls.length, 3);
  assert.equal(calls[1].resumeSessionId, 'cli-cn-1');
  assert.equal(calls[2].resumeSessionId, undefined);
  assert.match(calls[2].prompt, /此前对话脉络/);
  const storeAfter2 = await loadWikiChatStore(wiki.id);
  assert.equal(storeAfter2.sessions[0].cliSession?.sessionId, 'cli-cn-2');
  assert.match(afterTurn2!.chatMessages![3].text, /cli-cn-2/);

  // Turn 3: resumes the newly persisted cli-cn-2 cleanly without failing again
  await svc.chat({ wikiId: wiki.id, prompt: '第三轮追问', modelSelection: sel });
  assert.equal(calls.length, 4);
  assert.equal(calls[3].resumeSessionId, 'cli-cn-2');
});

test('P2-4: search_wiki strictly separates wiki and conflict kinds in tool output and citations', async () => {
  const toolOutputs: Array<Record<string, unknown>> = [];
  let turn = 0;
  const runner: WikiChatTurnRunner = async (_sys, messages, _tools, options) => {
    turn += 1;
    // Turn 1: request ONLY conflict kind
    if (turn === 1) {
      return {
        text: '',
        thinking: '',
        toolCalls: [{ id: 'c1', name: 'search_wiki', args: { query: '并发指标', kinds: ['conflict'] } }],
      };
    }
    if (turn === 2) {
      const toolMsg = messages[messages.length - 1];
      if (toolMsg.role === 'tool' && toolMsg.results[0]) {
        toolOutputs.push(toolMsg.results[0].output as Record<string, unknown>);
      }
      const reply = '冲突核查完毕。';
      options.onTextDelta?.(reply);
      return { text: reply, thinking: '', toolCalls: [] };
    }
    // Turn 3 (second chat): request ONLY wiki kind
    if (turn === 3) {
      return {
        text: '',
        thinking: '',
        toolCalls: [{ id: 'c2', name: 'search_wiki', args: { query: '并发指标', kinds: ['wiki'] } }],
      };
    }
    const toolMsg = messages[messages.length - 1];
    if (toolMsg.role === 'tool' && toolMsg.results[0]) {
      toolOutputs.push(toolMsg.results[0].output as Record<string, unknown>);
    }
    const reply = '脉络核查完毕。';
    options.onTextDelta?.(reply);
    return { text: reply, thinking: '', toolCalls: [] };
  };

  const svc = new WikiService(undefined, runner);
  const wiki = await svc.create({ name: '检索类型隔离测试' });
  await svc.updatePage(wiki.id, 'facts-and-metrics', '# 核心数据\n- 并发指标实测 5000 QPS。');
  const loaded = (await loadWiki(wiki.id))!;
  const conflict: WikiConflictItem = {
    id: 'conf-qps-1',
    pageSlug: 'facts-and-metrics',
    topic: '并发指标口径差异',
    existingSource: '旧版白皮书',
    existingClaim: '并发指标为 3000 QPS',
    incomingSource: '2026 压测报告',
    incomingClaim: '并发指标提升至 5000 QPS',
    createdAt: new Date().toISOString(),
  };
  loaded.conflicts = [conflict];
  await saveWikiDetail(loaded);

  // Chat 1: kinds=['conflict'] -> MUST return conflicts ONLY and zero wiki pages or page citations
  const res1 = await svc.chat({ wikiId: wiki.id, prompt: '只看并发指标冲突' });
  assert.equal(toolOutputs.length, 1);
  assert.deepEqual(toolOutputs[0].pages, []);
  assert.equal((toolOutputs[0].conflicts as unknown[]).length, 1);
  const reply1 = res1!.chatMessages![1];
  assert.ok((reply1.citations ?? []).length > 0);
  assert.ok((reply1.citations ?? []).every((c) => c.kind === 'conflict'));

  // Chat 2: kinds=['wiki'] -> MUST return wiki pages ONLY and zero conflicts or conflict citations
  const res2 = await svc.chat({ wikiId: wiki.id, prompt: '只看并发指标脉络' });
  assert.equal(toolOutputs.length, 2);
  assert.equal((toolOutputs[1].pages as unknown[]).length, 1);
  assert.deepEqual(toolOutputs[1].conflicts, []);
  const reply2 = res2!.chatMessages![3];
  assert.ok((reply2.citations ?? []).length > 0);
  assert.ok((reply2.citations ?? []).every((c) => c.kind === 'page'));
});
