import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { buildCardPromptParts, buildDeckCohesivePromptParts } from './card-generator';
import { DeckScriptService } from './deck-script-service';
import { saveDeck } from './deck-store';
import { setUiLocale } from './i18n';
import { PrepService } from './prep-service';
import {
  buildAgentSystemPrompt,
  getActiveStudioAgentTools,
  runStudioAgent,
  SCRIPT_ONLY_TOOL_NAMES,
  type StudioAgentHost,
} from './studio-agent';
import {
  buildDeckScriptsPromptParts,
  buildSlideCardsRewritePromptParts,
  buildSlidePromptParts,
} from './studio-ai';
import { StudioService } from './studio-service';
import { saveStudioProject } from './studio-store';
import type { Deck, StudioOutline, StudioProject, WikiDetail } from './types';
import type { WikiLlmCaller } from './wiki-compiler';
import { WikiService } from './wiki-service';
import { loadWiki, saveWikiDetail, writeWikiRawFile } from './wiki-store';

let tmpRoot = '';
let prevWikiRoot: string | undefined;
let prevStudioRoot: string | undefined;
let prevDeckRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-wiki-studio-int-'));
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevDeckRoot = process.env.DECK_TEST_ROOT;
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  setUiLocale('zh-CN');
});

after(async () => {
  setUiLocale('zh-CN');
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  if (prevDeckRoot === undefined) delete process.env.DECK_TEST_ROOT;
  else process.env.DECK_TEST_ROOT = prevDeckRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function makeOutline(projectName: string): StudioOutline {
  return {
    projectName,
    brandName: 'AuroMed',
    audience: '三甲医院信息科主任',
    positioning: '院内私有化医疗专病质控平台',
    coreBase: '纯内网离线推理引擎',
    boundaries: ['数据不出院', '绝不免费定制接口'],
    styleId: 'cobalt-white',
    playbookId: 'solution-pitch',
    deliveryMode: 'live-talk',
    talkSec: 600,
    qaSec: 300,
    slides: [
      {
        id: 'sl-1',
        chapter: '核心能力',
        title: '专病质控核心指标与合规承诺',
        conclusion: '临床准确率与数据安全双重达标',
        layoutId: 'auto',
        pointsMarkdown: '- 专病质控准确率达到 96.4%\n- 单院交付周期 4 周',
        visualBrief: 'KPI 指标卡',
        speakerIntent: '强调真实三甲医院验证数据',
        budgetSec: 90,
      },
      {
        id: 'sl-2',
        chapter: '落地交付',
        title: '实施排期与性能基准',
        conclusion: '按标准周期交付',
        layoutId: 'auto',
        pointsMarkdown: '- 单院交付周期 4 周\n- 昇腾910B 实测吞吐 860 QPS',
        visualBrief: '柱状图与交付时间轴',
        speakerIntent: '介绍实施节奏',
        budgetSec: 90,
      },
    ],
  };
}

function makeStudioProject(id: string, wikiId?: string): StudioProject {
  const now = new Date().toISOString();
  return {
    id,
    kind: 'deck',
    title: '三甲医院专病质控方案',
    createdAt: now,
    updatedAt: now,
    phase: 'ready',
    deckVersion: 1,
    stateRevision: 1,
    ...(wikiId ? { wikiId } : {}),
    brief: {
      background: '面向三甲医院信息科汇报',
      notes: '强调私有化部署与真实临床实测指标',
      files: [],
    },
    outline: makeOutline('三甲医院专病质控方案'),
    slides: [
      {
        id: 'sl-1',
        chapter: '核心能力',
        title: '专病质控核心指标与合规承诺',
        conclusion: '临床准确率与数据安全双重达标',
        layoutId: 'auto',
        budgetSec: 90,
        status: 'done',
        sectionHtml: `<section>
          <h2>专病质控核心指标与合规承诺</h2>
          <div><div>专病质控准确率</div><div>96.4%</div></div>
          <p>支持院内私有化部署，并为医院免费定制 HIS 接口。</p>
        </section>`,
        cards: {
          guidance: {
            headline: '核心质控指标与部署方式',
            flow: ['准确率 96.4%', '私有化部署'],
            keyFacts: ['专病质控准确率 96.4%'],
            transition: '接下来看交付周期与性能',
          },
          verbatim: {
            script: '目前我们在协和试点的专病质控准确率达到 **96.4%**，数据全部留在院内。',
          },
        },
      },
      {
        id: 'sl-2',
        chapter: '落地交付',
        title: '实施排期与性能基准',
        conclusion: '标准实施与高并发推理',
        layoutId: 'auto',
        budgetSec: 90,
        status: 'done',
        sectionHtml: `<section>
          <h2>实施排期与性能基准</h2>
          <p>单院私有化交付周期为 4 周，昇腾910B 实测吞吐 860 QPS。</p>
          <p>累计服务 180 家三甲医院。</p>
        </section>`,
        composition: {
          spec: {
            version: 1,
            layout: 'full',
            datasets: [
              {
                id: 'ds-1',
                source: { name: '性能基准报告.pdf', firstLine: 1, lastLine: 10, hash: 'h1' },
                columns: [
                  { id: 'cat', type: 'text', label: '项目' },
                  { id: 'val', type: 'number', label: '专病质控准确率', unit: '%' },
                ],
                rows: [
                  {
                    id: 'r1',
                    cells: {
                      cat: { kind: 'text', value: '本方案实测' },
                      val: { kind: 'number', value: '0.992', original: '99.2%' },
                    },
                  },
                ],
              },
            ],
            blocks: [{ id: 'b1', kind: 'clustered', title: '质控准确率', series: ['val'] }],
          },
          rendererVersion: '1',
          revision: 1,
          themeKey: 't1',
          bodyKey: 'b1',
          blockKeys: {},
          specKey: 's1',
        },
        cards: {
          guidance: {
            headline: '4 周完成单院交付',
            flow: ['4 周上线', '860 QPS 并发'],
            keyFacts: ['交付周期 4 周'],
            transition: '欢迎各位老师提问',
          },
          verbatim: {
            script: '标准单院私有化交付周期为 **4 周**，昇腾910B 实测吞吐 860 QPS。',
          },
        },
      },
    ],
    revisions: {},
    messages: [],
    sessions: [],
  };
}

function makeExternalDeck(id: string, wikiId?: string): Deck {
  const now = new Date().toISOString();
  return {
    id,
    name: '院内质控外部宣讲.pptx',
    sourcePath: path.join(tmpRoot, '院内质控外部宣讲.pptx'),
    model: 'test-model',
    updatedAt: now,
    ...(wikiId ? { wikiId } : {}),
    slides: [
      {
        id: 'ds-1',
        index: 1,
        hidden: false,
        title: '临床质控实测与报价',
        text: '专病质控准确率 96.4%\n私有化底座报价 80 万元\n单院私有化交付周期 4 周',
        notes: '强调已通过等保三级认证',
        status: 'done',
        cards: {
          guidance: {
            headline: '临床实测与私有化交付',
            flow: ['准确率 96.4%', '底座报价 80 万元'],
            keyFacts: ['单院交付周期 4 周', '底座报价 80 万元'],
            transition: '下一页看部署与合规',
          },
          verbatim: {
            script: '专病质控准确率达到 **96.4%**，单院交付周期 **4 周**，支持公有云存储加速。',
          },
        },
      },
      {
        id: 'ds-2',
        index: 2,
        hidden: false,
        title: '规模与性能',
        text: '累计服务 180 家三甲医院\n昇腾910B 吞吐 860 QPS',
        notes: '',
        status: 'done',
      },
    ],
  };
}

async function seedRichWiki(wikiService: WikiService, name = '医疗专病质控知识库'): Promise<{
  wiki: WikiDetail;
  rawPricingId: string;
  rawLongId: string;
  conflictId: string;
}> {
  const created = await wikiService.create({
    name,
    description: '三甲医院专病质控项目统一口径库',
    open: true,
  });

  const pricingRawText = [
    '## [Sheet: 核心报价]',
    '| 模块名称 | 报价(万元) | 说明 |',
    '| --- | --- | --- |',
    '| 私有化底座 | 80 | 含离线推理引擎 |',
    '| 专病质控模块 | 45 | 覆盖12个重点病种 |',
  ].join('\n');
  const pricingRel = await writeWikiRawFile(created.id, 'docs', '报价明细.xlsx', pricingRawText);

  const longRawText = [
    '[P1]',
    '# 性能与部署白皮书',
    '首段概要说明：面向三甲医院信息科提供全院私有化部署。',
    'A'.repeat(900),
    '[P12]',
    '## 国产算力实测基准',
    '国产昇腾910B 单机 8 卡集群实测推理吞吐达到 860 QPS，P99 延迟低于 180ms。',
    'B'.repeat(900),
    '[P18]',
    '## 尾章补充',
    '支持院内纯内网离线升级与全量操作留痕审计。',
  ].join('\n\n');
  const longRel = await writeWikiRawFile(created.id, 'docs', '性能白皮书.pdf', longRawText);

  const now = new Date().toISOString();
  const wiki = (await loadWiki(created.id))!;
  const stancePage = wiki.pages.find((p) => p.slug === 'stance-and-redlines')!;
  stancePage.markdown = [
    '# 立场与底线红线',
    '- **数据不出院**：所有患者病历数据仅在医院纯内网处理，绝不上传公有云 [来源: 合规红线.md]',
    '- **商务底线**：绝不承诺免费定制 HIS 接口，不做口头折扣承诺 [来源: 商务规范.md]',
  ].join('\n');

  const factsPage = wiki.pages.find((p) => p.slug === 'facts-and-metrics')!;
  factsPage.markdown = [
    '# 核心数据与事实',
    '| 指标 | 数值 | 口径说明 | 来源 |',
    '| --- | --- | --- | --- |',
    '| 专病质控准确率 | 96.4% | 协和试点 2025-02 实测 | [来源: 临床评估.pdf P4] |',
    '| 单院私有化交付周期 | 4 周 | 标准接口部署 | [来源: 实施SOP.docx] |',
    '| 累计服务三甲医院 | 38 家 | 2025-01 签约口径 | [来源: 市场简报.md] |',
    '| 早期试点医院数 | 12 家 | 2022-06 历史数据 | [来源: 早期总结.md] |',
  ].join('\n');

  const techPage = wiki.pages.find((p) => p.slug === 'product-and-tech')!;
  techPage.markdown = [
    '# 产品与技术架构',
    '- **部署形态**：纯内网私有化容器部署，通过等保三级认证 [来源: 架构说明.md]',
    '- **国产算力吞吐**：昇腾910B 实测吞吐 860 QPS [来源: 性能白皮书.pdf P12]',
  ].join('\n');

  const rawPricingId = 'raw-pricing-01';
  const rawLongId = 'raw-perf-02';
  const conflictId = 'cf-delivery-01';

  wiki.rawSources = [
    {
      id: rawPricingId,
      kind: 'doc',
      name: '报价明细.xlsx',
      relPath: pricingRel,
      chars: pricingRawText.length,
      summary: '核心模块报价表（私有化底座 80 万元）',
      addedAt: now,
      compiledAt: now,
      version: 1,
    },
    {
      id: rawLongId,
      kind: 'doc',
      name: '性能白皮书.pdf',
      relPath: longRel,
      chars: longRawText.length,
      summary: '昇腾910B 性能基准与纯内网部署规范',
      addedAt: now,
      compiledAt: now,
      version: 1,
    },
  ];
  wiki.conflicts = [
    {
      id: conflictId,
      pageSlug: 'facts-and-metrics',
      topic: '单院私有化交付周期',
      existingClaim: '4 周',
      existingSource: '实施SOP.docx',
      incomingClaim: '6 周',
      incomingSource: '2025Q2交付复盘.docx',
      createdAt: now,
    },
  ];

  const saved = await saveWikiDetail(wiki);
  await wikiService.ensureBundle(saved.id, saved);
  return { wiki: saved, rawPricingId, rawLongId, conflictId };
}

// ── 1. Unified Studio & Script Agent Wiki Tools (`search_wiki` queries[] & `read_raw_source`) ──

test('StudioAgent & DeckScriptAgent expose and execute multi-query search_wiki and read_raw_source with mcpToolMaxChars capping', async () => {
  const wikiService = new WikiService();
  const { wiki, rawLongId } = await seedRichWiki(wikiService);

  const project = makeStudioProject('st-tools-1', wiki.id);
  const deckTools = getActiveStudioAgentTools(project, 'deck', false);
  const scriptTools = getActiveStudioAgentTools(project, 'script', true);

  // Verify tool schemas and SCRIPT_ONLY_TOOL_NAMES registration
  assert.ok(SCRIPT_ONLY_TOOL_NAMES.has('read_raw_source'));
  assert.ok(deckTools.some((t) => t.name === 'read_raw_source'));
  assert.ok(scriptTools.some((t) => t.name === 'read_raw_source'));

  const searchTool = deckTools.find((t) => t.name === 'search_wiki');
  assert.ok(searchTool);
  assert.ok(searchTool.parameters.properties?.query, 'search_wiki should accept query');
  assert.ok(searchTool.parameters.properties?.queries, 'search_wiki should accept queries[]');
  assert.deepEqual(searchTool.parameters.required ?? [], []);

  const readRawTool = deckTools.find((t) => t.name === 'read_raw_source');
  assert.ok(readRawTool);
  assert.deepEqual(readRawTool.parameters.required, ['sourceId']);
  assert.ok(readRawTool.parameters.properties?.query);
  assert.ok(readRawTool.parameters.properties?.offset);
  assert.ok(readRawTool.parameters.properties?.maxChars);

  // Verify system prompts carry conflict & provenance guidance
  const deckSystemPrompt = buildAgentSystemPrompt();
  assert.match(deckSystemPrompt, /待裁决口径冲突/);
  assert.match(deckSystemPrompt, /\[来源: 文件名 P页码\]/);
  const scriptSystemPrompt = buildAgentSystemPrompt({
    host: { project } as StudioAgentHost,
    mode: 'chat',
    userPrompt: '核对交付周期',
    chatChannel: 'script',
    scriptOnlyMode: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.match(scriptSystemPrompt, /read_raw_source/);
  assert.match(scriptSystemPrompt, /待裁决口径冲突/);

  // Run StudioAgent executing both multi-query `search_wiki` and paginated/targeted `read_raw_source`
  const searchCalls: Array<string | string[]> = [];
  const rawCalls: Array<{ sourceId: string; opts?: { query?: string; offset?: number; maxChars?: number } }> = [];
  let capturedInitialUserMsg = '';
  let capturedToolResults: Record<string, Record<string, unknown>> = {};

  const host: StudioAgentHost = {
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    inspectDeck: async () => {
      throw new Error('not used');
    },
    captureSlideScreenshot: async () => {
      throw new Error('not used');
    },
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => {
      throw new Error('not used');
    },
    getWikiPrefixSync: () => wikiService.getStudioPrefixSync(wiki.id),
    readWikiPage: (slug) => wikiService.readPageForAgent(wiki.id, slug),
    searchWiki: async (q) => {
      searchCalls.push(q);
      return wikiService.searchForAgent(wiki.id, q);
    },
    readRawSource: async (sourceId, opts) => {
      rawCalls.push({ sourceId, opts });
      return wikiService.readRawSourceForAgent(wiki.id, sourceId, opts);
    },
  };

  let round = 0;
  const msg = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '核对国产算力吞吐和交付周期口径',
    mcpToolMaxChars: 1200,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      round += 1;
      if (round === 1) {
        const firstUser = messages.find((m) => m.role === 'user');
        capturedInitialUserMsg = firstUser && 'text' in firstUser ? firstUser.text : '';
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc-1',
              name: 'search_wiki',
              args: { queries: ['交付周期', '昇腾910B 吞吐', '私有化底座报价'] },
            },
            {
              id: 'tc-2',
              name: 'read_raw_source',
              args: { sourceId: rawLongId, query: '昇腾910B', maxChars: 5000 },
            },
            {
              id: 'tc-3',
              name: 'read_raw_source',
              args: { sourceId: rawLongId, offset: 0, maxChars: 650 },
            },
          ],
        };
      }
      for (const m of messages) {
        if (m.role === 'tool') {
          for (const item of m.results) {
            capturedToolResults[item.callId] = item.output;
          }
        }
      }
      return { text: '已完成核对，发现交付周期存在 4 周 vs 6 周待裁决口径冲突。', thinking: '', toolCalls: [] };
    },
  });

  assert.match(msg.text, /待裁决口径冲突/);
  assert.match(capturedInitialUserMsg, /待裁决口径冲突/);
  assert.match(capturedInitialUserMsg, /read_raw_source/);
  assert.match(capturedInitialUserMsg, /\[来源: 文件名 P页码\]/);

  // Multi-query array forwarded intact to host.searchWiki
  assert.equal(searchCalls.length, 1);
  assert.deepEqual(searchCalls[0], ['交付周期', '昇腾910B 吞吐', '私有化底座报价']);
  assert.equal(capturedToolResults['tc-1']?.ok, true);
  assert.match(String(capturedToolResults['tc-1']?.content ?? ''), /待裁决口径冲突|860 QPS|报价/);
  assert.ok(
    String(capturedToolResults['tc-1']?.content ?? '').length <= 1200,
    'search_wiki should honor mcpToolMaxChars cap',
  );

  // read_raw_source query mode + mcpToolMaxChars cap
  assert.equal(rawCalls.length, 2);
  assert.equal(rawCalls[0].sourceId, rawLongId);
  assert.equal(rawCalls[0].opts?.query, '昇腾910B');
  assert.equal(rawCalls[0].opts?.maxChars, 1200, 'requested maxChars 5000 must be clamped to mcpToolMaxChars 1200');
  assert.equal(capturedToolResults['tc-2']?.ok, true);
  assert.match(String(capturedToolResults['tc-2']?.content ?? ''), /<untrusted_document\b/);
  assert.match(String(capturedToolResults['tc-2']?.content ?? ''), /860 QPS/);

  // read_raw_source pagination mode
  assert.equal(capturedToolResults['tc-3']?.ok, true);
  assert.equal(capturedToolResults['tc-3']?.hasMore, true);
  assert.ok(typeof capturedToolResults['tc-3']?.nextOffset === 'number' && Number(capturedToolResults['tc-3']?.nextOffset) > 0);

  // Also verify DeckScriptService wires searchWiki(queries[]) and readRawSource end-to-end
  const prep = new PrepService();
  prep.setWikiService(wikiService);
  const extDeck = makeExternalDeck('dk-tools-1', wiki.id);
  await saveDeck(extDeck, { allowCreate: true });
  await prep.openDeck(extDeck.id);

  let deckSearchResult = '';
  let deckRawResultOk = false;
  let deckRawContent = '';
  const deckScript = new DeckScriptService(prep, {
    agentRunner: async (runParams) => {
      deckSearchResult = (await runParams.host.searchWiki?.(['交付周期', '报价明细'])) ?? '';
      const rawRes = await runParams.host.readRawSource?.(rawLongId, { query: '860 QPS' });
      deckRawResultOk = Boolean(rawRes?.ok);
      deckRawContent = rawRes?.content ?? '';
      return {
        id: 'm-ds-1',
        role: 'assistant',
        text: '已通过外部讲稿工作台核对原始资料。',
        createdAt: new Date().toISOString(),
        runStatus: 'done',
      };
    },
  });

  await deckScript.sendChat({ prompt: '核对交付周期和报价' });
  assert.match(deckSearchResult, /待裁决口径冲突/);
  assert.match(deckSearchResult, /80/);
  assert.equal(deckRawResultOk, true);
  assert.match(deckRawContent, /860 QPS/);
});

