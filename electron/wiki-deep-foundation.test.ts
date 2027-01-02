import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import type { Part } from './llm';
import { formatWikiSnapshotForLlm } from './meeting-processor';
import {
  indexPassages,
  splitPassagesWithLocators,
  topPassagesMultiQuery,
  topPassagesScored,
} from './recall';
import type { WikiDetail, WikiRawSource } from './types';
import {
  buildStaticPrefix,
  runWikiChatTurn,
  type WikiChatTurnRunner,
} from './wiki-chat-agent';
import {
  applyConflictResolution,
  compileSourceIntoWiki,
  extractSourceCitations,
  splitDocumentForMapCompile,
  type WikiLlmCaller,
} from './wiki-compiler';
import { WikiService } from './wiki-service';
import {
  buildStudioPrefixFromDetail,
  buildWikiRecallBundle,
  createWiki,
  extractSourceCitationsFromMarkdown,
  hydrateWikiRecallRawIndex,
  loadWiki,
  purgeSourceCitationsFromMarkdown,
  saveWikiDetail,
  searchWikiUnified,
  STANCE_SOFT_LIMIT_CHARS,
  wikiDir,
  wikiRawIndexPath,
  writeWikiRawFile,
} from './wiki-store';

let tmpRoot = '';
let prevWikiRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-wiki-deep-'));
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  process.env.WIKI_TEST_ROOT = tmpRoot;
});

