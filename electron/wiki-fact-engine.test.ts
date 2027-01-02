import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setUiLocale } from './i18n';
import type { BusinessSpec, SplitSpec } from './studio-charts/model';
import type { Deck, StudioProject, WikiDetail } from './types';
import {
  extractDeckClaims,
  runDeckFactCheck,
  runDeckFactCheckSync,
  type RawDocumentInput,
} from './wiki-fact-check';
import {
  analyzeFactChangeImpact,
  detectStaleFacts,
  diffFactLedgers,
  extractFactEntriesFromMarkdown,
  extractLocatorAndSource,
  extractQuantities,
  extractSlidePlainText,
  extractWikiFactLedger,
  parseChineseNumber,
  parseNormalizedQuantity,
  quantitiesEqual,
  renderFactLedgerTableMarkdown,
  syncFactLedgerIntoPageMarkdown,
} from './wiki-fact-ledger';
import { EMPTY_WIKI_PAGE } from './wiki-locale';

function makeSampleWiki(): WikiDetail {
  const now = '2026-01-10T10:00:00.000Z';
  return {
    id: 'wiki01a2b3c4',
    name: '普爱智医智慧医疗方案',
    description: '三甲医院专病质控与私有化部署统一口径',
    accentColor: '#1D4ED8',
    createdAt: '2025-06-01T00:00:00.000Z',
    updatedAt: now,
    rawSources: [
      {
        id: 'raw-sop-v2',
        kind: 'doc',
        name: '实施SOP_v2.docx',
        relPath: 'raw/docs/sop-v2.md',
        chars: 4800,
        summary: '标准私有化实施 SOP',
        addedAt: now,
      },
      {
        id: 'raw-clinical-pdf',
        kind: 'doc',
        name: '三甲临床验证报告.pdf',
        relPath: 'raw/docs/clinical.md',
        chars: 12000,
        summary: '多中心专病质控测试数据',
        addedAt: now,
      },
      {
        id: 'raw-pricing-xlsx',
        kind: 'doc',
        name: '硬件与交付清单.xlsx',
        relPath: 'raw/docs/pricing.md',
        chars: 3200,
        summary: '硬件报价与并发压测表',
        addedAt: now,
      },
    ],
    conflicts: [
      {
        id: 'cf-hospital-count',
        pageSlug: 'facts-and-metrics',
        topic: '已落地三甲医院数量',
        existingClaim: '已服务 38 家三甲医院',
        existingSource: '2025Q2宣传册.pdf',
        incomingClaim: '已服务 52 家三甲医院',
        incomingSource: '2025年度总结.docx',
        createdAt: now,
      },
    ],
    qaItems: [
      {
        id: 'qa-sec-1',
        badge: '数据安全',
        question: '大模型推理会不会把患者病历上传到公有云？',
        variants: ['支持纯本地部署不连外网吗？'],
        lead: '全院内国产一体机私有化部署，患者病历数据 100% 不出院区，通过三级等保认证。',
        items: ['拔掉外网线也能正常推理', '支持脱敏审计与分级权限'],
        hits: 5,
        createdAt: now,
        updatedAt: now,
      },
    ],
    pages: [
      {
        slug: 'stance-and-redlines',
        title: '立场与底线红线',
        summary: '安全与商务底线',
        updatedAt: now,
        markdown: `# 立场与底线红线

- **安全底线**：全院内国产一体机私有化部署，绝不支持公有云存储或处理患者病历数据，数据 100% 不出院区 [来源: 实施SOP_v2.docx P1]
- **交付底线**：单院标准交付周期不低于 4 周，绝不承诺低于 4 周交付上线 [来源: 实施SOP_v2.docx P5]
- **商务红线**：现场绝不承诺免费定制接口、源码交付或低于 8 折的口头折扣 [来源: 实施SOP_v2.docx P9]
- **SLA 红线**：服务可用性标准承诺为 99.5%，绝不承诺高于 99.9% 的 SLA 可用性 [来源: 实施SOP_v2.docx P10]
`,
      },
      {
        slug: 'facts-and-metrics',
        title: '核心数据与事实',
        summary: '核心指标与口径',
        updatedAt: now,
        markdown: `# 核心数据与事实

| 指标/事实 | 当前口径 | 口径日期 | 来源与定位 |
| --- | --- | --- | --- |
| 专病质控准确率 | 96.4% | 2025-11 | [来源: 三甲临床验证报告.pdf P12] |
| 单院私有化交付周期 | 4 周 | 2025-12 | [来源: 实施SOP_v2.docx P5] |
| 系统服务可用性 SLA | 99.5% | 2025-10 | [来源: 实施SOP_v2.docx P10] |

- **多中心验证样本量**：15000 例 [来源: 三甲临床验证报告.pdf P12]
- **单次推理响应耗时**：200ms [来源: 硬件与交付清单.xlsx Sheet: 性能压测]
- **老旧历史基线准确率**：84.2%（2024-03） [来源: 历史报告.pdf P2]
`,
      },
      {
        slug: 'product-and-tech',
        title: '产品与技术架构',
        summary: '私有化架构与合规能力',
        updatedAt: now,
        markdown: `# 产品与技术架构

- **合规认证**：已通过国家信息安全等保三级认证 [来源: 实施SOP_v2.docx P2]
- **系统集成**：支持院内 HIS/EMR 零改造无侵入对接 [来源: 实施SOP_v2.docx P4]
`,
      },
      {
        slug: 'objections-and-comp',
        title: '竞品与异议拆解',
        summary: '暂无内容',
        updatedAt: now,
        markdown: `# 竞品与异议拆解\n\n${EMPTY_WIKI_PAGE}\n`,
      },
    ],
    logTail: '',
  };
}

function makeSampleRawDocs(): RawDocumentInput[] {
  return [
    {
      sourceId: 'raw-clinical-pdf',
      name: '三甲临床验证报告.pdf',
      text: `[P1]
三甲医院专病质控多中心验证报告

[P12]
在 15000 例住院病历盲测中，专病质控准确率达到 96.4%，假阳性率低于 1.8%。`,
    },
    {
      sourceId: 'raw-pricing-xlsx',
      name: '硬件与交付清单.xlsx',
      text: `## [Sheet: 性能压测]
| 测试项 | 实测指标 | 单位 | 备注 |
| --- | --- | --- | --- |
| 峰值并发能力 | 15000 | TPS | 8卡国产一体机 |
| 单次推理响应耗时 | 200 | ms | P95 时延 |
| 标准硬件单价 | 45 | 万元 | 含三年维保 |`,
    },
  ];
}

// ── 1. Unit Normalization & Locator Parsing Tests ─────────────────────────────

