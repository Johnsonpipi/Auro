import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBriefContext } from './brief-reader';
import {
  hasPassagesForSource,
  indexPassages,
  mergeIndexes,
  sourcePassagesTotalChars,
  splitPassages,
  topPassages,
  topPassagesMultiQuery,
  topPassagesScored,
  topPassagesScoredForSource,
  type Passage,
} from './recall';
import type { DeckBrief } from './types';

const filler = (n: number) => Array.from({ length: n }, (_, i) => `第${i}段：本项目按计划推进各项工作，团队保持沟通，确保交付节奏稳定，并持续总结阶段经验。`).join('\n');
const needle = '售后服务：提供 7×24 小时驻场运维，故障响应不超过 30 分钟，质保期三年。';
const stance = '报价不在现场讨论';

test('passages stay short, and nothing is lost', () => {
  const text = `${filler(40)}\n${'很长的一段没有换行。'.repeat(200)}`;
  const passages = splitPassages(text, 500);
  assert.ok(passages.every((p) => p.length <= 500));
  assert.equal(passages.join('').replace(/\n/g, ''), text.replace(/\n/g, ''));
});

test('the passage that answers comes first, misheard words and all', () => {
  const index = indexPassages(splitPassages(`${filler(300)}\n${needle}\n${filler(300)}`).map((text) => ({ source: '标书', text })));
  assert.match(topPassages(index, '你们的售后服务响应时间怎么样', 3)[0].text, /7×24/);
  assert.match(topPassages(index, '手后服务的响应多快，质保几年', 3)[0].text, /7×24/);
  assert.deepEqual(topPassages(index, '量子纠缠', 3), []);
});

test('a brief that fits goes whole; one that does not keeps the stance and the answer', () => {
  const brief = (text: string): DeckBrief => ({ background: stance, notes: '', files: [{ name: '标书.docx', chars: text.length, text }] });
  const small = formatBriefContext(brief(filler(20)), undefined, '售后');
  assert.match(small, /第19段/);
  const large = formatBriefContext(brief(`${filler(800)}\n${needle}`), undefined, '你们的售后服务怎么样');
  assert.ok(large.length < 32_000);
  assert.match(large, new RegExp(stance));
  assert.match(large, /7×24/);
  const cards = formatBriefContext(brief(`${filler(800)}\n${needle}`), 3500);
  assert.ok(cards.length < 3600 && !cards.includes('7×24'), 'without a question, the cards keep the opening of the files');
});

// Independent reference linear BM25 matching the original pre-inverted-index math verbatim.
const REF_FILLER_ZH = new Set([
  '我们', '你们', '他们', '她们', '它们',
  '可以', '需要', '进行', '通过', '相关', '目前', '已经',
  '这个', '那个', '这些', '那些', '以及', '或者', '并且',
  '因为', '所以', '如果', '但是', '然而', '同时', '此外',
  '对于', '关于', '作为', '根据', '按照', '针对', '基于',
  '能够', '应该', '应当', '没有', '不是', '就是', '还是',
  '非常', '比较', '一般', '主要', '基本', '具体', '一定',
]);
const REF_FILLER_EN = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from',
  'are', 'was', 'were', 'will', 'can', 'have', 'has', 'not',
]);

function refWords(text: string): string[] {
  const found: string[] = [];
  for (const run of text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9.%]+/gu) ?? []) {
    if (!/\p{Script=Han}/u.test(run)) {
      const clean = run.replace(/^\.+|\.+$/g, '');
      if (clean) found.push(clean);
    } else if (run.length === 1) {
      found.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) found.push(run.slice(i, i + 2));
    }
  }
  return found;
}