after(async () => {
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── 1. Multi-Query RRF BM25, Filler Downweighting & Contextual Chunking ──────

test('recall.ts: topPassagesMultiQuery fuses synonym queries via RRF and downweights Chinese filler bigrams', () => {
  const passages = [
    {
      source: 'filler-doc',
      text: '我们认为，可以这样处理，需要进一步讨论，通过多方协作，相关事项目前进展正常，已经安排妥当，这个与那个以及或者其他常规说明。',
    },
    {
      source: 'domain-deploy',
      text: '单院私有化交付周期为 4 周，支持纯内网离线容器化部署。',
      locator: 'P12',
    },
    {
      source: 'domain-perf',
      text: '国产昇腾910B 集群实测推理吞吐达到 860 QPS，P99 延迟低于 180ms。',
      locator: 'P18',
    },
    {
      source: 'domain-both',
      text: '单院私有化上线排期 4 周内完成，同时在国产昇腾910B 一体机上实测吞吐 860 QPS。',
      locator: 'P22',
    },
  ];
  const idx = indexPassages(passages);

  // Filler downweighting: domain term beats multiple filler bigrams (我们/可以/需要/通过/相关/目前/已经)
  const single = topPassagesScored(idx, '我们 可以 需要 通过 相关 目前 已经 昇腾910B 吞吐', 4);
  assert.ok(single.length >= 2);
  assert.notEqual(single[0].passage.source, 'filler-doc');
  assert.match(single[0].passage.text, /昇腾910B/);

  // Multi-query RRF: passage matching BOTH synonym/decomposed queries outranks single-query passages
  const fused = topPassagesMultiQuery(
    idx,
    ['私有化 4 周', '昇腾910B 860 QPS', '  私有化   4 周  '], // includes duplicate whitespace query
    4,
  );
  assert.equal(fused[0].passage.source, 'domain-both');
  assert.equal(fused[0].passage.locator, 'P22');
  assert.ok(fused[0].score > fused[1].score, 'multi-query RRF hit should strictly outrank single-query hits');
  assert.deepEqual(topPassagesMultiQuery(idx, ['', '   '], 4), []);
});

test('recall.ts: splitPassagesWithLocators preserves [P12], ## [Sheet: ...], headings, and intact/header-repeated tables', () => {
  const sampleDoc = [
    '[P1]',
    '# 执行摘要',
    '本项目面向三甲医院信息科提供全院私有化 AI 平台。',
    '',
    '[P12]',
    '## 安全与合规',
    'A'.repeat(380) + '。',
    'B'.repeat(380) + '。',
    '',
    '## [Sheet: 核心报价]',
    '| 模块名称 | 报价(万元) | 交付周期 |',
    '| --- | --- | --- |',
    '| 私有化底座 | 80 | 2周 |',
    '| 专病质控模块 | 45 | 2周 |',
    '| 院内微调引擎 | 35 | 1周 |',
  ].join('\n');

  const chunks = splitPassagesWithLocators(sampleDoc, { size: 420, sourceLabel: '总方案.pdf' });
  assert.ok(chunks.length >= 4);

  // Page 1 chunk
  assert.equal(chunks[0].locator, 'P1');
  assert.equal(chunks[0].heading, '执行摘要');
  assert.ok(chunks[0].text.startsWith('[总方案.pdf · P1 · 执行摘要]\n'));

  // Multi-chunk Page 12 preserves P12 locator on every continuation chunk
  const p12Chunks = chunks.filter((c) => c.locator === 'P12');
  assert.ok(p12Chunks.length >= 2, 'long P12 section should split while keeping locator=P12 on every chunk');
  for (const c of p12Chunks) {
    assert.equal(c.heading, '安全与合规');
    assert.ok(c.text.includes('P12'));
  }

  // Excel Sheet chunk keeps Markdown table intact with locator `Sheet: 核心报价`
  const sheetChunk = chunks.find((c) => c.locator === 'Sheet: 核心报价');
  assert.ok(sheetChunk);
  assert.equal(sheetChunk.heading, '核心报价');
  assert.ok(sheetChunk.text.includes('| 私有化底座 | 80 | 2周 |'));
  assert.ok(sheetChunk.text.includes('| 院内微调引擎 | 35 | 1周 |'));

  // Large Markdown table (>1600 chars) splits on row boundaries and repeats header + separator row on every chunk
  const manyRows = Array.from(
    { length: 45 },
    (_, i) => `| 医院案例_${String(i + 1).padStart(2, '0')} | 吞吐_${500 + i}QPS | 通过等保三级与密评验收测试记录详情描述 |`,
  );
  const bigTableDoc = ['## [Sheet: 客户清单]', '| 医院名称 | 实测吞吐 | 验收备注 |', '| --- | --- | --- |', ...manyRows].join('\n');
  const tableChunks = splitPassagesWithLocators(bigTableDoc, { size: 500, sourceLabel: '台账.xlsx' });
  assert.ok(tableChunks.length >= 2, 'giant table should split across multiple chunks');
  for (const tc of tableChunks) {
    assert.equal(tc.locator, 'Sheet: 客户清单');
    assert.ok(tc.text.includes('| 医院名称 | 实测吞吐 | 验收备注 |'), 'header row must repeat on every table chunk');
    assert.ok(tc.text.includes('| --- | --- | --- |'), 'separator row must repeat on every table chunk');
  }
});

// ── 2. Persistent Full-Coverage Raw Index (>24 files, >24k chars) ────────────

test('wiki-store: persistent raw index (.index-v1.json) covers >24 files and >24k chars with locators and reuses cache', async () => {
  const wiki = await createWiki({ name: '全量持久化索引项目' });
  const rawSources: WikiRawSource[] = [];

  // Create 30 raw sources (exceeding old 24-file cap!)
  for (let i = 1; i <= 30; i++) {
    let body = `[P1]\n第 ${i} 份普通项目参考资料，记录常规会议安排与例行进度汇报。`;
    if (i === 29) {
      // File #29 (>24th!) with >40,000 chars and a unique needle buried around char 36,000 under [P42]
      const filler = '常规背景描述与历史沿革记录，不涉及具体核心性能参数。'.repeat(1500);
      body = `[P1]\n${filler}\n\n[P42]\n核心深埋证据：ZEPHYR_9900 量子冷备引擎在断网 72 小时后恢复 RTO 小于 4.5 秒。\n\n[P43]\n尾声总结。`;
    } else if (i === 30) {
      body = '## [Sheet: 维保报价]\n| 服务档位 | 年费 | 响应SLA |\n| --- | --- | --- |\n| 铂金驻场版 | 18.8万元 | 15分钟响应 |';
    }
    const relPath = await writeWikiRawFile(wiki.id, 'docs', `doc-${String(i).padStart(2, '0')}.md`, body);
    rawSources.push({
      id: `raw-idx-${String(i).padStart(2, '0')}`,
      kind: 'doc',
      name: `doc-${String(i).padStart(2, '0')}.md`,
      relPath,
      chars: body.length,
      summary: `参考文档 ${i}`,
      addedAt: `2026-01-${String(Math.min(28, i)).padStart(2, '0')}T00:00:00.000Z`,
      compiledAt: '2026-02-01T00:00:00.000Z',
    });
  }
  wiki.rawSources = rawSources;
  const saved = await saveWikiDetail(wiki);

  const bundle = buildWikiRecallBundle(saved);
  await hydrateWikiRecallRawIndex(bundle, saved);

  // Persistent index file exists on disk with all 30 sources
  const indexFile = wikiRawIndexPath(saved.id);
  assert.equal(existsSync(indexFile), true, 'raw/.index-v1.json must be written atomically');
  const parsedDisk = JSON.parse(await readFile(indexFile, 'utf8')) as {
    version: number;
    sources: Record<string, unknown>;
  };
  assert.equal(parsedDisk.version, 1);
  assert.equal(Object.keys(parsedDisk.sources).length, 30);

  // Multi-query search finds the fact buried at ~36k chars in file #29 WITH locator P42
  const hit29 = searchWikiUnified(bundle, saved, ['ZEPHYR_9900 RTO', '断网 72 小时恢复'], {
    wiki: false,
    raw: true,
    qa: false,
  });
  assert.ok(hit29.rawExcerpts.some((r) => r.sourceId === 'raw-idx-29' && r.content.includes('4.5 秒')));
  const rawHit29 = hit29.hits.find((h) => h.kind === 'raw' && h.id === 'raw-idx-29');
  assert.equal(rawHit29?.locator, 'P42');

  // Search also finds Sheet locator in file #30
  const hit30 = searchWikiUnified(bundle, saved, '铂金驻场版 18.8万元', { wiki: false, raw: true, qa: false });
  const rawHit30 = hit30.hits.find((h) => h.kind === 'raw' && h.id === 'raw-idx-30');
  assert.equal(rawHit30?.locator, 'Sheet: 维保报价');

  // Cache reuse verification: overwrite file #1 on disk without changing metadata -> fresh bundle reuses .index-v1.json
  const file1Abs = path.join(wikiDir(saved.id), rawSources[0].relPath);
  await writeFile(file1Abs, 'UNEXPECTED_REINDEX_SENTINEL_XYZ', 'utf8');
  const freshBundle = buildWikiRecallBundle(saved);
  await hydrateWikiRecallRawIndex(freshBundle, saved);
  const sentinelSearch = searchWikiUnified(freshBundle, saved, 'UNEXPECTED_REINDEX_SENTINEL_XYZ', {
    wiki: false,
    raw: true,
    qa: false,
  });
  assert.equal(sentinelSearch.rawExcerpts.length, 0, 'unchanged source key must reuse persisted index without re-reading disk');
});

// ── 3. Two-Stage Map-Reduce Long-Document Compilation (>18k / >28k chars) ────

test('wiki-compiler: >18k long document runs 2-stage Map-Reduce preserving middle-of-doc facts & locator citations', async () => {
  const wiki = await createWiki({ name: '长文档MapReduce项目' });

  // Construct a ~42,000-char document with critical middle-of-doc fact at [P15] (~21,000 chars in)
  const headText = `[P1]\n# 项目总览\n` + '这是项目开篇背景与行业现状介绍，说明医院数字化建设背景。'.repeat(700);
  const middleText = `\n\n[P15]\n## 核心临床实测指标\n在华西医院 6 个月真实双盲对照测试中，肺结节检出敏感度达到 98.7%，假阳性率降低 42%，单例推理耗时 0.8 秒。\n\n`;
  const tailText = `[P30]\n# 商务与售后\n` + '标准维保周期三年，提供远程与现场联合技术支持保障方案。'.repeat(700);
  const fullDoc = `${headText}${middleText}${tailText}`;
  assert.ok(fullDoc.length > 35_000, `expected >35k doc, got ${fullDoc.length}`);

  const splitPreview = splitDocumentForMapCompile(fullDoc);
  assert.ok(splitPreview.chunks.length >= 3, 'should split into >=3 chunks');
  assert.equal(splitPreview.truncated, false);
  assert.ok(
    splitPreview.chunks.some((c) => c.text.includes('98.7%') && c.text.includes('P15')),
    'middle-of-document [P15] fact must survive chunking',
  );

  let mapCalls = 0;
  let reduceCalls = 0;
  let reduceSawMiddleFact = false;

  const mockLlm: WikiLlmCaller = async <T>(_sys: string, parts: Part[], schema: object) => {
    const prompt = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    const props = (schema as { properties?: Record<string, unknown> })?.properties;
    if (props?.items) {
      mapCalls += 1;
      if (prompt.includes('98.7%')) {
        return {
          chunkSummary: '华西医院 6 个月双盲实测临床指标',
          items: [
            {
              targetSlug: 'facts-and-metrics',
              locator: 'P15',
              claim: '华西医院 6 个月双盲对照实测肺结节检出敏感度 98.7%，假阳性率降 42%，单次推理 0.8 秒',
              quote: '肺结节检出敏感度达到 98.7%，假阳性率降低 42%，单例推理耗时 0.8 秒',
            },
          ],
        } as T;
      }
      return {
        chunkSummary: '常规背景与售后说明',
        items: [],
      } as T;
    }

    reduceCalls += 1;
    if (prompt.includes('98.7%') && prompt.includes('[P15]')) {
      reduceSawMiddleFact = true;
    }
    return {
      summary: '通过 Map-Reduce 完整提炼长文档中段临床指标',
      factCount: 1,
      pageUpdates: [
        {
          slug: 'facts-and-metrics',
          markdown:
            '# 核心数据与事实\n\n- **肺结节检出敏感度**：华西医院 6 个月双盲实测 98.7%，假阳性率降 42%，单次推理 0.8 秒 [来源: 临床白皮书.pdf P15]\n',
        },
      ],
      conflicts: [],
    } as T;
  };

  const res = await compileSourceIntoWiki(wiki, '临床白皮书.pdf', fullDoc, mockLlm);
  assert.ok(mapCalls >= 3, `expected >=3 Map calls, got ${mapCalls}`);
  assert.equal(reduceCalls, 1, 'expected exactly 1 Reduce call');
  assert.equal(reduceSawMiddleFact, true, 'Reduce stage must receive middle-of-document [P15] fact');
  assert.equal(res.truncated, undefined);
  assert.ok((res.mapChunks ?? 0) >= 3);

  const factsMd = wiki.pages.find((p) => p.slug === 'facts-and-metrics')!.markdown;
  assert.match(factsMd, /98\.7%/);
  assert.match(factsMd, /\[来源: 临床白皮书\.pdf P15\]/);

  // Citation normalization: `[来源: 临床白皮书.pdf P15]` and `[来源: 报价.xlsx · Sheet: 报价]` normalize to base filenames
  const cites = extractSourceCitations(
    '- A [来源: 临床白皮书.pdf P15]\n- B [来源: 报价.xlsx · Sheet: 报价]\n- C [Source: Spec.docx · P3-P5]',
  );
  assert.deepEqual([...cites].sort(), ['spec.docx', '临床白皮书.pdf', '报价.xlsx'].sort());

  // Subsequent compile that drops `P15` suffix (keeping `[来源: 临床白皮书.pdf]`) passes citation retention cleanly!
  const followUpRes = await compileSourceIntoWiki(
    wiki,
    '补充.md',
    '补充吞吐指标 500 QPS',
    async <T>() =>
      ({
        summary: '补充指标',
        factCount: 1,
        pageUpdates: [
          {
            slug: 'facts-and-metrics',
            markdown:
              '# 核心数据与事实\n\n- **肺结节检出敏感度**：华西医院 6 个月双盲实测 98.7%，假阳性率降 42%，单次推理 0.8 秒 [来源: 临床白皮书.pdf]\n- **并发吞吐**：500 QPS [来源: 补充.md]\n',
          },
        ],
        conflicts: [],
      }) as T,
  );
  assert.deepEqual(followUpRes.updatedSlugs, ['facts-and-metrics']);
  assert.equal(followUpRes.mapChunks, undefined, 'short doc <=18k must stay on single-pass fast path');
});

// ── 4. Stance Soft Limit (NO Silent Truncation) ──────────────────────────────

test('stance-and-redlines: never silently truncates >4500 chars on save, compile, or conflict adopt, and surfaces soft warning', async () => {
  const svc = new WikiService();
  const notices: Array<{ kind: string; text: string }> = [];
  svc.on('notice', (n: { kind: string; text: string }) => notices.push(n));

  const created = await svc.create({ name: '红线不截断测试' });
  const tailRedline = '- **终极底线红线**：任何情况下严禁免费开放核心推理引擎源码与私有权重 [来源: 法务红线.pdf]';
  const longStance = `# 立场与底线红线\n\n${'- 商务与安全核心红线条款详细约束说明，覆盖全部招投标与现场承诺边界 [来源: 法务红线.pdf]\n'.repeat(100)}\n${tailRedline}`;
  assert.ok(longStance.length > STANCE_SOFT_LIMIT_CHARS, 'test stance must exceed 4500 soft limit');

  // 1. Manual save via WikiService.updatePage preserves 100% of tail redline + sets stanceOverLimit + emits warning
  const afterEdit = await svc.updatePage(created.id, 'stance-and-redlines', longStance);
  assert.ok(afterEdit);
  const savedStance = afterEdit.pages.find((p) => p.slug === 'stance-and-redlines')!.markdown;
  assert.equal(savedStance, longStance, 'saveWikiDetail must NEVER chop tail of stance-and-redlines');
  assert.equal(afterEdit.stanceOverLimit, true);
  assert.ok(notices.some((n) => n.kind === 'warning' && n.text.includes('4500')));

  const summaries = await svc.refreshList();
  const summary = summaries.find((s) => s.id === created.id);
  assert.equal(summary?.stanceOverLimit, true);
  assert.equal(summary?.stanceChars, longStance.trim().length);

  // 2. Compile onto >4500 stance preserves full content & returns non-destructive warning
  const reloaded = (await loadWiki(created.id))!;
  const newRedline = '- **新增合规红线**：审计日志须保留不少于 180 天 [来源: 合规补充.md]';
  const compileRes = await compileSourceIntoWiki(reloaded, '合规补充.md', '审计日志留存 180 天', async <T>() => ({
    summary: '补充合规红线',
    factCount: 1,
    pageUpdates: [{ slug: 'stance-and-redlines', markdown: `${longStance}\n${newRedline}` }],
    conflicts: [],
  }) as T);
  assert.equal(compileRes.stanceOverLimit, true);
  assert.ok((compileRes.warnings?.length ?? 0) > 0);
  const compiledStance = reloaded.pages.find((p) => p.slug === 'stance-and-redlines')!.markdown;
  assert.ok(compiledStance.includes(tailRedline));
  assert.ok(compiledStance.includes(newRedline));

  // 3. Conflict adoption on >4500 stance also lands intact without throwing or truncating
  reloaded.conflicts.push({
    id: 'cf-stance-long',
    pageSlug: 'stance-and-redlines',
    topic: '最低折扣授权',
    existingClaim: '最低 8 折',
    existingSource: '旧口径',
    incomingClaim: '战略客户经审批可至 7.5 折',
    incomingSource: '2026 商务授权.pdf',
    createdAt: new Date().toISOString(),
  });
  const resolved = await applyConflictResolution(reloaded, 'cf-stance-long', 'adopt');
  assert.ok(resolved);
  assert.equal(reloaded.conflicts.length, 0);
  assert.ok(reloaded.pages.find((p) => p.slug === 'stance-and-redlines')!.markdown.includes('7.5 折'));
  assert.ok(reloaded.pages.find((p) => p.slug === 'stance-and-redlines')!.markdown.includes(tailRedline));
});

// ── 5. Page History Snapshots & Undoable Restore (Retention 15 + Manual Edit) ─

test('WikiService: manual edits record bounded 15 snapshots and restorePageSnapshot is itself undoable', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '快照恢复测试项目' });

  // Perform 18 manual edits -> first edit overwrites placeholder (no snapshot), next 17 create snapshots -> bounded to 15!
  for (let i = 1; i <= 18; i++) {
    await svc.updatePage(wiki.id, 'product-and-tech', `# 产品与技术架构\n\n- 第 ${i} 版架构说明：核心模块 V${i}`);
  }

  const snaps = await svc.listPageSnapshots(wiki.id, 'product-and-tech');
  assert.equal(snaps.length, 15, 'retention default must be 15 snapshots per slug');
  assert.equal(snaps[0].reason, 'manual');
  assert.match(snaps[0].preview, /第 17 版架构说明/); // newest snapshot is v17 (captured right before saving v18)
  assert.match(snaps[14].preview, /第 3 版架构说明/); // oldest retained is v3

  // Security guard: path traversal snapshotId is rejected cleanly
  assert.equal(await svc.readPageSnapshot(wiki.id, 'product-and-tech', '../wiki.json'), null);

  // Read & restore an older snapshot (v10)
  const v10Snap = snaps.find((s) => s.preview.includes('第 10 版架构说明'));
  assert.ok(v10Snap);
  const readBack = await svc.readPageSnapshot(wiki.id, 'product-and-tech', v10Snap.id);
  assert.match(readBack?.markdown ?? '', /核心模块 V10/);

  const afterRestore = await svc.restorePageSnapshot(wiki.id, 'product-and-tech', v10Snap.id);
  assert.ok(afterRestore);
  assert.match(afterRestore.pages.find((p) => p.slug === 'product-and-tech')!.markdown, /核心模块 V10/);

  // Restore itself saved a `before-restore` snapshot of v18 so restore is undoable!
  const snapsAfterRestore = await svc.listPageSnapshots(wiki.id, 'product-and-tech');
  assert.equal(snapsAfterRestore[0].reason, 'before-restore');
  assert.match(snapsAfterRestore[0].preview, /第 18 版架构说明/);

  // Undo the restore back to v18
  const undone = await svc.restorePageSnapshot(wiki.id, 'product-and-tech', snapsAfterRestore[0].id);
  assert.match(undone?.pages.find((p) => p.slug === 'product-and-tech')!.markdown ?? '', /核心模块 V18/);
});