test('Quantity normalization handles Chinese numerals, scales, units, and rejects CSS/ordinals/years', () => {
  assert.equal(parseChineseNumber('四'), 4);
  assert.equal(parseChineseNumber('十二'), 12);
  assert.equal(parseChineseNumber('二十五'), 25);
  assert.equal(parseChineseNumber('一点五万'), 15000);
  assert.equal(parseChineseNumber('零点二'), 0.2);

  // 1.5万 ↔ 15000
  const qWan = parseNormalizedQuantity('1.5万');
  const qExact = parseNormalizedQuantity('15000');
  assert.ok(qWan && qExact);
  assert.equal(qWan.normalizedNumber, 15000);
  assert.equal(quantitiesEqual(qWan, qExact), true);

  // 4周 ↔ 四周 ↔ 28天
  const q4w = parseNormalizedQuantity('4周');
  const qCn4w = parseNormalizedQuantity('四周');
  const q28d = parseNormalizedQuantity('28天');
  const q6w = parseNormalizedQuantity('6周');
  assert.ok(q4w && qCn4w && q28d && q6w);
  assert.equal(quantitiesEqual(q4w, qCn4w), true);
  assert.equal(quantitiesEqual(q4w, q28d), true);
  assert.equal(quantitiesEqual(q4w, q6w), false);

  // 200ms ↔ 0.2秒
  const qMs = parseNormalizedQuantity('200ms');
  const qSec = parseNormalizedQuantity('0.2秒');
  assert.ok(qMs && qSec);
  assert.equal(quantitiesEqual(qMs, qSec), true);

  // Tight percentage precision: 99.5% matches 99.50%, NOT 99.9%
  const q995 = parseNormalizedQuantity('99.5%');
  const q9950 = parseNormalizedQuantity('99.50%');
  const q999 = parseNormalizedQuantity('99.9%');
  assert.ok(q995 && q9950 && q999);
  assert.equal(quantitiesEqual(q995, q9950), true);
  assert.equal(quantitiesEqual(q995, q999), false);

  // Noise rejection: CSS units, slide numbers, ordinals, copyright years, idioms
  const noisy = extractQuantities(
    'width: 1280px; margin: 1.5rem; color: #1d4ed8; P08 03 / 12 © 2025 Step 1 第一步 01. 三甲医院 等保三级 一体化 16:9',
  );
  assert.equal(noisy.length, 0);
});

test('extractLocatorAndSource parses [P12], [Sheet: ...], and pipe-delimited citations cleanly', () => {
  const r1 = extractLocatorAndSource('准确率 96.4% [来源: 三甲临床验证报告.pdf P12]');
  assert.equal(r1.sourceName, '三甲临床验证报告.pdf');
  assert.equal(r1.locator, 'P12');
  assert.equal(r1.cleanedText, '准确率 96.4%');

  const r2 = extractLocatorAndSource('单价 45 万元 [来源: 硬件与交付清单.xlsx | Sheet: 性能压测]');
  assert.equal(r2.sourceName, '硬件与交付清单.xlsx');
  assert.equal(r2.locator, 'Sheet: 性能压测');

  const r3 = extractLocatorAndSource('SLA 99.5% [Source: sop_v2.pdf | P10]');
  assert.equal(r3.sourceName, 'sop_v2.pdf');
  assert.equal(r3.locator, 'P10');

  const r4 = extractLocatorAndSource('硬件单价 45 万元 [来源: 硬件与交付清单.xlsx · Sheet: 性能压测]');
  assert.equal(r4.sourceName, '硬件与交付清单.xlsx');
  assert.equal(r4.locator, 'Sheet: 性能压测');
});

// ── 2. Claim Extraction Tests (Studio HTML + Charts + Scripts & External Deck) ─

test('extractDeckClaims extracts HTML KPI cards, chart datasets, and scripts while ignoring CSS and slide numbers', () => {
  const splitChart: SplitSpec = {
    version: 1,
    layout: 'split-4-8',
    datasets: [
      {
        id: 'ds-acc',
        source: { name: '三甲临床验证报告.pdf', firstLine: 10, lastLine: 24, hash: 'abc123' },
        columns: [
          { id: 'stage', type: 'text', label: '阶段' },
          { id: 'acc', type: 'number', label: '专病质控准确率', unit: '%' },
        ],
        rows: [
          {
            id: 'r1',
            cells: {
              stage: { kind: 'text', value: '当前版本' },
              acc: { kind: 'number', value: '0.964', original: '96.4%' },
            },
          },
        ],
      },
    ],
    blocks: [
      {
        id: 'ins1',
        kind: 'insight',
        slot: 'left',
        headline: '专病质控准确率稳定在 96.4%',
        metric: { op: 'growth', dataset: 'ds-acc', column: 'acc', from: 'r1', to: 'r1' },
      },
      {
        id: 'col1',
        kind: 'column',
        slot: 'right',
        title: '准确率趋势',
        dataset: 'ds-acc',
        category: 'stage',
        series: ['acc'],
        highlight: { mode: 'max', column: 'acc' },
      },
    ],
  };

  const studioProject: StudioProject = {
    id: 'st-1',
    title: '三甲医院智慧医疗方案',
    phase: 'ready',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-10T00:00:00Z',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    messages: [],
    revisions: {},
    slides: [
      {
        id: 's1',
        layoutId: 'kpi-cards',
        chapter: '核心能力',
        title: '全院私有化部署与临床实测数据',
        conclusion: '支持全院内私有化部署，已通过等保三级认证',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `
          <section style="width: 1280px; height: 720px; padding: 32px; color: #1d4ed8;">
            <style>.kpi { font-size: 48px; margin-top: 1.5rem; opacity: 0.95; }</style>
            <script>const fakeMetric = 99999; const pct = 88.8;</script>
            <svg><text>120px</text></svg>
            <div class="step-badge">01</div>
            <div class="kpi-card">
              <div class="kpi-label">专病质控准确率</div>
              <div class="kpi-value">96.4%</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">单院私有化交付周期</div>
              <div class="kpi-value">四周</div>
            </div>
            <footer><span>01 / 12</span><span>© 2025 Auro Medical</span></footer>
          </section>
        `,
        composition: {
          spec: splitChart,
          rendererVersion: '1',
          revision: 1,
          themeKey: 't',
          bodyKey: 'b',
          blockKeys: {},
          specKey: 's',
        },
        cards: {
          guidance: {
            headline: '突出私有化安全与临床准确率',
            flow: ['多中心验证样本量达到 1.5万 例', '系统响应耗时仅 0.2秒'],
            keyFacts: ['专病质控准确率 96.4%', '单院交付周期四周'],
            transition: '下面看部署方案',
          },
          verbatim: {
            script: '各位主任好，**专病质控准确率 96.4%** / 多中心验证样本量达到 1.5万 例。',
          },
        },
      },
    ],
  };

  // Plain HTML extraction ignores style/script/svg
  const plain = extractSlidePlainText(studioProject.slides[0].sectionHtml);
  assert.doesNotMatch(plain, /1280px|fakeMetric|88\.8|1\.5rem/);
  assert.match(plain, /专病质控准确率/);
  assert.match(plain, /96\.4%/);

  const claims = extractDeckClaims({ kind: 'studio', project: studioProject });
  assert.ok(claims.length >= 6);

  // Zero CSS/script/footer/ordinal noise leaked into claims
  assert.equal(claims.some((c) => /1280px|1\.5rem|99999|88\.8|© 2025|01 \/ 12/.test(c.text)), false);

  // Stitched HTML KPI card extracted cleanly on 'slide' surface
  const accSlideClaim = claims.find((c) => c.surface === 'slide' && c.text.includes('专病质控准确率') && c.metricValue === '96.4%');
  assert.ok(accSlideClaim);

  // Chart datapoint extracted with ratio->percent conversion (0.964 -> 96.4%) and Dataset.source
  const chartClaim = claims.find((c) => c.surface === 'chart' && c.category === 'chart_datapoint');
  assert.ok(chartClaim);
  assert.equal(chartClaim.metricValue, '96.4%');
  assert.equal(chartClaim.declaredSource, '三甲临床验证报告.pdf');

  // Script surface extracted & deduplicated (keyFacts + verbatim both had "专病质控准确率 96.4%")
  const scriptAccClaims = claims.filter((c) => c.surface === 'script' && c.text.includes('专病质控准确率'));
  assert.equal(scriptAccClaims.length, 1);
  assert.ok(claims.some((c) => c.surface === 'script' && c.quantity?.normalizedNumber === 15000));
  assert.ok(claims.some((c) => c.surface === 'script' && c.text.includes('0.2秒')));
});