function refLinearBm25(passages: Passage[], query: string, top: number) {
  const counts = passages.map((p) => {
    const m = new Map<string, number>();
    for (const w of refWords(p.text)) m.set(w, (m.get(w) ?? 0) + 1);
    return m;
  });
  const lengths = counts.map((c) => [...c.values()].reduce((s, n) => s + n, 0));
  const queryTerms = [...new Set(refWords(query))];
  const average = lengths.reduce((s, n) => s + n, 0) / passages.length || 1;
  const scores = new Array<number>(passages.length).fill(0);
  for (const word of queryTerms) {
    const having = counts.reduce((n, c) => n + (c.has(word) ? 1 : 0), 0);
    if (!having) continue;
    const w = REF_FILLER_ZH.has(word) || REF_FILLER_EN.has(word) ? 0.15 : 1;
    const rarity = Math.log(1 + (passages.length - having + 0.5) / (having + 0.5)) * w;
    counts.forEach((count, i) => {
      const n = count.get(word);
      if (n) scores[i] += (rarity * n * 2.2) / (n + 1.2 * (0.25 + (0.75 * lengths[i]) / average));
    });
  }
  return scores
    .map((score, i) => ({ score, i }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, top)
    .map((s) => ({ passage: passages[s.i], score: Number(s.score.toFixed(3)) }));
}

test('inverted BM25 index preserves exact scoring, tie-breaking, mergeIndexes, lazy counts, and per-source search parity', () => {
  const passages: Passage[] = [
    { source: 'doc-a', text: '单院私有化部署交付周期为 4 周，支持纯内网离线容器化部署。', locator: 'P1' },
    { source: 'doc-a', text: '单院私有化部署交付周期为 4 周，支持纯内网离线容器化部署。', locator: 'P2' }, // exact tie with P1
    { source: 'doc-b', text: '国产昇腾910B 集群推理吞吐 860 QPS，P99 延迟低于 180ms。', locator: 'P8' },
    { source: 'doc-b', text: '我们认为可以通过相关流程实现私有化与公有云双模部署，目前已经验证。', locator: 'P9' },
    { source: 'doc-c', text: 'HIPAA & ISO27001 compliance with 99.9% SLA availability and SM4 encryption.', locator: 'P12' },
    { source: 'doc-c', text: '   ' }, // empty token passage
  ];

  const idx = indexPassages(passages);
  assert.ok(idx.postings instanceof Map && idx.postings.size > 0);

  const queries = [
    '私有化 交付周期 4 周',
    '我们 可以 通过 昇腾910B 860 QPS',
    'ISO27001 SM4 99.9%',
    '不存在的词组',
  ];
  for (const q of queries) {
    assert.deepEqual(
      topPassagesScored(idx, q, 6),
      refLinearBm25(passages, q, 6),
      `exact BM25 parity failed for query: ${q}`,
    );
  }

  // Exact tie-breaking preserves ascending passage index (P1 before P2)
  const tied = topPassagesScored(idx, '纯内网 离线 容器化', 2);
  assert.equal(tied[0].passage.locator, 'P1');
  assert.equal(tied[1].passage.locator, 'P2');
  assert.equal(tied[0].score, tied[1].score);

  // mergeIndexes preserves exact BM25 parity across split indexes
  const merged = mergeIndexes([indexPassages(passages.slice(0, 3)), indexPassages(passages.slice(3))]);
  for (const q of queries) {
    assert.deepEqual(topPassagesScored(merged, q, 6), refLinearBm25(passages, q, 6));
  }

  // Lazy `.counts` getter matches per-passage term frequency maps for legacy callers (e.g. asset-search.ts)
  assert.equal(idx.counts.length, passages.length);
  assert.equal(idx.counts[2].get('860'), 1);
  assert.equal(idx.counts[2].get('qps'), 1);
  assert.equal(idx.counts[5].size, 0);

  // Scoped per-source query matches standalone indexPassages() over that source's passages
  assert.equal(hasPassagesForSource(idx, 'doc-b'), true);
  assert.equal(hasPassagesForSource(idx, 'missing'), false);
  assert.ok(sourcePassagesTotalChars(idx, 'doc-b') > 40);
  const docBOnly = passages.filter((p) => p.source === 'doc-b');
  assert.deepEqual(
    topPassagesScoredForSource(idx, 'doc-b', '昇腾910B 860 QPS 私有化', 5),
    topPassagesScored(indexPassages(docBOnly), '昇腾910B 860 QPS 私有化', 5),
  );
});

test('inverted BM25 index handles 12,000 passages rapidly with accurate multi-query retrieval', () => {
  const N = 12_000;
  const passages: Passage[] = new Array(N);
  for (let i = 0; i < N; i++) {
    passages[i] =
      i === 7_777
        ? {
            source: 'raw-big',
            text: '核心压测结论：AURORA_X99 推理引擎在 128 并发下吞吐 2450 QPS，P99 延迟 92ms。',
            locator: 'P77',
          }
        : {
            source: `raw-${i % 20}`,
            text: `第 ${i} 条常规项目实施记录：保持项目周会同步与阶段里程碑跟踪，确保跨团队协同稳定推进。`,
          };
  }
  const idx = indexPassages(passages);

  const t0 = performance.now();
  const hits = topPassagesMultiQuery(idx, ['AURORA_X99 2450 QPS', '推理引擎 P99 延迟 92ms'], 5);
  const elapsedMs = performance.now() - t0;

  assert.equal(hits[0]?.passage.locator, 'P77');
  assert.ok(elapsedMs < 50, `Expected inverted BM25 multi-query over 12k passages < 50ms, got ${elapsedMs.toFixed(2)}ms`);
});