// ── 6. Source Versioning / Same-Name Update ──────────────────────────────────

test('WikiService.ingestFiles: skips identical contentHash, updates same-name v2 in place with diff context, and supports duplicate mode', async () => {
  let compileCalls = 0;
  let capturedV2Prompt = '';
  const mockLlm: WikiLlmCaller = async <T>(_sys: string, parts: Part[]) => {
    compileCalls += 1;
    const prompt = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    if (compileCalls === 2) capturedV2Prompt = prompt;
    const isV2 = prompt.includes('4 周');
    return {
      summary: isV2 ? '更新交付周期为 4 周' : '初次导入交付周期 6 周',
      factCount: 1,
      pageUpdates: [
        {
          slug: 'facts-and-metrics',
          markdown: isV2
            ? '# 核心数据与事实\n\n- **单院交付周期**：敏捷交付 4 周上线 [来源: 实施SOP.md]\n'
            : '# 核心数据与事实\n\n- **单院交付周期**：标准交付 6 周上线 [来源: 实施SOP.md]\n',
        },
      ],
      conflicts: [],
    } as T;
  };

  const svc = new WikiService(mockLlm);
  const wiki = await svc.create({ name: '版本更新测试' });
  const docPath = path.join(tmpRoot, '实施SOP.md');
  await writeFile(docPath, '标准交付周期：6 周完成全流程部署与培训。', 'utf8');

  // 1. Initial ingest -> v1
  const afterV1 = await svc.ingestFiles(wiki.id, [docPath]);
  assert.ok(afterV1);
  assert.equal(afterV1.rawSources.length, 1);
  const v1Source = afterV1.rawSources[0];
  assert.equal(v1Source.version, 1);
  assert.ok(v1Source.contentHash && v1Source.contentHash.length === 64);
  assert.ok(v1Source.sourcePathHash && v1Source.sourcePathHash.length === 64);
  assert.equal(compileCalls, 1);
  const v1RawAbs = path.join(wikiDir(wiki.id), v1Source.relPath);
  assert.equal(existsSync(v1RawAbs), true);

  // 2. Identical re-ingest (default mode='auto') -> skipped without calling LLM!
  const afterSame = await svc.ingestFiles(wiki.id, [docPath]);
  assert.equal(compileCalls, 1, 'identical contentHash must skip duplicate compilation');
  assert.equal(afterSame?.rawSources.length, 1);
  assert.equal(afterSame?.rawSources[0].version, 1);

  // 3. Updated content -> updates in-place to v2, keeps stable sourceId, removes old raw file, passes diff context
  await writeFile(docPath, '最新敏捷交付周期：4 周完成全流程部署与培训。', 'utf8');
  const afterV2 = await svc.ingestFiles(wiki.id, [docPath]);
  assert.ok(afterV2);
  assert.equal(compileCalls, 2);
  assert.equal(afterV2.rawSources.length, 1, 'in-place update must not pile up duplicate rawSources');
  assert.equal(afterV2.rawSources[0].id, v1Source.id, 'in-place update keeps stable sourceId');
  assert.equal(afterV2.rawSources[0].version, 2);
  assert.notEqual(afterV2.rawSources[0].contentHash, v1Source.contentHash);
  assert.equal(existsSync(v1RawAbs), false, 'old raw file must be cleaned up on in-place replace');
  assert.match(capturedV2Prompt, /同名资料版本更新参考/);
  assert.match(capturedV2Prompt, /6 周/);

  // 4. Explicit mode='duplicate' -> creates a separate entry
  const afterDup = await svc.ingestFiles(wiki.id, [docPath], { mode: 'duplicate' });
  assert.equal(afterDup?.rawSources.length, 2);
  assert.equal(compileCalls, 3);
});