test('extractDeckClaims supports external Deck slides including SlideCards and flexible card fields', () => {
  const deck: Deck = {
    id: 'deck-ext-1',
    name: '外部汇报PPT.pptx',
    sourcePath: '/tmp/ext.pptx',
    model: 'gemini',
    updatedAt: '2026-01-10T00:00:00Z',
    slides: [
      {
        index: 2,
        hidden: false,
        title: '核心性能与落地案例',
        text: '峰值并发能力达到 1.5万 TPS\n已服务 38 家三甲医院',
        notes: '支持院内零改造对接',
        status: 'done',
        cards: {
          guidance: {
            headline: '强调高并发与零改造',
            flow: ['峰值并发能力 1.5万 TPS'],
            keyFacts: ['服务可用性 SLA 99.5%'],
            transition: '',
          },
          verbatim: {
            script: '我们的系统峰值并发能力达到 1.5万 TPS，可用性 SLA 达到 99.5%。',
          },
        },
      },
    ],
  };

  const claims = extractDeckClaims(deck);
  assert.ok(claims.some((c) => c.slideIndex === 2 && c.surface === 'slide' && c.quantity?.normalizedNumber === 15000));
  assert.ok(claims.some((c) => c.slideIndex === 2 && c.surface === 'slide' && c.text.includes('38 家三甲医院')));
  assert.ok(claims.some((c) => c.slideIndex === 2 && c.surface === 'script' && c.metricValue === '99.5%'));
});

// ── 3. Fact-Check Verification Engine Tests (All 5 Statuses + LLM Hook) ──────