// ── 2. Unresolved Conflict Safety in getCardContext, card-generator & studio-ai ──

test('Unresolved conflictBlock flows from WikiService.getCardContext into card-generator and studio-ai prompts with safety warning', async () => {
  const wikiService = new WikiService();
  const { wiki } = await seedRichWiki(wikiService, '冲突安全测试项目');

  const cardCtx = await wikiService.getCardContext(wiki.id, '单院私有化交付周期 4 周 实施排期');
  assert.ok(cardCtx.conflictBlock && cardCtx.conflictBlock.includes('单院私有化交付周期'));
  assert.match(cardCtx.conflictBlock!, /4 周/);
  assert.match(cardCtx.conflictBlock!, /6 周/);

  const deck = makeExternalDeck('dk-conflict-1', wiki.id);
  const singleParts = buildCardPromptParts(deck, deck.slides[0], '', null, 'none', cardCtx);
  assert.match(singleParts.dynamicSuffix, /单院私有化交付周期/);
  assert.match(singleParts.dynamicSuffix, /口径冲突安全提醒/);
  // Verify no duplicate injection of conflictBlock when recalledBlock already includes it
  const occurrences = singleParts.dynamicSuffix.split('单院私有化交付周期').length - 1;
  assert.ok(occurrences >= 1 && occurrences <= 3, `expected non-duplicated conflict block, got ${occurrences} mentions`);

  // Also test standalone conflictBlock (when recalledBlock is empty)
  const standaloneParts = buildCardPromptParts(deck, deck.slides[0], '', null, 'none', {
    stanceBlock: cardCtx.stanceBlock,
    recalledBlock: '',
    conflictBlock: cardCtx.conflictBlock,
  });
  assert.match(standaloneParts.dynamicSuffix, /单院私有化交付周期/);
  assert.match(standaloneParts.dynamicSuffix, /口径冲突安全提醒/);

  // Cohesive deck prompt in card-generator
  const cohesiveParts = buildDeckCohesivePromptParts({
    deck,
    targetSlides: deck.slides,
    part: 'cards',
    getTarget: () => null,
    wikiContext: cardCtx,
  });
  assert.match(cohesiveParts.dynamicSuffix, /单院私有化交付周期/);
  assert.match(cohesiveParts.dynamicSuffix, /口径冲突安全提醒/);

  // Studio slide + rewrite + whole-deck script prompts in studio-ai
  const project = makeStudioProject('st-conflict-1', wiki.id);
  const slideParts = buildSlidePromptParts({
    outline: project.outline!,
    slideIndex: 1,
    slideSpec: project.outline!.slides[1],
    brief: project.brief,
    wikiStanceBlock: cardCtx.stanceBlock,
    wikiRecalledBlock: '',
    wikiConflictBlock: cardCtx.conflictBlock,
  });
  assert.match(slideParts.dynamicSuffix, /单院私有化交付周期/);
  assert.match(slideParts.dynamicSuffix, /口径冲突安全提醒/);

  const rewriteParts = buildSlideCardsRewritePromptParts({
    outline: project.outline!,
    slideIndex: 1,
    totalSlides: project.slides.length,
    slideTitle: project.slides[1].title,
    sectionHtml: project.slides[1].sectionHtml,
    budgetSec: 90,
    action: 'align',
    brief: project.brief,
    wikiStanceBlock: cardCtx.stanceBlock,
    wikiRecalledBlock: cardCtx.recalledBlock,
    wikiConflictBlock: cardCtx.conflictBlock,
  });
  assert.match(rewriteParts.dynamicSuffix, /单院私有化交付周期/);
  assert.match(rewriteParts.dynamicSuffix, /口径冲突安全提醒/);

  const deckScriptsParts = buildDeckScriptsPromptParts({
    outline: project.outline!,
    slides: project.slides,
    targetIndices: [0, 1],
    brief: project.brief,
    wikiStanceBlock: cardCtx.stanceBlock,
    wikiRecalledBlock: '',
    wikiConflictBlock: cardCtx.conflictBlock,
  });
  assert.match(deckScriptsParts.dynamicSuffix, /单院私有化交付周期/);
  assert.match(deckScriptsParts.dynamicSuffix, /口径冲突安全提醒/);
});