// ── 7. Clean Fact Purge on Raw Source Delete & countSourceCitations ──────────

test('WikiService: countSourceCitations and deleteRawSource({ purgeFacts: true }) cleanly purge sole facts, preserve multi-source facts, drop conflicts, and snapshot first', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '删除连带清理测试' });

  const relOld = await writeWikiRawFile(wiki.id, 'docs', '旧标书.pdf', '旧标书正文内容');
  const relKeep = await writeWikiRawFile(wiki.id, 'docs', '架构白皮书.pdf', '白皮书正文内容');

  const loaded = (await loadWiki(wiki.id))!;
  loaded.rawSources = [
    {
      id: 'raw-old-1',
      kind: 'doc',
      name: '旧标书.pdf',
      relPath: relOld,
      chars: 20,
      summary: '旧版标书',
      addedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'raw-keep-1',
      kind: 'doc',
      name: '架构白皮书.pdf',
      relPath: relKeep,
      chars: 20,
      summary: '白皮书',
      addedAt: '2026-01-02T00:00:00.000Z',
    },
  ];
  loaded.pages.find((p) => p.slug === 'facts-and-metrics')!.markdown = [
    '# 核心数据与事实',
    '',
    '- **旧版交付周期**：8 周上线 [来源: 旧标书.pdf P5]',
    '- **院内私有化安全**：100% 数据不出院区 [来源: 旧标书.pdf P8、架构白皮书.pdf P2]',
    '- **系统并发吞吐**：实测 900 QPS [来源: 架构白皮书.pdf P9]',
    '',
    '| 指标 | 数值 | 来源 |',
    '| --- | --- | --- |',
    '| 旧版价格 | 150万 | [来源: 旧标书.pdf · Sheet: 报价] |',
    '| 质保年限 | 3年 | [来源: 架构白皮书.pdf] |',
  ].join('\n');
  loaded.conflicts = [
    {
      id: 'cf-from-old',
      pageSlug: 'facts-and-metrics',
      topic: '交付周期',
      existingClaim: '4 周',
      existingSource: '架构白皮书.pdf',
      incomingClaim: '8 周',
      incomingSource: '旧标书.pdf',
      createdAt: '2026-01-03T00:00:00.000Z',
    },
    {
      id: 'cf-other',
      pageSlug: 'facts-and-metrics',
      topic: '并发指标',
      existingClaim: '900 QPS',
      existingSource: '架构白皮书.pdf',
      incomingClaim: '1200 QPS',
      incomingSource: '新压测.pdf',
      createdAt: '2026-01-04T00:00:00.000Z',
    },
  ];
  await saveWikiDetail(loaded);

  // Count citations before deleting
  const count = await svc.countSourceCitations(wiki.id, 'raw-old-1');
  assert.equal(count.sourceName, '旧标书.pdf');
  assert.equal(count.totalCitations, 3);
  assert.equal(count.removableLines, 2); // 1 sole bullet + 1 sole table row
  assert.equal(count.sharedLines, 1); // multi-source bullet
  assert.equal(count.conflictCount, 1);
  assert.equal(count.byPage[0]?.slug, 'facts-and-metrics');

  // Delete with purgeFacts: true
  const detailed = await svc.deleteRawSourceDetailed(wiki.id, 'raw-old-1', { purgeFacts: true });
  assert.ok(detailed.wiki);
  assert.equal(detailed.removedFactLines, 2);
  assert.equal(detailed.updatedCitationLines, 1);
  assert.equal(detailed.removedConflicts, 1);
  assert.deepEqual(detailed.affectedSlugs, ['facts-and-metrics']);

  const factsMd = detailed.wiki.pages.find((p) => p.slug === 'facts-and-metrics')!.markdown;
  assert.doesNotMatch(factsMd, /8 周上线/, 'sole-source bullet must be removed');
  assert.doesNotMatch(factsMd, /150万/, 'sole-source table row must be removed');
  assert.match(factsMd, /100% 数据不出院区.*\[来源: 架构白皮书\.pdf P2\]/, 'multi-source fact must stay with only remaining source');
  assert.doesNotMatch(factsMd, /旧标书\.pdf/, 'deleted source tag must be completely gone');
  assert.match(factsMd, /实测 900 QPS/, 'unrelated facts must remain untouched');
  assert.match(factsMd, /质保年限/, 'unrelated table row must remain untouched');

  // Only conflict from deleted source was dropped; unrelated conflict survives
  assert.deepEqual(
    detailed.wiki.conflicts.map((c) => c.id),
    ['cf-other'],
  );

  // Pre-purge snapshot exists so purge is undoable
  const snaps = await svc.listPageSnapshots(wiki.id, 'facts-and-metrics');
  assert.ok(snaps.length >= 1);
  assert.match(snaps[0].reason ?? '', /^purge:/);
  assert.equal(existsSync(path.join(wikiDir(wiki.id), relOld)), false);
});