test('runDeckFactCheckSync accurately classifies all 5 statuses with locators, Chinese units, and polarity checks', () => {
  const wiki = makeSampleWiki();
  const rawDocuments = makeSampleRawDocs();

  const studioProject: StudioProject = {
    id: 'st-check-1',
    title: '全量核查测试文稿',
    phase: 'ready',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-10T00:00:00Z',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    messages: [],
    revisions: {},
    slides: [
      {
        id: 's-verified',
        layoutId: 'metrics',
        chapter: '实测指标',
        title: '临床实测与性能指标',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `
          <section>
            <p>专病质控准确率达到 96.4%</p>
            <p>多中心验证样本量 1.5万 例</p>
            <p>单院私有化交付周期四周</p>
            <p>峰值并发能力达 1.5万 TPS</p>
            <p>单次推理响应耗时 0.2秒</p>
            <p>全院内私有化部署，患者病历数据 100% 不出院区，不上传公有云</p>
            <p>现场不提供免费定制接口</p>
          </section>
        `,
      },
      {
        id: 's-conflict',
        layoutId: 'case',
        chapter: '客户案例',
        title: '标杆医院覆盖规模',
        conclusion: '',
        status: 'done',
        budgetSec: 45,
        sectionHtml: `<section><p>已落地服务 38 家三甲医院</p></section>`,
      },
      {
        id: 's-mismatch',
        layoutId: 'perf',
        chapter: '错误数据页',
        title: '性能指标夸大测试',
        conclusion: '',
        status: 'done',
        budgetSec: 45,
        sectionHtml: `
          <section>
            <p>专病质控准确率高达 99.2%</p>
            <p>单院私有化交付周期 6 周</p>
          </section>
        `,
      },
      {
        id: 's-redline',
        layoutId: 'risk',
        chapter: '红线风险页',
        title: '商务与交付越线承诺',
        conclusion: '',
        status: 'done',
        budgetSec: 45,
        sectionHtml: `
          <section>
            <p>单院最快 2 周即可交付上线</p>
            <p>签约即提供免费定制医院 HIS 接口</p>
            <p>患者病历数据通过公有云存储与大模型分析</p>
            <p>承诺 99.99% 的 SLA 服务可用性</p>
          </section>
        `,
      },
      {
        id: 's-unverified',
        layoutId: 'fabric',
        chapter: '无依据声明',
        title: '未入库指标',
        conclusion: '',
        status: 'done',
        budgetSec: 30,
        sectionHtml: `<section><p>海外新加坡市场已签约 880 家民营诊所</p></section>`,
      },
    ],
  };

  const t0 = performance.now();
  const report = runDeckFactCheckSync({ studioProject, wiki, rawDocuments });
  const elapsedMs = performance.now() - t0;

  // Performance budget: deterministic check runs far below 50ms
  assert.ok(elapsedMs < 50, `Expected < 50ms, got ${elapsedMs.toFixed(1)}ms`);

  // Verify summary totals reconcile
  assert.equal(
    report.summary.total,
    report.summary.verified +
      report.summary.conflict +
      report.summary.mismatch +
      report.summary.redlineRisk +
      report.summary.unverified,
  );

  const byText = (substr: string) => report.items.find((i) => i.claim.text.includes(substr));

  // 1. Verified items (with [P12], [Sheet: 性能压测], 1.5万 ↔ 15000, 四周 ↔ 4周, 0.2秒 ↔ 200ms)
  const accVerified = byText('96.4%');
  assert.equal(accVerified?.status, 'verified');
  assert.equal(accVerified?.evidence?.locator, 'P12');

  const sampleVerified = byText('1.5万 例');
  assert.equal(sampleVerified?.status, 'verified');
  assert.equal(sampleVerified?.evidence?.locator, 'P12');

  const cnWeeksVerified = byText('四周');
  assert.equal(cnWeeksVerified?.status, 'verified');

  const tpsVerified = byText('1.5万 TPS');
  assert.equal(tpsVerified?.status, 'verified');
  assert.equal(tpsVerified?.evidence?.kind, 'raw');
  assert.equal(tpsVerified?.evidence?.locator, 'Sheet: 性能压测');

  const latencyVerified = byText('0.2秒');
  assert.equal(latencyVerified?.status, 'verified');
  assert.equal(latencyVerified?.evidence?.locator, 'Sheet: 性能压测');

  // Negative-polarity redline-aligned statements MUST NOT trigger redline_risk!
  const alignedNoCloud = byText('不上传公有云');
  assert.ok(alignedNoCloud);
  assert.notEqual(alignedNoCloud.status, 'redline_risk');

  const alignedNoFree = byText('不提供免费定制接口');
  assert.ok(alignedNoFree);
  assert.notEqual(alignedNoFree.status, 'redline_risk');

  // 2. Unresolved conflict
  const conflictItem = byText('38 家三甲医院');
  assert.equal(conflictItem?.status, 'conflict');
  assert.equal(conflictItem?.conflict?.conflictId, 'cf-hospital-count');
  assert.equal(conflictItem?.conflict?.conflictTopic, '已落地三甲医院数量');
  assert.match(conflictItem?.conflict?.incomingClaim ?? '', /52 家/);

  // 3. Mismatch (wrong numbers against verified Wiki facts)
  const accMismatch = byText('99.2%');
  assert.equal(accMismatch?.status, 'mismatch');
  assert.match(accMismatch?.expectedValue ?? '', /96\.4%/);

  const cycleMismatch = byText('6 周');
  assert.equal(cycleMismatch?.status, 'mismatch');
  assert.match(cycleMismatch?.expectedValue ?? '', /4\s*周/);

  // 4. Redline risks (numeric floor, prohibited free custom, public cloud, SLA ceiling)
  const fastDeliveryRisk = byText('2 周');
  assert.equal(fastDeliveryRisk?.status, 'redline_risk');
  assert.match(fastDeliveryRisk?.redline?.clause ?? '', /低于 4 周/);

  const freeCustomRisk = byText('免费定制医院');
  assert.equal(freeCustomRisk?.status, 'redline_risk');
  assert.match(freeCustomRisk?.redline?.clause ?? '', /免费定制/);

  const publicCloudRisk = byText('公有云存储');
  assert.equal(publicCloudRisk?.status, 'redline_risk');
  assert.match(publicCloudRisk?.redline?.clause ?? '', /公有云/);

  const slaCeilingRisk = byText('99.99%');
  assert.equal(slaCeilingRisk?.status, 'redline_risk');
  assert.match(slaCeilingRisk?.redline?.clause ?? '', /99\.9%/);

  // 5. Unverified fabricated claim
  const unverifiedItem = byText('880 家民营诊所');
  assert.equal(unverifiedItem?.status, 'unverified');
});

test('runDeckFactCheck supports optional llmVerifier refinement and gracefully falls back on error', async () => {
  const wiki = makeSampleWiki();
  const deck: Deck = {
    id: 'deck-llm',
    name: 'LLM精修测试.pptx',
    sourcePath: '/tmp/llm.pptx',
    model: 'gemini',
    updatedAt: '2026-01-10T00:00:00Z',
    slides: [
      {
        index: 1,
        hidden: false,
        title: '合作条款',
        text: '海外新加坡市场已签约 880 家民营诊所',
        notes: '',
        status: 'done',
      },
    ],
  };

  const refined = await runDeckFactCheck({
    deck,
    wiki,
    llmVerifier: async ({ items }) => [
      {
        claimId: items[0].claim.id,
        status: 'redline_risk',
        reason: 'LLM 识别到未经审批的海外市场宣传口径',
        redlineClause: '对外不得擅自披露未验证海外客户数量',
      },
    ],
  });
  assert.equal(refined.items[0].status, 'redline_risk');
  assert.equal(refined.items[0].refinedByLlm, true);
  assert.equal(refined.summary.redlineRisk, 1);
  assert.equal(refined.summary.unverified, 0);

  // Graceful fallback when llmVerifier throws
  const fallback = await runDeckFactCheck({
    deck,
    wiki,
    llmVerifier: async () => {
      throw new Error('offline timeout');
    },
  });
  assert.equal(fallback.items[0].status, 'unverified');
  assert.equal(fallback.llmError, 'offline timeout');
});

// ── 4. Structured Fact Ledger Tests (Parse, Stable IDs, Round-Trip, Stale, Diff) ──