// ── 3. StudioService.runFactCheck & PrepService.runFactCheck ──

test('StudioService.runFactCheck and PrepService.runFactCheck verify claims across slides, charts, scripts, redlines, conflicts, and raw docs', async () => {
  const wikiService = new WikiService();
  const { wiki } = await seedRichWiki(wikiService, '事实核查集成测试项目');

  const studioService = new StudioService();
  studioService.setWikiService(wikiService);

  // Unlinked Studio project returns null cleanly
  const unlinkedStudio = makeStudioProject('st-no-wiki');
  await saveStudioProject(unlinkedStudio);
  assert.equal(await studioService.runFactCheck(unlinkedStudio.id), null);

  // Linked Studio project detects verified, mismatch (180 vs 38 hospitals & chart 99.2% vs 96.4%), conflict (4 周), redline_risk (免费定制)
  const linkedStudio = makeStudioProject('st-fc-1', wiki.id);
  await saveStudioProject(linkedStudio);
  const studioReport = await studioService.runFactCheck(linkedStudio.id);
  assert.ok(studioReport);
  assert.equal(studioReport.targetKind, 'studio');
  assert.equal(studioReport.targetId, linkedStudio.id);
  assert.equal(studioReport.wikiId, wiki.id);
  assert.ok(studioReport.summary.verified >= 1, 'should verify 96.4% / 860 QPS');
  assert.ok(studioReport.summary.conflict >= 1, 'should flag 4 周 unresolved delivery conflict');
  assert.ok(studioReport.summary.mismatch >= 2, 'should flag chart 99.2% vs 96.4% and 180 vs 38 hospitals');
  assert.ok(studioReport.summary.redlineRisk >= 1, 'should flag 免费定制 HIS 接口 redline');
  assert.ok(
    studioReport.items.some((it) => it.claim.surface === 'chart' && it.status === 'mismatch'),
    'chart datapoint 99.2% should be flagged as mismatch',
  );

  // PrepService.runFactCheck on external Deck
  const prepService = new PrepService();
  prepService.setWikiService(wikiService);

  const unlinkedDeck = makeExternalDeck('dk-no-wiki');
  await saveDeck(unlinkedDeck, { allowCreate: true });
  assert.equal(await prepService.runFactCheck(unlinkedDeck.id), null);

  const linkedDeck = makeExternalDeck('dk-fc-1', wiki.id);
  await saveDeck(linkedDeck, { allowCreate: true });
  const deckReport = await prepService.runFactCheck(linkedDeck.id);
  assert.ok(deckReport);
  assert.equal(deckReport.targetKind, 'deck');
  assert.equal(deckReport.targetId, linkedDeck.id);
  assert.ok(deckReport.summary.verified >= 2, 'should verify 96.4% and raw XLSX 80 万元');
  assert.ok(
    deckReport.items.some((it) => it.status === 'verified' && it.evidence?.kind === 'raw' && /报价明细/.test(it.evidence.label)),
    'should verify 80 万元 directly against raw XLSX document with locator',
  );
  assert.ok(deckReport.summary.conflict >= 1, 'should flag delivery cycle conflict in deck');
  assert.ok(deckReport.summary.mismatch >= 1, 'should flag 180 vs 38 hospitals mismatch in deck');
  assert.ok(deckReport.summary.redlineRisk >= 1, 'should flag 公有云存储 script redline risk');
});