test('wiki-store: pipe-delimited & escaped locator citations never split into fake sources, and empty tables prune cleanly on purge', () => {
  // 1. Pipe-delimited locators & escaped table-cell pipes parse to base source names only
  const cites = extractSourceCitationsFromMarkdown(
    [
      '- **吞吐**：6400 TPS [来源: 架构白皮书.pdf | P18]',
      '- **报价**：120万 [来源: 报价表.xlsx | Sheet: 报价与交付]',
      '- **分季报价**：Q1/Q2 阶梯价 [来源: 报价表.xlsx | Sheet: Q1/Q2 报价]',
      '| SLA | 99.95% | [Source: sop.pdf \\| P12] |',
      '- **多源混合**：非定位管道仍拆分 [来源: 补充说明 | 招标书]',
    ].join('\n'),
  );
  assert.deepEqual(
    [...cites].sort(),
    ['sop.pdf', '补充说明', '报价表.xlsx', '招标书', '架构白皮书.pdf'].sort(),
  );

  // 2. Purging pipe-delimited single-source citations deletes the lines cleanly (zero orphan `[来源: P18]`)
  //    and preserves multi-source lines with remaining source intact
  const mdWithPipes = [
    '# 核心数据与事实',
    '',
    '- **吞吐**：6400 TPS [来源: 架构白皮书.pdf | P18]',
    '- **多源事实**：纯内网运行 [来源: 架构白皮书.pdf | P18、合规手册.pdf | P3]',
    '- **独立事实**：等保三级 [来源: 合规手册.pdf]',
  ].join('\n');
  const purgedPipes = purgeSourceCitationsFromMarkdown(mdWithPipes, '架构白皮书.pdf', '核心数据与事实');
  assert.equal(purgedPipes.removedLines, 1);
  assert.equal(purgedPipes.updatedLines, 1);
  assert.doesNotMatch(purgedPipes.markdown, /6400 TPS/);
  assert.doesNotMatch(purgedPipes.markdown, /\[来源:\s*P18\]/);
  assert.match(purgedPipes.markdown, /纯内网运行.*\[来源: 合规手册\.pdf · P3\]/);
  assert.match(purgedPipes.markdown, /等保三级/);

  // 3. Purging ALL data rows of a Markdown table (including escaped `\|` table pipes) prunes the orphan empty table header+separator
  const mdTableOnly = [
    '# 核心数据与事实',
    '',
    '- **保留要点**：国产化适配 [来源: 合规手册.pdf]',
    '',
    '## sop.pdf',
    '| 指标 | 数值 | 来源 |',
    '| --- | --- | --- |',
    '| SLA | 99.95% | [Source: sop.pdf \\| P12] |',
    '| 交付 | 4周 | [来源: sop.pdf | Sheet: 交付与验收] |',
  ].join('\n');
  const purgedTable = purgeSourceCitationsFromMarkdown(mdTableOnly, 'sop.pdf', '核心数据与事实');
  assert.equal(purgedTable.removedLines, 2);
  assert.doesNotMatch(purgedTable.markdown, /\|\s*指标\s*\|/, 'orphan empty table header must be pruned');
  assert.doesNotMatch(purgedTable.markdown, /\|\s*---\s*\|/, 'orphan empty table separator must be pruned');
  assert.doesNotMatch(purgedTable.markdown, /## sop\.pdf/, 'orphan heading above emptied table must be pruned');
  assert.match(purgedTable.markdown, /国产化适配/);
});

// ── 8. Unified Studio/Script APIs & Multi-Query Chat Tool ────────────────────

test('WikiService & wiki-chat-agent: searchForAgent (RRF + raw + conflicts), readRawSourceForAgent, getCardContext, buildStudioPrefixFromDetail, and search_wiki queries[]', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '统一检索与冲突暴露项目' });

  const rawBody = [
    '[P1]',
    '前言：介绍项目背景。',
    '',
    '[P7]',
    '## 专病影像合规条款',
    '所有 DICOM 影像在本地 GPU 节点脱敏处理，支持国密 SM4 静态加密。',
    '额外补充说明：' + '详细部署参数与网络隔离策略描述。'.repeat(200),
    '',
    '[P9]',
    '## 价格与授权',
    '按院区并发数阶梯授权，不含定制接口改造费用。',
  ].join('\n');
  const relRaw = await writeWikiRawFile(wiki.id, 'docs', '安全架构手册.pdf', rawBody);

  const loaded = (await loadWiki(wiki.id))!;
  loaded.pages.find((p) => p.slug === 'stance-and-redlines')!.markdown =
    '# 立场与底线红线\n\n- 严禁现场承诺免费定制 HIS 接口 [来源: 安全架构手册.pdf P9]';
  loaded.pages.find((p) => p.slug === 'facts-and-metrics')!.markdown =
    '# 核心数据与事实\n\n- **单院交付周期**：6 周上线 [来源: 旧方案.pdf]';
  loaded.rawSources = [
    {
      id: 'raw-sec-01',
      kind: 'doc',
      name: '安全架构手册.pdf',
      relPath: relRaw,
      chars: rawBody.length,
      summary: '安全合规与加密架构',
      addedAt: '2026-03-01T00:00:00.000Z',
      compiledAt: '2026-03-01T00:00:00.000Z',
      version: 2,
    },
  ];
  loaded.conflicts = [
    {
      id: 'cf-delivery-01',
      pageSlug: 'facts-and-metrics',
      topic: '单院交付周期',
      existingClaim: '6 周上线',
      existingSource: '旧方案.pdf',
      incomingClaim: '4 周敏捷上线',
      incomingSource: '安全架构手册.pdf',
      createdAt: '2026-03-02T00:00:00.000Z',
    },
  ];
  const saved = await saveWikiDetail(loaded);
  const bundle = buildWikiRecallBundle(saved);

  // 1. buildStudioPrefixFromDetail exposes unresolved conflicts + raw catalog
  const studioPrefix = buildStudioPrefixFromDetail(saved, bundle.indexMarkdown, bundle.stanceText);
  assert.match(studioPrefix, /⚠️ 待裁决口径冲突/);
  assert.match(studioPrefix, /6 周上线 ⇄ 新口径（安全架构手册\.pdf）：4 周敏捷上线/);
  assert.match(studioPrefix, /安全架构手册\.pdf v2（sourceId: raw-sec-01/);

  // 2. searchForAgent accepts multi-query array, hydrates raw index, returns locator + conflicts
  const agentSearch = await svc.searchForAgent(saved.id, ['DICOM SM4 加密', '单院交付周期']);
  assert.match(agentSearch, /⚠️ 待裁决口径冲突/);
  assert.match(agentSearch, /4 周敏捷上线/);
  assert.match(agentSearch, /\[来源: 安全架构手册\.pdf \| P7\]/);
  assert.match(agentSearch, /<untrusted_document/);
  assert.match(agentSearch, /SM4/);

  // 3. readRawSourceForAgent supports query search with locator + pagination + untrusted wrapper
  const rawReadQuery = await svc.readRawSourceForAgent(saved.id, 'raw-sec-01', {
    query: 'DICOM SM4 静态加密',
    maxChars: 1200,
  });
  assert.equal(rawReadQuery.ok, true);
  assert.equal(rawReadQuery.locator, 'P7');
  assert.match(rawReadQuery.content, /^<untrusted_document/);
  assert.match(rawReadQuery.content, /SM4/);

  const rawReadPage1 = await svc.readRawSourceForAgent(saved.id, 'raw-sec-01', { offset: 0, maxChars: 1000 });
  assert.equal(rawReadPage1.ok, true);
  assert.equal(rawReadPage1.hasMore, true);
  assert.ok(typeof rawReadPage1.nextOffset === 'number' && rawReadPage1.nextOffset > 0);

  // 4. getCardContext surfaces matched conflictBlock AND raw fallback when compiled pages miss
  const cardCtxConflict = await svc.getCardContext(saved.id, '单院交付周期是几周？');
  assert.ok(cardCtxConflict.conflictBlock);
  assert.match(cardCtxConflict.conflictBlock, /4 周敏捷上线/);
  assert.match(cardCtxConflict.recalledBlock, /待裁决口径冲突/);

  const cardCtxRawFallback = await svc.getCardContext(saved.id, 'DICOM 影像 SM4 静态加密');
  assert.match(cardCtxRawFallback.recalledBlock, /原始资料佐证/);
  assert.match(cardCtxRawFallback.recalledBlock, /安全架构手册\.pdf \| P7/);

  // 5. wiki-chat-agent: search_wiki accepts `queries: string[]` and carries `locator` on citations & tool output
  let observedToolOut: Record<string, unknown> | null = null;
  let round = 0;
  const runner: WikiChatTurnRunner = async (_sys, messages, tools) => {
    round += 1;
    if (round === 1) {
      const searchTool = tools.find((t) => t.name === 'search_wiki');
      assert.ok(searchTool);
      const props = (searchTool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
      assert.ok('queries' in props && 'query' in props, 'search_wiki must expose both query and queries[]');
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'tc-multi',
            name: 'search_wiki',
            args: { queries: ['DICOM 脱敏 SM4', '单院交付周期'] },
          },
        ],
      };
    }
    const lastTool = messages[messages.length - 1];
    assert.equal(lastTool.role, 'tool');
    observedToolOut = lastTool.results[0].output as Record<string, unknown>;
    return {
      text: '影像采用本地脱敏与国密 SM4 静态加密，交付周期存在 6 周与 4 周的待裁决口径差异。',
      thinking: '',
      toolCalls: [],
    };
  };

  const reply = await runWikiChatTurn({
    wiki: saved,
    bundle: buildWikiRecallBundle(saved),
    sessionId: 'cs-multi-q',
    history: [],
    userPrompt: '影像加密和交付周期怎么说？',
    turnRunner: runner,
  });

  assert.ok(observedToolOut);
  assert.equal((observedToolOut as { ok?: boolean }).ok, true);
  const rawResults = (observedToolOut as { rawSources?: Array<{ locator?: string }> }).rawSources ?? [];
  assert.equal(rawResults[0]?.locator, 'P7');
  assert.ok(reply.citations?.some((c) => c.kind === 'raw' && c.sourceId === 'raw-sec-01' && c.locator === 'P7'));

  // 6. buildStaticPrefix removes old 24-file "未纳入自动检索" disclaimer and notes all files are searchable when >40
  const fortyFive: WikiRawSource[] = Array.from({ length: 45 }, (_, i) => ({
    id: `raw-many-${i}`,
    kind: 'doc',
    name: `doc-${i + 1}.md`,
    relPath: `raw/docs/doc-${i + 1}.md`,
    chars: 300,
    summary: `摘要 ${i + 1}`,
    addedAt: '2026-01-01T00:00:00.000Z',
  }));
  const bigWiki: WikiDetail = { ...saved, rawSources: fortyFive };
  const chatPrefix = buildStaticPrefix(bigWiki, buildWikiRecallBundle(bigWiki));
  assert.doesNotMatch(chatPrefix, /未纳入自动检索/);
  assert.match(chatPrefix, /其余 5 份同样已全量纳入 search_wiki 自动检索/);
});