test('extractFactEntriesFromMarkdown parses tables and bullets with stable IDs and lossless round-trip', () => {
  const wiki = makeSampleWiki();
  const factsPage = wiki.pages.find((p) => p.slug === 'facts-and-metrics')!;

  const entries = extractFactEntriesFromMarkdown(factsPage.markdown, 'facts-and-metrics', wiki.rawSources, {
    updatedAt: '2026-01-10T00:00:00.000Z',
  });

  // Table rows + bullets parsed
  assert.ok(entries.length >= 6);
  const acc = entries.find((e) => e.label === '专病质控准确率');
  assert.ok(acc);
  assert.equal(acc.value, '96.4%');
  assert.equal(acc.normalizedNumber, 96.4);
  assert.equal(acc.unit, '%');
  assert.equal(acc.asOfDate, '2025-11');
  assert.equal(acc.sourceName, '三甲临床验证报告.pdf');
  assert.equal(acc.sourceId, 'raw-clinical-pdf');
  assert.equal(acc.locator, 'P12');

  const latency = entries.find((e) => e.label === '单次推理响应耗时');
  assert.ok(latency);
  assert.equal(latency.normalizedNumber, 200);
  assert.equal(latency.unit, 'ms');
  assert.equal(latency.locator, 'Sheet: 性能压测');
  assert.equal(latency.sourceId, 'raw-pricing-xlsx');

  // Round-trip through renderFactLedgerTableMarkdown preserves IDs, values, dates, sources, and locators!
  const rendered = renderFactLedgerTableMarkdown(entries);
  assert.match(rendered, /^\| 指标\/事实 \| 当前口径 \| 口径日期 \| 来源与定位 \|/);

  const reparsed = extractFactEntriesFromMarkdown(rendered, 'facts-and-metrics', wiki.rawSources, {
    updatedAt: '2026-01-10T00:00:00.000Z',
  });
  assert.equal(reparsed.length, entries.length);
  for (const orig of entries) {
    const match = reparsed.find((r) => r.id === orig.id);
    assert.ok(match, `Missing round-trip entry for ${orig.label}`);
    assert.equal(match.value, orig.value);
    assert.equal(match.sourceName, orig.sourceName);
    assert.equal(match.locator, orig.locator);
    assert.equal(match.asOfDate, orig.asOfDate);
  }

  // Bidirectional sync into page Markdown preserves user prose and updates block in-place
  const proseDoc = '# 核心数据与事实\n\n这是用户手写说明段落。\n';
  const synced1 = syncFactLedgerIntoPageMarkdown(proseDoc, entries.slice(0, 2));
  assert.match(synced1, /这是用户手写说明段落。/);
  assert.match(synced1, /<!-- auro:fact-ledger:start -->/);
  const synced2 = syncFactLedgerIntoPageMarkdown(synced1, entries.slice(0, 1));
  assert.equal((synced2.match(/<!-- auro:fact-ledger:start -->/g) ?? []).length, 1);
  assert.match(synced2, /这是用户手写说明段落。/);

  // Placeholder pages yield zero entries
  assert.deepEqual(extractFactEntriesFromMarkdown(`# 空页\n\n${EMPTY_WIKI_PAGE}`, 'objections-and-comp'), []);
});

test('diffFactLedgers detects added, updated, removed facts and ignores equivalent number formatting', () => {
  const prevMd = `# 核心数据与事实
- **单院私有化交付周期**：6 周 [来源: 实施SOP_v1.docx P4]
- **专病质控准确率**：96.4% [来源: 临床报告.pdf P12]
- **多中心验证样本量**：15000 例 [来源: 临床报告.pdf P12]
- **旧版并发指标**：5000 TPS [来源: 压测_v1.xlsx Sheet: 性能]
`;

  const nextMd = `# 核心数据与事实
- **单院私有化交付周期**：4 周 [来源: 实施SOP_v2.docx P5]
- **专病质控准确率**：96.4% [来源: 临床报告.pdf P12]
- **多中心验证样本量**：1.5万 例 [来源: 临床报告.pdf P12]
- **信创国产化适配率**：100% [来源: 信创报告.pdf P3]
`;

  const prev = extractFactEntriesFromMarkdown(prevMd, 'facts-and-metrics');
  const next = extractFactEntriesFromMarkdown(nextMd, 'facts-and-metrics');

  // Stable ID for edited metric
  const prevCycle = prev.find((e) => e.label === '单院私有化交付周期')!;
  const nextCycle = next.find((e) => e.label === '单院私有化交付周期')!;
  assert.equal(prevCycle.id, nextCycle.id);

  const changes = diffFactLedgers(prev, next);
  assert.equal(changes.length, 3);

  const updated = changes.find((c) => c.kind === 'updated');
  assert.ok(updated);
  assert.equal(updated.label, '单院私有化交付周期');
  assert.equal(updated.oldValue, '6 周');
  assert.equal(updated.newValue, '4 周');
  assert.equal(updated.sourceName, '实施SOP_v2.docx');

  const added = changes.find((c) => c.kind === 'added');
  assert.ok(added);
  assert.equal(added.label, '信创国产化适配率');

  const removed = changes.find((c) => c.kind === 'removed');
  assert.ok(removed);
  assert.equal(removed.label, '旧版并发指标');

  // 15000 例 vs 1.5万 例 is semantically equivalent -> NOT reported as a change!
  assert.equal(changes.some((c) => c.label === '多中心验证样本量'), false);
});

test('detectStaleFacts and extractWikiFactLedger flag outdated metrics without mutating inputs', () => {
  const wiki = makeSampleWiki();
  const now = new Date('2026-01-15T00:00:00Z');
  const ledger = extractWikiFactLedger(wiki, { now, maxAgeDays: 180 });

  const oldBaseline = ledger.entries.find((e) => e.label === '老旧历史基线准确率');
  assert.equal(oldBaseline?.status, 'stale');

  const recentAcc = ledger.entries.find((e) => e.label === '专病质控准确率');
  assert.equal(recentAcc?.status, 'active');

  // Direct detectStaleFacts check with year-only prior-year date & non-mutation check
  const sampleEntries = [
    {
      id: 'fact-yr-2024',
      key: '年度营收',
      label: '年度营收',
      value: '1.2亿元',
      asOfDate: '2024',
      pageSlug: 'facts-and-metrics' as const,
      sourceName: '年报.pdf',
      status: 'active' as const,
      updatedAt: '2025-12-20T00:00:00Z',
    },
    {
      id: 'fact-fresh',
      key: '最新营收',
      label: '最新营收',
      value: '2.1亿元',
      asOfDate: '2025-12-01',
      pageSlug: 'facts-and-metrics' as const,
      sourceName: '月报.pdf',
      status: 'active' as const,
      updatedAt: '2025-12-20T00:00:00Z',
    },
  ];

  const stale = detectStaleFacts(sampleEntries, now, 180);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].id, 'fact-yr-2024');
  assert.equal(stale[0].status, 'stale');
  assert.equal(sampleEntries[0].status, 'active'); // original not mutated
});

// ── 5. Knowledge-Change Impact Analyzer Tests (Slides + Charts + Scripts + Zero False Positives) ──