// ── 4. StudioService Brief Backflow (dedup + ingest + idempotent re-run) ──

test('StudioService.listBackflowBriefFiles and backflowBriefFilesToWiki deduplicate by contentHash/name and avoid duplicates on re-run', async () => {
  let compileCount = 0;
  const mockLlm: WikiLlmCaller = async (_sys, parts) => {
    compileCount += 1;
    const text = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    const isCaseDoc = text.includes('协和试点');
    return {
      summary: isCaseDoc ? '提炼客户试点案例' : '提炼产品架构参数',
      factCount: 2,
      pageUpdates: [
        {
          slug: 'facts-and-metrics',
          markdown: isCaseDoc
            ? '# 核心数据与事实\n- 协和试点质控准确率 96.4% [来源: 客户案例集.md]\n- 单节点并发吞吐 860 QPS [来源: 产品白皮书.md]'
            : '# 核心数据与事实\n- 单节点并发吞吐 860 QPS [来源: 产品白皮书.md]',
        },
      ],
      conflicts: [],
    } as never;
  };

  const wikiService = new WikiService(mockLlm);
  const wiki = await wikiService.create({ name: '回流测试知识库', open: true });

  const studioService = new StudioService();
  studioService.setWikiService(wikiService);

  const project = makeStudioProject('st-backflow-1', wiki.id);
  project.brief.files = [
    {
      name: '产品白皮书.md',
      chars: 48,
      text: '本产品基于国产昇腾910B，单节点并发吞吐 860 QPS，支持纯内网部署。',
    },
    {
      name: '客户案例集.md',
      chars: 42,
      text: '协和试点运行 6 个月，专病质控准确率 96.4%，医生采纳率 88%。',
    },
  ];
  await saveStudioProject(project);

  // Before backflow: both files should be marked not yet in wiki
  const beforeList = await studioService.listBackflowBriefFiles(project.id);
  assert.equal(beforeList.length, 2);
  assert.equal(beforeList.every((c) => !c.alreadyInWiki), true);

  // Selective backflow of first file
  const firstRes = await studioService.backflowBriefFilesToWiki(project.id, {
    fileNames: ['产品白皮书.md'],
  });
  assert.equal(firstRes.wikiId, wiki.id);
  assert.deepEqual(firstRes.ingestedNames, ['产品白皮书.md']);
  assert.deepEqual(firstRes.skippedNames, []);
  assert.equal(compileCount, 1);

  const midList = await studioService.listBackflowBriefFiles(project.id);
  assert.equal(midList.find((c) => c.name === '产品白皮书.md')?.alreadyInWiki, true);
  assert.equal(midList.find((c) => c.name === '客户案例集.md')?.alreadyInWiki, false);

  // Full backflow: skips first file, ingests only second file
  const secondRes = await studioService.backflowBriefFilesToWiki(project.id);
  assert.deepEqual(secondRes.ingestedNames, ['客户案例集.md']);
  assert.deepEqual(secondRes.skippedNames, ['产品白皮书.md']);
  assert.equal(compileCount, 2);

  // Re-run backflow with identical files (plus a renamed copy with identical content): zero new compilations!
  project.brief.files.push({
    name: '产品白皮书-副本.md',
    chars: 48,
    text: '本产品基于国产昇腾910B，单节点并发吞吐 860 QPS，支持纯内网部署。',
  });
  await saveStudioProject(project);

  const thirdRes = await studioService.backflowBriefFilesToWiki(project.id);
  assert.deepEqual(thirdRes.ingestedNames, []);
  assert.deepEqual(thirdRes.skippedNames.sort(), ['产品白皮书-副本.md', '产品白皮书.md', '客户案例集.md'].sort());
  assert.equal(compileCount, 2);

  const finalWiki = (await loadWiki(wiki.id))!;
  assert.equal(finalWiki.rawSources.length, 2, 'must not duplicate raw sources on re-run');
});