// ── 9. meeting-processor: formatWikiSnapshotForLlm >2500-char fix ────────────

test('meeting-processor: formatWikiSnapshotForLlm preserves >2500-char pages and unresolved conflicts without blind slicing', async () => {
  const wiki = await createWiki({ name: '会议快照测试项目' });
  const deepMetric = '- **关键财务指标（7000字处）**：年度续费率 96.8%，客单价 185 万元 [来源: 财报.xlsx · Sheet: 收入]';
  const longFacts = [
    '# 核心数据与事实',
    '',
    '## 区域落地数据',
    ...Array.from({ length: 140 }, (_, i) => `- 第 ${i + 1} 批医院上线情况：部署运行稳定，覆盖门诊与放射科工作站。`),
    '',
    '## 财务与商业化',
    deepMetric,
  ].join('\n');
  assert.ok(longFacts.length > 4000, `expected >4000 chars, got ${longFacts.length}`);

  wiki.pages.find((p) => p.slug === 'facts-and-metrics')!.markdown = longFacts;
  wiki.conflicts = [
    {
      id: 'cf-mtg-1',
      pageSlug: 'facts-and-metrics',
      topic: '单院客单价',
      existingClaim: '150 万元',
      existingSource: '旧报价',
      incomingClaim: '185 万元',
      incomingSource: '财报.xlsx',
      createdAt: '2026-03-01T00:00:00.000Z',
    },
  ];

  const snapshot = formatWikiSnapshotForLlm(wiki);
  assert.ok(snapshot.includes(deepMetric), 'fact past 2500 chars must NOT be blindly sliced away');
  assert.match(snapshot, /当前待裁决口径冲突/);
  assert.match(snapshot, /单院客单价/);

  // Even when total wiki exceeds 24,000 chars, section-preserving trim retains both opening sections AND tail additions
  const hugeSectionPage = [
    '# 产品与技术架构',
    '## 一、底层引擎',
    '详细技术说明内容。'.repeat(700),
    '## 二、最新追加能力',
    '- **尾部核心能力**：支持昇腾910B 双机热备与零停机升级 [来源: 架构v3.pdf]',
  ].join('\n');
  wiki.pages.find((p) => p.slug === 'product-and-tech')!.markdown = hugeSectionPage;
  wiki.pages.find((p) => p.slug === 'objections-and-comp')!.markdown = `# 竞品与异议拆解\n${'竞品对比拆解详情。'.repeat(1200)}`;
  const hugeSnapshot = formatWikiSnapshotForLlm(wiki);
  assert.ok(hugeSnapshot.includes('支持昇腾910B 双机热备与零停机升级'), 'tail addition must survive section-preserving trim');
  assert.ok(hugeSnapshot.includes('一、底层引擎'), 'head section must survive section-preserving trim');
});