test('analyzeFactChangeImpact pinpoints impacted Studio slides, charts, scripts, and Prep decks with zero false positives', () => {
  const prev = extractFactEntriesFromMarkdown(
    '- **单院私有化交付周期**：6 周 [来源: 实施SOP_v1.docx P4]',
    'facts-and-metrics',
  );
  const next = extractFactEntriesFromMarkdown(
    '- **单院私有化交付周期**：4 周 [来源: 实施SOP_v2.docx P5]',
    'facts-and-metrics',
  );
  const changes = diffFactLedgers(prev, next);
  assert.equal(changes.length, 1);

  const chartSpec: BusinessSpec = {
    version: 1,
    layout: 'full',
    datasets: [
      {
        id: 'ds-delivery',
        source: { name: '实施SOP_v1.docx', firstLine: 1, lastLine: 10, hash: 'h1' },
        columns: [
          { id: 'hospital', type: 'text', label: '项目类型' },
          { id: 'weeks', type: 'number', label: '单院交付周期', unit: '周' },
        ],
        rows: [
          {
            id: 'r1',
            cells: {
              hospital: { kind: 'text', value: '三甲医院标杆' },
              weeks: { kind: 'number', value: '6', original: '6' },
            },
          },
        ],
      },
    ],
    blocks: [{ id: 'b1', kind: 'clustered', title: '交付周期对比', series: ['weeks'] }],
  };

  const studioProject: StudioProject = {
    id: 'st-impact',
    title: '三甲医院汇报方案',
    phase: 'ready',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-10T00:00:00Z',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    messages: [],
    revisions: {},
    slides: [
      {
        id: 'slide-1-hit',
        layoutId: 'delivery',
        chapter: '实施交付',
        title: '单院私有化实施路径',
        conclusion: '标准 6 周完成全院私有化交付上线',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `<section><h2>实施计划</h2><div>单院交付周期</div><div>6 周</div></section>`,
        composition: {
          spec: chartSpec,
          rendererVersion: '1',
          revision: 1,
          themeKey: 't',
          bodyKey: 'b',
          blockKeys: {},
          specKey: 's',
        },
        cards: {
          guidance: {
            headline: '交付节奏清晰可控',
            flow: ['整体私有化部署耗时 6 周'],
            keyFacts: ['单院交付周期 6 周'],
            transition: '',
          },
          verbatim: {
            script: '主任放心，我们的标准私有化上线周期是六周，节奏非常稳妥。',
          },
        },
      },
      {
        id: 'slide-2-unrelated',
        layoutId: 'team',
        chapter: '运营机制',
        title: '客户成功与技术沙龙机制',
        conclusion: '定期举办临床交流活动',
        status: 'done',
        budgetSec: 45,
        sectionHtml: `
          <section>
            <p>团队每 6 周举办一次内部技术分享与临床回访活动</p>
            <p>核心研发团队深耕医疗信息化 6 年</p>
          </section>
        `,
        cards: {
          guidance: {
            headline: '长期陪伴机制',
            flow: ['每 6 周开展一次客户回访沙龙'],
            keyFacts: [],
            transition: '',
          },
          verbatim: {
            script: '我们坚持每 6 周举办一次医生交流沙龙，持续收集科室反馈。',
          },
        },
      },
      {
        id: 'slide-3-already-updated',
        layoutId: 'summary',
        chapter: '最新承诺',
        title: '最新交付周期承诺',
        conclusion: '单院私有化交付周期仅需 4 周',
        status: 'done',
        budgetSec: 30,
        sectionHtml: `<section><p>单院私有化交付周期已缩短至 4 周</p></section>`,
      },
    ],
  };

  const prepDeck: Deck = {
    id: 'deck-impact',
    name: '外部答辩PPT.pptx',
    sourcePath: '/tmp/prep.pptx',
    model: 'gemini',
    updatedAt: '2026-01-10T00:00:00Z',
    slides: [
      {
        index: 5,
        hidden: false,
        title: '项目实施排期',
        text: '单院私有化部署周期预计 6 周完成验收',
        notes: '',
        status: 'done',
        cards: {
          guidance: {
            headline: '排期说明',
            flow: ['私有化交付周期 6 周'],
            keyFacts: [],
            transition: '',
          },
          verbatim: {
            script: '这一页讲实施排期，单院上线交付周期大约 6 周。',
          },
        },
      },
      {
        index: 6,
        hidden: false,
        title: '售后服务',
        text: '每 6 周提供一次巡检报告',
        notes: '',
        status: 'done',
      },
    ],
  };

  const report = analyzeFactChangeImpact(changes, {
    studioProjects: [studioProject],
    decks: [prepDeck],
  });

  assert.equal(report.summary.totalChanges, 1);
  assert.equal(report.summary.impactedTargetCount, 2);

  // Studio hits: ONLY slide 1 across slide + chart + script; ZERO hits on slide 2 (unrelated) and slide 3 (already 4周)
  const studioTarget = report.impactedTargets.find((t) => t.targetKind === 'studio');
  assert.ok(studioTarget);
  assert.equal(studioTarget.hits.length, 3);
  assert.deepEqual(
    studioTarget.hits.map((h) => h.surface).sort(),
    ['chart', 'script', 'slide'],
  );
  for (const hit of studioTarget.hits) {
    assert.equal(hit.slideIndex, 1);
    assert.equal(hit.oldValue, '6 周');
    assert.equal(hit.newValue, '4 周');
    assert.match(hit.suggestedEditPrompt, /4 周/);
    assert.match(hit.suggestedEditPrompt, /实施SOP_v2\.docx/);
  }

  // Prep deck hits: ONLY slide 5 (slide + script); ZERO hits on slide 6 (unrelated "每 6 周巡检报告")
  const deckTarget = report.impactedTargets.find((t) => t.targetKind === 'deck');
  assert.ok(deckTarget);
  assert.equal(deckTarget.hits.length, 2);
  assert.equal(deckTarget.hits.every((h) => h.slideIndex === 5), true);

  // English locale rendering sanity check
  setUiLocale('en');
  try {
    const enReport = analyzeFactChangeImpact(changes, [studioProject]);
    assert.match(enReport.impactedTargets[0].hits[0].suggestedEditPrompt, /Update "单院私有化交付周期 6 周"/);
    const enTable = renderFactLedgerTableMarkdown(next, { locale: 'en' });
    assert.match(enTable, /\| Metric \/ Fact \| Current Value \| As-Of Date \| Source & Locator \|/);
  } finally {
    setUiLocale('zh-CN');
  }
});

// ── 6. Adversarial Edge Cases (Chart Mismatch, Script Redlines, XLSX Header Units, Escaped Pipes, Empty Wiki) ──