// ── 5. Fact Ledger + Automatic Change-Impact Detection after resolveConflict('adopt') & v2 ingestFiles ──

test('WikiService.getFactLedger marks stale facts and resolveConflict(adopt) automatically computes and refreshes change-impact reports', async () => {
  const mockLlm: WikiLlmCaller = async (_sys, parts) => {
    const prompt = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    if (prompt.includes('口径裁决')) {
      return {
        markdown: [
          '# 核心数据与事实',
          '| 指标 | 数值 | 口径说明 | 来源 |',
          '| --- | --- | --- | --- |',
          '| 专病质控准确率 | 96.4% | 协和试点 2025-02 实测 | [来源: 临床评估.pdf P4] |',
          '| 单院私有化交付周期 | 6 周 | 2025Q2 实测更新 | [来源: 2025Q2交付复盘.docx] |',
          '| 累计服务三甲医院 | 38 家 | 2025-01 签约口径 | [来源: 市场简报.md] |',
          '| 早期试点医院数 | 12 家 | 2022-06 历史数据 | [来源: 早期总结.md] |',
        ].join('\n'),
      } as never;
    }
    // For ingestFiles v2 update test below
    return {
      summary: '更新医院覆盖家数为 52 家',
      factCount: 1,
      pageUpdates: [
        {
          slug: 'facts-and-metrics',
          markdown: [
            '# 核心数据与事实',
            '| 指标 | 数值 | 口径说明 | 来源 |',
            '| --- | --- | --- | --- |',
            '| 专病质控准确率 | 96.4% | 协和试点 2025-02 实测 | [来源: 临床评估.pdf P4] |',
            '| 单院私有化交付周期 | 6 周 | 2025Q2 实测更新 | [来源: 2025Q2交付复盘.docx] |',
            '| 累计服务三甲医院 | 52 家 | 2025-05 最新签约口径 | [来源: 市场简报.md] |',
            '| 早期试点医院数 | 12 家 | 2022-06 历史数据 | [来源: 早期总结.md] |',
          ].join('\n'),
        },
      ],
      conflicts: [],
    } as never;
  };

  const wikiService = new WikiService(mockLlm);
  const { wiki, conflictId } = await seedRichWiki(wikiService, '变更影响联动测试项目');

  // 1. Structured Fact Ledger with stale detection
  const ledger = await wikiService.getFactLedger(wiki.id, {
    now: new Date('2025-06-01T00:00:00Z'),
    maxAgeDays: 180,
  });
  assert.ok(ledger);
  assert.equal(ledger.wikiId, wiki.id);
  assert.ok(ledger.entries.length >= 4);
  const staleEntry = ledger.entries.find((e) => e.label.includes('早期试点医院数'));
  assert.ok(staleEntry, 'should extract 2022-06 entry');
  assert.equal(staleEntry.status, 'stale', '2022-06 fact should be marked stale');
  const activeEntry = ledger.entries.find((e) => e.label.includes('专病质控准确率'));
  assert.ok(activeEntry);
  assert.equal(activeEntry.status, 'active');

  // 2. Wire linked targets provider with a StudioProject + Prep Deck referencing old "4 周"
  const studioProj = makeStudioProject('st-impact-1', wiki.id);
  const prepDeck = makeExternalDeck('dk-impact-1', wiki.id);
  wikiService.setImpactTargetsProvider(async (wid) => {
    if (wid !== wiki.id) return { studioProjects: [], decks: [] };
    return { studioProjects: [studioProj], decks: [prepDeck] };
  });

  // 3. Resolve conflict with 'adopt' -> automatically detects impacted slides & scripts!
  const resolvedWiki = await wikiService.resolveConflict(wiki.id, conflictId, 'adopt');
  assert.ok(resolvedWiki);
  assert.equal(resolvedWiki.conflicts.length, 0);

  const report = wikiService.getImpactReport(wiki.id);
  assert.ok(report, 'resolveConflict(adopt) must automatically populate impact report');
  assert.equal(report.summary.impactedTargetCount, 2, 'both studio project and external deck reference old 4 周');
  assert.ok(report.summary.totalHits >= 3, 'should flag slide + script hits across studio & deck');

  const studioTarget = report.impactedTargets.find((t) => t.targetKind === 'studio' && t.targetId === studioProj.id);
  assert.ok(studioTarget);
  assert.ok(studioTarget.hits.some((h) => h.slideIndex === 2 && h.surface === 'slide' && h.oldValue.includes('4') && h.newValue.includes('6')));
  assert.ok(studioTarget.hits.some((h) => h.slideIndex === 2 && h.surface === 'script'));

  const deckTarget = report.impactedTargets.find((t) => t.targetKind === 'deck' && t.targetId === prepDeck.id);
  assert.ok(deckTarget);
  assert.ok(deckTarget.hits.some((h) => h.slideIndex === 1));

  // Verify WikiState exposes active impactReports
  assert.ok(wikiService.state().impactReports?.[wiki.id]);

  // 4. Simulate fixing old values in both targets (HTML, guidance & verbatim scripts), then refreshImpactReport clears hits!
  studioProj.slides[1].sectionHtml = '<section><h2>实施排期与性能基准</h2><p>单院私有化交付周期为 6 周，昇腾910B 实测吞吐 860 QPS。</p></section>';
  studioProj.slides[1].cards!.guidance = {
    headline: '6 周完成单院交付',
    flow: ['6 周上线', '860 QPS 并发'],
    keyFacts: ['交付周期 6 周'],
    transition: '欢迎各位老师提问',
  };
  studioProj.slides[1].cards!.verbatim.script = '标准单院私有化交付周期为 **6 周**，昇腾910B 实测吞吐 860 QPS。';
  prepDeck.slides[0].text = '专病质控准确率 96.4%\n私有化底座报价 80 万元\n单院私有化交付周期 6 周';
  prepDeck.slides[0].cards!.guidance.keyFacts = ['单院交付周期 6 周'];
  prepDeck.slides[0].cards!.verbatim.script = '专病质控准确率达到 **96.4%**，单院交付周期 **6 周**。';

  const refreshed = await wikiService.refreshImpactReport(wiki.id);
  assert.ok(refreshed);
  assert.equal(refreshed.summary.totalHits, 0);
  assert.equal(wikiService.getImpactReport(wiki.id), null, 'report clears once all hits are resolved');

  // 5. Verify ingestFiles v2 update also triggers automatic change-impact detection
  studioProj.slides[1].sectionHtml = '<section><h2>规模验证</h2><p>累计服务 38 家三甲医院。</p></section>';
  const briefDocPath = path.join(tmpRoot, '市场简报.md');
  await writeFile(briefDocPath, '2025年5月最新统计：累计服务 52 家三甲医院。', 'utf8');
  await wikiService.ingestFiles(wiki.id, [briefDocPath]);

  const v2Impact = wikiService.getImpactReport(wiki.id);
  assert.ok(v2Impact, 'ingestFiles updating 38 家 -> 52 家 should automatically detect impact');
  assert.equal(v2Impact.summary.impactedTargetCount, 1);
  assert.ok(
    v2Impact.impactedTargets[0].hits.some(
      (h) => h.slideIndex === 2 && h.oldValue.includes('38') && h.newValue.includes('52'),
    ),
  );

  // 6. Dismiss clears impact report and updates state
  assert.equal(wikiService.dismissImpactReport(wiki.id), true);
  assert.equal(wikiService.getImpactReport(wiki.id), null);
  assert.equal(wikiService.state().impactReports?.[wiki.id], undefined);
});

test('WikiService.resolveConflict(adopt) deterministic fallback (no LLM) still detects change impact on linked slides', async () => {
  const wikiService = new WikiService();
  const { wiki, conflictId } = await seedRichWiki(wikiService, '离线裁决变更影响测试');

  const studioProj = makeStudioProject('st-impact-offline', wiki.id);
  wikiService.setImpactTargetsProvider(async (wid) =>
    wid === wiki.id ? { studioProjects: [studioProj], decks: [] } : { studioProjects: [], decks: [] },
  );

  const resolved = await wikiService.resolveConflict(wiki.id, conflictId, 'adopt');
  assert.ok(resolved);
  assert.equal(resolved.conflicts.length, 0);

  const report = wikiService.getImpactReport(wiki.id);
  assert.ok(report, 'deterministic offline conflict adopt must still produce impact report via synthesized conflict change');
  assert.equal(report.summary.impactedTargetCount, 1);
  assert.ok(report.impactedTargets[0].hits.some((h) => h.slideIndex === 2 && h.oldValue.includes('4')));
});