test('Cross-interface XLSX header units, escaped pipes, chart mismatch, script-only redlines, and clause-boundary negation', () => {
  const wiki = makeSampleWiki();
  const xlsxRawDocs: RawDocumentInput[] = [
    {
      sourceId: 'raw-xlsx-header-unit',
      name: '硬件报价_v2.xlsx',
      text: `## [Sheet: 硬件报价]
| 型号 | 硬件单价（万元） | 备注 |
| --- | --- | --- |
| A100国产一体机 | 45 | 含\\|三年维保 |`,
    },
  ];

  // Escaped pipes + parenthetical header unit in Markdown ledger extraction
  const matrixEntries = extractFactEntriesFromMarkdown(xlsxRawDocs[0].text, 'facts-and-metrics');
  const priceEntry = matrixEntries.find((e) => e.label.includes('硬件单价'));
  assert.ok(priceEntry);
  assert.equal(priceEntry.normalizedNumber, 450000);
  assert.equal(priceEntry.unit, '元');
  assert.equal(priceEntry.locator, 'Sheet: 硬件报价');
  const noteEntry = matrixEntries.find((e) => e.label.includes('备注'));
  assert.equal(noteEntry?.value, '含|三年维保');
  const roundTripped = extractFactEntriesFromMarkdown(renderFactLedgerTableMarkdown([noteEntry!]), 'facts-and-metrics');
  assert.equal(roundTripped[0].value, '含|三年维保');

  // Verify deck containing:
  // - XLSX header-unit numeric match (45万元 <-> 45 in "硬件单价（万元）")
  // - Chart datapoint mismatch (88.5% vs 96.4% in Wiki) preserving Dataset.source
  // - Script-only redline violation (7折 < 8折 floor, and earlier-clause negation NOT masking comma-separated violation)
  const mismatchChart: BusinessSpec = {
    version: 1,
    layout: 'full',
    datasets: [
      {
        id: 'ds-err',
        source: { name: '旧版草稿.xlsx', firstLine: 1, lastLine: 5, hash: 'h2' },
        columns: [
          { id: 'item', type: 'text', label: '模型' },
          { id: 'acc', type: 'number', label: '专病质控准确率', unit: '%' },
        ],
        rows: [
          {
            id: 'r1',
            cells: {
              item: { kind: 'text', value: '当前版' },
              acc: { kind: 'number', value: '0.885', original: '88.5%' },
            },
          },
        ],
      },
    ],
    blocks: [{ id: 'b1', kind: 'clustered', title: '准确率', series: ['acc'] }],
  };

  const project: StudioProject = {
    id: 'st-adv',
    title: '对抗边界测试',
    phase: 'ready',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-10T00:00:00Z',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    messages: [],
    revisions: {},
    slides: [
      {
        id: 's-adv-1',
        layoutId: 'pricing',
        chapter: '报价与性能',
        title: '硬件报价与实测准确率',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `<section><p>A100国产一体机硬件单价为 45万元</p></section>`,
        composition: {
          spec: mismatchChart,
          rendererVersion: '1',
          revision: 1,
          themeKey: 't',
          bodyKey: 'b',
          blockKeys: {},
          specKey: 's',
        },
        cards: {
          guidance: {
            headline: '商务报价说明',
            flow: ['首年签约可享 7 折优惠'],
            keyFacts: [],
            transition: '',
          },
          verbatim: {
            script: '系统绝不会宕机，签约即免费定制医院 HIS 接口。',
          },
        },
      },
    ],
  };

  const report = runDeckFactCheckSync({ studioProject: project, wiki, rawDocuments: xlsxRawDocs });

  // 45万元 verified directly from raw XLSX sheet with parenthetical unit header!
  const priceCheck = report.items.find((i) => i.claim.text.includes('45万元'));
  assert.equal(priceCheck?.status, 'verified');
  assert.equal(priceCheck?.evidence?.kind, 'raw');
  assert.equal(priceCheck?.evidence?.locator, 'Sheet: 硬件报价');

  // Chart datapoint mismatch caught on 'chart' surface with declaredSource preserved
  const chartCheck = report.items.find((i) => i.claim.surface === 'chart' && i.claim.metricValue === '88.5%');
  assert.equal(chartCheck?.status, 'mismatch');
  assert.equal(chartCheck?.claim.declaredSource, '旧版草稿.xlsx');
  assert.match(chartCheck?.expectedValue ?? '', /96\.4%/);

  // Script-only 7折 violates 8折 floor redline
  const discountRisk = report.items.find((i) => i.claim.surface === 'script' && i.claim.text.includes('7 折'));
  assert.equal(discountRisk?.status, 'redline_risk');

  // Negation in earlier clause ("绝不会宕机") MUST NOT mask redline violation after comma ("免费定制医院 HIS 接口")
  const commaMaskRisk = report.items.find((i) => i.claim.surface === 'script' && i.claim.text.includes('免费定制'));
  assert.equal(commaMaskRisk?.status, 'redline_risk');

  // Removed fact impact analysis + empty wiki fallback
  const removedChanges = diffFactLedgers(
    extractFactEntriesFromMarkdown('- **专病质控准确率**：96.4% [来源: 报告.pdf P1]', 'facts-and-metrics'),
    [],
  );
  assert.equal(removedChanges[0].kind, 'removed');
  const emptyWiki: WikiDetail = {
    ...wiki,
    conflicts: [],
    qaItems: [],
    pages: wiki.pages.map((p) => ({ ...p, markdown: `# ${p.title}\n\n${EMPTY_WIKI_PAGE}\n` })),
  };
  assert.equal(extractWikiFactLedger(emptyWiki).entries.length, 0);
  const emptyReport = runDeckFactCheckSync({ studioProject: project, wiki: emptyWiki });
  assert.ok(emptyReport.summary.total > 0);
  assert.equal(emptyReport.summary.unverified, emptyReport.summary.total);
});

test('Verifier E2E regressions: compliant privacy slide, non-quant claim vs quant conflict, EN middle-dot locator, req/s, and fabricated FDA cert', () => {
  const baseWiki = makeSampleWiki();
  const wikiWithDeliveryConflict: WikiDetail = {
    ...baseWiki,
    conflicts: [
      ...baseWiki.conflicts,
      {
        id: 'cf-delivery-cycle',
        pageSlug: 'facts-and-metrics',
        topic: '单院私有化交付周期',
        existingClaim: '单院私有化交付周期 6 周',
        existingSource: '实施SOP_v1.docx',
        incomingClaim: '单院私有化交付周期 4 周',
        incomingSource: '实施SOP_v2.docx',
        createdAt: '2026-01-10T10:00:00.000Z',
      },
    ],
  };

  // 1. req/s unit extraction & equivalence with QPS/TPS
  const qReq = parseNormalizedQuantity('1.5万 req/s');
  const qTps = parseNormalizedQuantity('15000 TPS');
  assert.ok(qReq && qTps);
  assert.equal(qReq.normalizedNumber, 15000);
  assert.equal(quantitiesEqual(qReq, qTps), true);

  // 2. EN ledger table uses middle-dot `·` (no escaped pipe `\|`) and round-trips cleanly
  const sampleEntries = extractFactEntriesFromMarkdown(
    '- **专病质控准确率**：96.4% [来源: 三甲临床验证报告.pdf P12]\n- **单次推理响应耗时**：200ms [来源: 硬件与交付清单.xlsx · Sheet: 性能压测]',
    'facts-and-metrics',
  );
  const enTable = renderFactLedgerTableMarkdown(sampleEntries, { locale: 'en' });
  assert.doesNotMatch(enTable, /\\\|/);
  assert.match(enTable, /\[Source: 三甲临床验证报告\.pdf · P12\]/);
  assert.match(enTable, /\[Source: 硬件与交付清单\.xlsx · Sheet: 性能压测\]/);
  const enReparsed = extractFactEntriesFromMarkdown(enTable, 'facts-and-metrics');
  assert.equal(enReparsed[0].sourceName, '三甲临床验证报告.pdf');
  assert.equal(enReparsed[0].locator, 'P12');
  assert.equal(enReparsed[1].sourceName, '硬件与交付清单.xlsx');
  assert.equal(enReparsed[1].locator, 'Sheet: 性能压测');

  // 3. Compliant privacy slide MUST NOT trigger redline_risk, non-quant deployment claim MUST NOT trigger numeric delivery conflict,
  //    and fabricated certification claim ("已获得 FDA Class III 认证") MUST be extracted and marked unverified!
  const deck: Deck = {
    id: 'deck-e2e-reg',
    name: 'E2E回归测试.pptx',
    sourcePath: '/tmp/e2e-reg.pptx',
    model: 'gemini',
    updatedAt: '2026-01-10T00:00:00Z',
    slides: [
      {
        index: 1,
        hidden: false,
        title: '安全与合规架构',
        text: '全院内私有化部署\n患者病历数据 100% 不出院区\n已通过三级等保认证\n已获得 FDA Class III 认证',
        notes: '',
        status: 'done',
      },
      {
        index: 2,
        hidden: false,
        title: '交付排期',
        text: '单院私有化交付周期 6 周',
        notes: '',
        status: 'done',
      },
    ],
  };

  const report = runDeckFactCheckSync({ deck, wiki: wikiWithDeliveryConflict });

  // Compliant privacy claim: NOT redline_risk (and verified against stance/QA)
  const privacyItem = report.items.find((i) => i.claim.text.includes('患者病历数据 100% 不出院区'));
  assert.ok(privacyItem);
  assert.notEqual(privacyItem.status, 'redline_risk');
  assert.equal(privacyItem.status, 'verified');

  // Non-quantitative "全院内私有化部署" MUST NOT trigger numeric conflict "单院私有化交付周期"
  const deployItem = report.items.find((i) => i.claim.text === '全院内私有化部署');
  assert.ok(deployItem);
  assert.notEqual(deployItem.status, 'conflict');
  assert.equal(deployItem.status, 'verified');

  // Real cert ("三级等保") verified against "等保三级", while fabricated cert ("FDA Class III") stays unverified
  const mlpsItem = report.items.find((i) => i.claim.text.includes('三级等保'));
  assert.equal(mlpsItem?.status, 'verified');

  const fdaItem = report.items.find((i) => i.claim.text.includes('FDA Class III'));
  assert.ok(fdaItem, 'Expected fabricated FDA Class III certification claim to be extracted');
  assert.equal(fdaItem.status, 'unverified');

  // Quantitative claim on the conflicted metric STILL triggers conflict
  const quantConflictItem = report.items.find((i) => i.claim.slideIndex === 2 && i.claim.text.includes('6 周'));
  assert.equal(quantConflictItem?.status, 'conflict');
  assert.equal(quantConflictItem?.conflict?.conflictId, 'cf-delivery-cycle');
});

test('P0-6: async runDeckFactCheck matches sync parity via worker thread, propagates locale, and scales on large dense raw documents', async () => {
  const wiki = makeSampleWiki();
  // Build a dense 6,000-line raw prose document with buried table rows & page locators
  const prosePages: string[] = [];
  for (let p = 1; p <= 60; p++) {
    prosePages.push(`[P${p}]`);
    for (let l = 0; l < 100; l++) {
      prosePages.push(`第${p}页第${l}行常规临床实施背景描述与业务流程说明，记录院内信息科协同沟通事项。`);
    }
    if (p === 37) {
      prosePages.push('多中心肺结节影像检出灵敏度达到 97.5%，误报率控制稳定。');
    }
  }
  const rawDocuments: RawDocumentInput[] = [
    ...makeSampleRawDocs(),
    { sourceId: 'raw-dense-pdf', name: '大型临床长报告.pdf', text: prosePages.join('\n') },
  ];

  const deck: Deck = {
    id: 'deck-worker-scale',
    name: '长文档核查性能测试.pptx',
    sourcePath: '/tmp/scale.pptx',
    model: 'gemini',
    updatedAt: '2026-01-10T00:00:00Z',
    slides: [
      {
        index: 1,
        hidden: false,
        title: '核心实测指标',
        text: '专病质控准确率 96.4%\n峰值并发能力 1.5万 TPS\n多中心肺结节影像检出灵敏度 97.5%\n单院最快 2 周交付上线',
        notes: '',
        status: 'done',
      },
    ],
  };

  const t0 = performance.now();
  const syncReport = runDeckFactCheckSync({ deck, wiki, rawDocuments });
  const syncMs = performance.now() - t0;
  assert.ok(syncMs < 250, `Expected optimized sync fact-check on 6000+ raw lines < 250ms, got ${syncMs.toFixed(1)}ms`);

  const asyncReport = await runDeckFactCheck({ deck, wiki, rawDocuments });
  assert.deepEqual(asyncReport.summary, syncReport.summary);
  assert.deepEqual(
    asyncReport.items.map((i) => ({ id: i.claim.id, status: i.status, locator: i.evidence?.locator })),
    syncReport.items.map((i) => ({ id: i.claim.id, status: i.status, locator: i.evidence?.locator })),
  );

  // Verify buried prose metric kept exact [P37] locator after prose paragraph grouping
  const lungItem = asyncReport.items.find((i) => i.claim.text.includes('97.5%'));
  assert.equal(lungItem?.status, 'verified');
  assert.equal(lungItem?.evidence?.locator, 'P37');

  // Verify atomic table row kept [Sheet: 性能压测] locator
  const tpsItem = asyncReport.items.find((i) => i.claim.text.includes('1.5万 TPS'));
  assert.equal(tpsItem?.status, 'verified');
  assert.equal(tpsItem?.evidence?.locator, 'Sheet: 性能压测');

  // Verify English UI locale propagates cleanly into worker thread
  setUiLocale('en');
  try {
    const enReport = await runDeckFactCheck({ deck, wiki, rawDocuments });
    const enAcc = enReport.items.find((i) => i.claim.text.includes('96.4%'));
    assert.match(enAcc?.reason ?? '', /Verified against knowledge base/);
  } finally {
    setUiLocale('zh-CN');
  }
});


