import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExternalPolishPrompt, WHOLE_DECK_CARDS_SCHEMA } from './card-generator';
import { resolveEffectiveSpokenAliases, SCRIPT_STYLE, speakerStylePrompt, TONE_PROMPTS } from './script-style';
import { DECK_SCRIPTS_SCHEMA, detectScriptQualityIssues } from './studio-ai';
import { buildAgentSystemPrompt } from './studio-agent';
import {
  auditDeckSpokenPatterns,
  auditGuidanceCard,
  auditOutlineCopy,
  auditScriptText,
  auditSlideCopy,
  countTitleDisplayChars,
  extractSlideCopyText,
  formatOutlineCopyAuditForAgent,
  formatScriptCopyAuditForAgent,
  formatSlideCopyAuditForAgent,
} from './studio-copy-rules';
import type { SlideCards, StudioOutline, StudioSlide } from './types';

function makeOutline(overrides: Partial<StudioOutline> = {}): StudioOutline {
  return {
    projectName: '客服质检提速方案',
    brandName: '运营研发组',
    audience: '客服总监与业务主管',
    positioning: '用抽检模型替代人工全量听录音，把次日复盘压到 10 分钟内',
    coreBase: '语音转写加规则复核流水线',
    boundaries: ['高风险工单必须由班组长人工复核签字'],
    styleId: 'azure-white',
    talkSec: 600,
    qaSec: 300,
    slides: [
      {
        id: 's1',
        chapter: '封面',
        title: '客服质检提速方案',
        layoutId: 'cover',
        conclusion: '',
        pointsMarkdown: '- 汇报人：运营研发组',
        visualBrief: '封面',
        speakerIntent: '',
        budgetSec: 30,
      },
      {
        id: 's2',
        chapter: '为什么现在改',
        title: '人工抽检只覆 3%，漏掉八成投诉隐患',
        layoutId: 'auto',
        conclusion: '光靠加人听录音追不上业务量，需要先把筛查交回系统。',
        pointsMarkdown: [
          '- 现有做法：质检员每天手动随机听 40 通电话，平均耗时 6 小时',
          '- 真实卡点：投诉往往藏在其余 97% 没听到的录音里，问题爆发才知道',
          '- 直接代价：上季度 12 起升级客诉中，有 9 起在首次通话就已有违规苗头',
        ].join('\n'),
        visualBrief: '三步痛点链路',
        speakerIntent: '引用上季度客诉复盘台账',
        budgetSec: 60,
      },
      {
        id: 's3',
        chapter: '方案怎么跑',
        title: '录音自动筛查，可疑单 5 分钟推送',
        layoutId: 'auto',
        conclusion: '机器负责海选，最终定责仍留在人手里。',
        pointsMarkdown: [
          '- 通话结束 1 分钟内自动转成文字，这意味着质检不再等隔天导表',
          '- 命中 18 条红线词的通话直接标红，系统把原声片段推到主管待办',
          '- 试点阶段预计覆盖率提到 95% 左右，复核人效提升约 4 倍',
        ].join('\n'),
        visualBrief: '三步流转图',
        speakerIntent: '',
        budgetSec: 70,
      },
    ],
    ...overrides,
  };
}

test('auditOutlineCopy passes clean speakable outlines and respects X-level non-false-positive boundaries', () => {
  const outline = makeOutline({
    slides: [
      ...makeOutline().slides,
      {
        id: 's4',
        chapter: '成本与效果',
        title: '三种典型场景的落地对比',
        layoutId: 'auto',
        conclusion: '先在投诉率最高的售后组跑通，两周内就能看到复核耗时下降。',
        pointsMarkdown: [
          '| 维度 | 人工抽检 | 自动筛查 |',
          '| --- | --- | --- |',
          '| 覆盖率 | 3% | 95%（试点口径） |',
          '| 覆盖渠道 | 电话、微信、邮件、工单 | 电话、微信、邮件、工单 |',
        ].join('\n'),
        visualBrief: '对照表',
        speakerIntent: '',
        budgetSec: 60,
      },
      {
        id: 's5',
        chapter: '试点安排',
        title: '先拿售后组试跑两周，验证后推广',
        layoutId: 'auto',
        conclusion: '两周后按实测漏检率决定是否扩到全客服中心。',
        pointsMarkdown: [
          '- 问题：售后组客诉占比最高，人工复核积压超过 3 天',
          '- 原因：退换货政策条文多，新人靠背规则容易判偏',
          '- **建议**：先接入售后 20 人小组，每天早会复核标红单',
          '- 重点：高金额赔付工单仍由主管最终签字放行',
        ].join('\n'),
        visualBrief: '四步落地卡片',
        speakerIntent: '',
        budgetSec: 60,
      },
    ],
  });

  const result = auditOutlineCopy(outline);
  assert.equal(result.totalIssues, 0);
  assert.equal(result.needsFix, false);
});

test('auditOutlineCopy flags A-level AI patterns (reversal, prompt colon, opener, translationese)', () => {
  const outline = makeOutline({
    positioning: '不是替代人工质检，而是构建全面赋能体系',
    slides: [
      {
        id: 's1',
        chapter: '痛点',
        title: '核心在于：效率瓶颈',
        layoutId: 'auto',
        conclusion: '说白了，对于客服团队来说，当录音数量暴涨时，人工根本听不完。',
        pointsMarkdown: [
          '- 然而，团队依然在用老办法听录音',
          '- 覆盖采集、清洗、建模、治理、编排全流程',
          '- 一个能够帮助团队在不增加任何人力成本的情况下实现毫秒级自动质检的系统',
          '- 像一位永不疲倦的智慧导师随时在旁把关',
          '- 构建全生命周期治理体系，形成端到端业务闭环',
        ].join('\n'),
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      },
    ],
  });

  const result = auditOutlineCopy(outline);
  assert.equal(result.needsFix, true);
  const ruleIds = new Set(result.issues.map((i) => i.ruleId));
  assert.ok(ruleIds.has('reversal'), 'should flag 翻案腔');
  assert.ok(ruleIds.has('prompt_colon'), 'should flag 提示语冒号');
  assert.ok(ruleIds.has('opener'), 'should flag 起手式');
  assert.ok(ruleIds.has('topic_shell'), 'should flag 前置话题壳');
  assert.ok(ruleIds.has('when_clause'), 'should flag 当…时从句');
  assert.ok(ruleIds.has('leading_connector'), 'should flag 句首连接词');
  assert.ok(ruleIds.has('dense_enum'), 'should flag 顿号并列过密');
  assert.ok(ruleIds.has('long_modifier'), 'should flag 过长前置定语');
  assert.ok(ruleIds.has('anthropomorphic'), 'should flag 拟人化空喻');
  assert.ok(ruleIds.has('hollow_slogan'), 'should flag 空心公文动宾句');

  const formatted = formatOutlineCopyAuditForAgent(result, 5);
  assert.equal(formatted.hits.length, 5);
  assert.equal(formatted.issueCount, result.totalIssues);
});

test('auditOutlineCopy flags title/conclusion echo, isomorphic 3-bullet skeleton, and synonym cycling', () => {
  const outline = makeOutline({
    slides: [
      {
        id: 's1',
        chapter: '架构',
        title: '统一数据底座打通跨部门审批流程',
        layoutId: 'auto',
        conclusion: '统一数据底座打通跨部门审批流程并实现提效',
        pointsMarkdown: [
          '- 能力一：通过智能引擎实现跨部门审批提速，持续优化业务体验',
          '- 能力二：通过统一中枢实现跨系统数据流转，持续提升协同效率',
          '- 能力三：通过可信基座实现全过程合规留痕，持续增强审计能力',
        ].join('\n'),
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      },
      {
        id: 's2',
        chapter: '落地',
        title: '第二页用新范式讲效果',
        layoutId: 'auto',
        conclusion: '落地周期缩短一半。',
        pointsMarkdown: '- 覆盖三家试点工厂',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      },
      {
        id: 's3',
        chapter: '边界',
        title: '第三页讲人工兜底',
        layoutId: 'auto',
        conclusion: '关键动作必须人工签字。',
        pointsMarkdown: '- 所有高风险指令保留人工确认',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      },
    ],
  });

  const result = auditOutlineCopy(outline);
  const ruleIds = new Set(result.issues.map((i) => i.ruleId));
  assert.ok(ruleIds.has('title_conclusion_dup'), 'should flag title/conclusion echo');
  assert.ok(ruleIds.has('isomorphic_bullets'), 'should flag isomorphic 3-bullet skeleton');
  assert.ok(ruleIds.has('synonym_cycling'), 'should flag synonym cycling (提升/优化/增强 + 底座/引擎/中枢/基座/范式)');
  assert.equal(result.needsFix, true);
});

test('buildAgentSystemPrompt embeds static copy rules and removes reversal counter-example', () => {
  const prompt = buildAgentSystemPrompt();
  assert.match(prompt, /大纲文案与脱稿结构铁律/);
  assert.match(prompt, /禁翻案腔/);
  assert.doesNotMatch(prompt, /叠加增强而非推倒重来/);
});

test('auditScriptText passes clean spoken scripts (including our own DEMO_FEW_SHOT_ANCHOR good example)', () => {
  const goodMatch = TONE_PROMPTS.demo.match(/✅ 学习的冷静专业 PPT 讲演腔：\n\s*“([\s\S]*?)”/);
  assert.ok(goodMatch, 'DEMO_FEW_SHOT_ANCHOR should include the clean good example');
  const goodRes = auditScriptText(goodMatch[1], 1);
  assert.equal(goodRes.totalIssues, 0, `few-shot good example itself must have 0 AI hits, got: ${JSON.stringify(goodRes.issues)}`);
  assert.equal(goodRes.needsFix, false);

  assert.match(SCRIPT_STYLE, /禁翻案腔/);
  assert.match(SCRIPT_STYLE, /禁提示语壳与播音起手式/);
});

test('auditScriptText and detectScriptQualityIssues catch AI-tone scripts and trigger surgical polish', () => {
  const aiScript = [
    '说白了，今天这套方案不是替代老系统，而是构建全生命周期治理体系。',
    '核心在于：对于业务团队来说，当数据量激增时，人工根本算不过来——我们用统一底座来接管——这样效率就稳了。',
  ].join('\n');

  const res = auditScriptText(aiScript, 2);
  assert.equal(res.needsFix, true);
  const ids = new Set(res.issues.map((i) => i.ruleId));
  assert.ok(ids.has('opener'));
  assert.ok(ids.has('reversal'));
  assert.ok(ids.has('hollow_slogan'));
  assert.ok(ids.has('prompt_colon'));
  assert.ok(ids.has('topic_shell'));
  assert.ok(ids.has('when_clause'));
  assert.ok(ids.has('dash_overuse'));

  const formatted = formatScriptCopyAuditForAgent(res.issues, 4);
  assert.equal(formatted.hits.length, 4);
  assert.equal(formatted.hits[0].where, 'P02');

  const slide: StudioSlide = {
    id: 's1',
    layoutId: 'auto',
    chapter: '方案',
    title: '自动筛查流程',
    conclusion: '机器先筛人定责',
    status: 'done',
    budgetSec: 60,
    sectionHtml: '<section><h1>自动筛查流程</h1><p>录音转写后按规则标红</p></section>',
  };
  const cards: SlideCards = {
    guidance: { headline: '机器先筛人定责', flow: ['录音转写', '规则标红'], keyFacts: [], transition: '看试点结果' },
    verbatim: { script: aiScript },
  };
  const flagged = detectScriptQualityIssues([slide], new Map([[0, cards]]), [0]);
  assert.equal(flagged.length, 1);
  assert.ok(flagged[0].reasons.some((r) => r.startsWith('AI 腔·')));
});

test('auditScriptText spoken calibration avoids false positives on natural when_clause and bare question colon', () => {
  const natural1 = auditScriptText('当并发拉到五千时，延迟也没掉，整个链路还是稳的。', 1);
  assert.equal(natural1.needsFix, false, 'single spoken 当…时， should stay B-level and not force polish alone');

  const natural2 = auditScriptText('客户最常问一个问题：上线要停机多久？答案其实不用停机，老库原封不动。', 2);
  assert.equal(natural2.needsFix, false, 'bare conversational 问题： should not trigger spoken prompt_colon');
});

test('auditScriptText, auditGuidanceCard, and auditDeckSpokenPatterns catch spoken broadcaster shells, guidance AI tone, and cross-slide repetition', () => {
  const broadcaster = auditScriptText(
    '换句话说，这套方案很稳。这也解释了为什么我们要先从售后组试跑。值得注意的是，工单积压已经降了一半。',
    3,
  );
  assert.equal(broadcaster.needsFix, true);
  const bIds = new Set(broadcaster.issues.map((i) => i.ruleId));
  assert.ok(bIds.has('comma_prompt_shell'));
  assert.ok(bIds.has('mechanical_glue'));

  const gAudit = auditGuidanceCard(
    {
      headline: '不是替代人工，而是构建全生命周期治理体系',
      flow: ['看老流程卡点', '看系统筛查'],
      transition: '顺着这个逻辑我们再看下一页',
    },
    4,
  );
  assert.equal(gAudit.needsFix, true);
  const gIds = new Set(gAudit.issues.map((i) => i.ruleId));
  assert.ok(gIds.has('reversal'));
  assert.ok(gIds.has('hollow_slogan'));
  assert.ok(gIds.has('mechanical_glue'));

  const deckPatterns = auditDeckSpokenPatterns([
    { slideNumber: 1, script: '大家看第一页，这背后的原因是什么呢？因为排班太紧。' },
    { slideNumber: 2, script: '大家看第二页，这意味着什么呢？人工追不上。' },
    { slideNumber: 3, script: '大家看第三页，那我们是怎么做到的呢？系统先筛一遍。' },
    { slideNumber: 4, script: '大家看第四页，试点两周就能看到耗时下降。' },
  ]);
  const s3Rules = new Set((deckPatterns.get(3) ?? []).map((i) => i.ruleId));
  const s4Rules = new Set((deckPatterns.get(4) ?? []).map((i) => i.ruleId));
  assert.ok(s3Rules.has('rhetorical_qa_overuse'), '3rd self-Q&A slide should be flagged');
  assert.ok(s3Rules.has('repeated_opener'), '3 consecutive identical openers should be flagged');
  assert.ok(s4Rules.has('repeated_opener'), '4th repeated opener across deck should be flagged');

  // Verify whole-deck schemas no longer contradict natural topic-cut rules
  assert.doesNotMatch(JSON.stringify(WHOLE_DECK_CARDS_SCHEMA), /开篇顺接上一页收尾/);
  assert.doesNotMatch(JSON.stringify(DECK_SCRIPTS_SCHEMA), /开篇顺接上一页收尾/);
});

test('spoken rules catch outline label leaks, 感谢聆听, MC trailer overuse, consecutive list tours, and non-adjacent mechanism repetition', () => {
  const caseLeak = auditScriptText(
    '看右边第一条原状：以前断料全靠计划员导表。到了第三步业务变化，同屏就能重排。',
    9,
  );
  assert.equal(caseLeak.needsFix, true);
  assert.ok(caseLeak.issues.some((i) => i.ruleId === 'outline_label_leak'));

  const closingCliche = auditScriptText('今天就聊到这，感谢各位聆听！', 11);
  assert.equal(closingCliche.needsFix, true);
  assert.ok(closingCliche.issues.some((i) => i.ruleId === 'cliche_closing'));

  const cleanClosing = auditScriptText('今天就聊到这，谢谢大家，欢迎提问交流。', 11);
  assert.equal(cleanClosing.needsFix, false);

  const deckIssues = auditDeckSpokenPatterns([
    {
      slideNumber: 3,
      script: '顺着画面看三点：第一看数据口径，第二看审批边界，第三看回写日志。业务本体是怎么搭的？我们看下一页。',
    },
    {
      slideNumber: 4,
      script: '顺着右边看：第一是对象层，第二是关系层，第三是动作层。这三个积木怎么配合？我们往下看。',
    },
    {
      slideNumber: 5,
      script: '顺着下面看：第一只读接入，第二规则校验，第三人工审批。机制讲完，我们看一个断料重排的实际场景。',
    },
  ]);
  const p5RuleIds = new Set((deckIssues.get(5) ?? []).map((i) => i.ruleId));
  assert.ok(p5RuleIds.has('trailer_overuse'), '3rd end-of-slide MC trailer should be flagged');
  assert.ok(p5RuleIds.has('list_tour_overuse'), '3 consecutive list-tour slides should be flagged');
  assert.equal(deckIssues.get(3), undefined, 'first 2 trailers should remain allowed');

  // Non-adjacent mechanism repetition (P03 vs P05 separated by P04)
  const mkSlide = (id: string, title: string): StudioSlide => ({
    id,
    layoutId: 'auto',
    chapter: '方案',
    title,
    conclusion: title,
    status: 'done',
    budgetSec: 60,
    sectionHtml: `<section><h1>${title}</h1></section>`,
  });
  const sharedMechanism =
    '所有涉及大额改价或者关键排产调整的动作，系统都不会直接改掉原有业务库，而是自动挂起并列出修改依据，等业务负责人审批确认后才正式写回原系统并留痕。';
  const slides = [
    mkSlide('s1', '开场封面'),
    mkSlide('s2', '语义层介绍'),
    mkSlide('s3', '运行护栏'),
    mkSlide('s4', '断料重排案例'),
    mkSlide('s5', '落地与边界'),
    mkSlide('s6', '结束致谢'),
  ];
  const cardsMap = new Map<number, SlideCards>([
    [0, { guidance: { headline: '开场', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '各位好，今天只聊怎么把业务本体接进生产系统。' } }],
    [1, { guidance: { headline: '语义层', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '语义层把分散在各系统的工单、物料和客户统一成清晰对象。' } }],
    [2, { guidance: { headline: '护栏', flow: [], keyFacts: [], transition: '' }, verbatim: { script: `动作执行前有三道护栏。${sharedMechanism}` } }],
    [3, { guidance: { headline: '案例', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '以前关键料号一断供，计划员得翻五张表；接上本体后，同屏就能重排工单。' } }],
    [4, { guidance: { headline: '落地', flow: [], keyFacts: [], transition: '' }, verbatim: { script: `部署时老库原封不动。${sharedMechanism}` } }],
    [5, { guidance: { headline: '致谢', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '今天就聊到这，谢谢大家，欢迎提问交流。' } }],
  ]);
  const flagged = detectScriptQualityIssues(slides, cardsMap, [0, 1, 2, 3, 4, 5]);
  const p5 = flagged.find((f) => f.slideNumber === 5);
  assert.ok(p5, 'P05 repeating P03 mechanism verbatim should be flagged');
  assert.ok(p5.reasons.some((r) => r.includes('隔页机制复述') && r.includes('P03')));
});

test('extractSlideCopyText strips style/script/svg/pre/comments/attributes and preserves block boundaries & entities', () => {
  const html = `
    <section data-label="赋能底座" title="a > b" style="background:#fff">
      <!-- 注释里的不是A而是B和赋能绝不能被提取 -->
      <style>
        .hero::after { content: "核心在于：全面赋能"; }
      </style>
      <script>
        const slogan = "不是替代，而是构建全生命周期体系";
      </script>
      <svg viewBox="0 0 200 100">
        <style>.label { fill: #333; }</style>
        <g><svg><text>嵌套SVG里的赋能与抓手</text></svg></g>
        <text x="10" y="20">核心在于：图标文字</text>
      </svg>
      <pre><code>// 然而，这段代码示例里有赋能和闭环</code></pre>
      <image-slot placeholder="全面赋能生态图">占位图</image-slot>
      <h1>客服质检&nbsp;&amp;&nbsp;提速方案</h1>
      <p>这不是<strong>简单的工具</strong>，而是<span class="hl">新的流程</span>。</p>
      <ul>
        <li>第一条要点<br/>换行补充</li>
        <li>第二条：&lt;直接&gt;保留 &amp;lt;实体&amp;gt; &mdash;&mdash; 原样</li>
      </ul>
      <table>
        <tr><th>维度</th><th>指标</th></tr>
        <tr><td>覆盖率</td><td>95%</td></tr>
      </table>
    </section>
  `;

  const text = extractSlideCopyText(html);
  const lines = text.split('\n');

  assert.doesNotMatch(text, /赋能|抓手|闭环|核心在于|嵌套SVG|代码示例|占位图|注释/);
  assert.doesNotMatch(text, /b"/, 'should not leak > inside quoted attribute values');
  assert.equal(lines[0], '客服质检 & 提速方案');
  assert.equal(lines[1], '这不是简单的工具，而是新的流程。');
  assert.equal(lines[2], '第一条要点');
  assert.equal(lines[3], '换行补充');
  assert.equal(lines[4], '第二条：<直接>保留 &lt;实体&gt; —— 原样');
  assert.deepEqual(lines.slice(5), ['维度', '指标', '覆盖率', '95%']);
  assert.equal(extractSlideCopyText('   '), '');
});

test('auditSlideCopy returns 0 issues on clean slides and avoids false positives on HTML/SVG/CSS and script-only rules', () => {
  const cleanHtml = `
    <section data-label="赋能平台" style="color:#111">
      <style>.tag { content: "不是A而是B 抓手"; }</style>
      <svg><text>赋能 闭环 感谢各位聆听</text></svg>
      <pre><code>const note = "说白了，赋能全链路";</code></pre>
      <h1>人工抽检只覆 3%，漏掉八成投诉隐患</h1>
      <ul>
        <li>问题：售后组客诉占比最高，人工复核积压超过 3 天</li>
        <li>原因：退换货政策条文多，新人靠背规则容易判偏</li>
        <li>建议：先接入售后 20 人小组，每天早会复核标红单</li>
        <li>重点：高金额赔付工单仍由主管最终签字放行</li>
      </ul>
      <p>试点阶段预计覆盖率提到 95% 左右，复核人效提升约 4 倍。</p>
    </section>
  `;

  // Also ensure script-only rules (cliche_closing / trailer_overuse / list_tour_overuse) do NOT fire on slide canvas text.
  const canvasOnlyWithSpokenPhrases = [
    {
      slideNumber: 1,
      sectionHtml: cleanHtml,
      // Dirty script & guidance should be ignored when target is default 'slide'.
      script: '说白了，不是替代人工，而是赋能全链路，感谢各位聆听！',
      guidance: { headline: '核心在于：全面赋能', items: ['不是A而是B'], note: '顺着这个逻辑我们再看下一页' },
    },
    {
      slideNumber: 2,
      sectionHtml: '<section><h1>收尾页</h1><p>感谢各位聆听，欢迎扫码预约演示。我们看下一页。</p></section>',
    },
    {
      slideNumber: 3,
      sectionHtml: '<section><h1>步骤页</h1><p>第一看数据口径，第二看审批边界，第三看回写日志。我们看下一页。</p></section>',
    },
    {
      slideNumber: 4,
      sectionHtml: '<section><h1>流程页</h1><p>第一只读接入，第二规则校验，第三人工审批。我们看下一页。</p></section>',
    },
  ];

  const audit = auditSlideCopy(canvasOnlyWithSpokenPhrases, { bannedWords: ['赋能', '抓手', '闭环'] });
  assert.equal(audit.totalIssues, 0, `expected 0 issues, got: ${JSON.stringify(audit.issues)}`);
  assert.equal(audit.highSignalCount, 0);
  assert.equal(audit.needsFix, false);
  assert.deepEqual(audit.issues, []);

  const formatted = formatSlideCopyAuditForAgent(audit);
  assert.equal(formatted.totalIssues, 0);
  assert.equal(formatted.highSignalCount, 0);
  assert.equal(formatted.needsFix, false);
  assert.deepEqual(formatted.hits, []);
  assert.match(formatted.instruction, /通过/);
});

test('auditSlideCopy flags Level-A and Level-B slide copy issues including card isomorphic bullets and synonym cycling', () => {
  const aiSlideHtml = `
    <section>
      <h1>核心在于：传统质检效率瓶颈</h1>
      <p>说白了，这不是简单替换工具，而是构建全生命周期治理体系。</p>
      <p>值得注意的是，对于客服团队来说，当录音数量暴涨时，人工根本听不完。</p>
      <p>然而，老系统覆盖采集、清洗、建模、治理、编排全流程。</p>
      <p>一个能够帮助团队在不增加任何人力成本的情况下实现毫秒级自动质检的系统。</p>
      <p>它就像一位永不疲倦的智慧导师随时在旁把关&mdash;&mdash;稳住底线&mdash;&mdash;守住质量&mdash;&mdash;托住增长。</p>
      <div class="cards">
        <div class="card"><h3>能力一</h3><p>通过智能引擎实现跨部门审批提速，持续优化业务体验</p></div>
        <div class="card"><h3>能力二</h3><p>通过统一中枢实现跨系统数据流转，持续提升协同效率</p></div>
        <div class="card"><h3>能力三</h3><p>通过可信基座实现全过程合规留痕，持续增强审计能力</p></div>
      </div>
    </section>
  `;

  const audit = auditSlideCopy([{ slideNumber: 2, sectionHtml: aiSlideHtml }]);
  const ruleIds = new Set(audit.issues.map((i) => i.ruleId));

  assert.equal(audit.needsFix, true);
  assert.ok(audit.highSignalCount > 0);
  assert.equal(
    audit.highSignalCount,
    audit.issues.filter((i) => i.level === 'A').length,
    'highSignalCount should equal count of Level-A issues',
  );

  // Level-A rules
  assert.ok(ruleIds.has('prompt_colon'));
  assert.ok(ruleIds.has('opener'));
  assert.ok(ruleIds.has('reversal'));
  assert.ok(ruleIds.has('comma_prompt_shell'));
  assert.ok(ruleIds.has('topic_shell'));
  assert.ok(ruleIds.has('when_clause'));
  assert.ok(ruleIds.has('leading_connector'));

  // Level-B rules
  assert.ok(ruleIds.has('hollow_slogan'));
  assert.ok(ruleIds.has('dense_enum'));
  assert.ok(ruleIds.has('long_modifier'));
  assert.ok(ruleIds.has('anthropomorphic'));
  assert.ok(ruleIds.has('dash_overuse'));
  assert.ok(ruleIds.has('isomorphic_bullets'), 'should catch 3-card isomorphic bodies across short headings');
  assert.ok(ruleIds.has('synonym_cycling'), 'should catch synonym & architecture buzzword cycling');

  // Verify Level-A hits sort before Level-B hits and formatSlideCopyAuditForAgent respects maxItems
  const firstBIdx = audit.issues.findIndex((i) => i.level === 'B');
  const lastAIdx = audit.issues.map((i) => i.level).lastIndexOf('A');
  assert.ok(firstBIdx > lastAIdx, 'Level-A issues must sort before Level-B issues');

  const formatted = formatSlideCopyAuditForAgent(audit, 5);
  assert.equal(formatted.totalIssues, audit.totalIssues);
  assert.equal(formatted.highSignalCount, audit.highSignalCount);
  assert.equal(formatted.needsFix, true);
  assert.equal(formatted.hits.length, 5);
  assert.equal(formatted.hits[0].level, 'A');
  assert.equal(formatted.hits[0].where, 'P02(slide)');
  assert.ok(formatted.hits[0].rule.length > 0);
  assert.ok(formatted.hits[0].suggestion.length > 0);
});

test('auditSlideCopy counts highSignalCount strictly for Level A and keeps single Level-B hit as needsFix=false', () => {
  const singleB = auditSlideCopy([
    {
      slideNumber: 1,
      text: '系统覆盖采集、清洗、建模、治理全流程。',
    },
  ]);
  assert.equal(singleB.totalIssues, 1);
  assert.equal(singleB.highSignalCount, 0);
  assert.equal(singleB.needsFix, false);
  assert.equal(singleB.issues[0].level, 'B');
  assert.equal(singleB.issues[0].ruleId, 'dense_enum');

  const formatted = formatSlideCopyAuditForAgent(singleB);
  assert.equal(formatted.needsFix, false);
  assert.match(formatted.instruction, /B 级/);
});

test('auditSlideCopy detects custom bannedWords case-insensitively, deduplicated per slide+word, including inline HTML and ellipsis patterns', () => {
  const audit = auditSlideCopy(
    [
      {
        slideNumber: 1,
        sectionHtml: `
          <section>
            <h1>用<span>赋</span><strong>能</strong>思路推动 SYNERGY</h1>
            <p>再次提到赋能和 synergy，随着大模型技术的发展，业务效率翻倍。</p>
          </section>
        `,
        // Stale title should NOT cause extra hits when sectionHtml is present.
        title: '核心在于：抓手',
      },
      {
        slideNumber: 2,
        text: '这页只有干净的业务数字：响应耗时从 4 小时压到 15 分钟。',
      },
      {
        slideNumber: 3,
        title: '纯标题回退：找到增长抓手',
      },
    ],
    {
      target: 'slide',
      bannedWords: ['赋能', ' 赋能 ', 'Synergy', 'synergy', '随着…的发展', '抓手', '   ', ''],
    },
  );

  const bannedHits = audit.issues.filter((i) => i.ruleId === 'banned_word');
  // Slide 1: 赋能 (1x), Synergy (1x), 随着…的发展 (1x); Slide 2: 0; Slide 3: 抓手 (1x) -> total 4
  assert.equal(bannedHits.length, 4, `expected 4 deduplicated banned hits, got: ${JSON.stringify(bannedHits)}`);
  assert.ok(bannedHits.every((h) => h.level === 'A' && h.ruleName === '禁用词' && h.field === 'slide'));
  assert.equal(bannedHits.filter((h) => h.slideNumber === 1).length, 3);
  assert.equal(bannedHits.filter((h) => h.slideNumber === 2).length, 0);
  assert.equal(bannedHits.filter((h) => h.slideNumber === 3).length, 1);
  assert.equal(audit.highSignalCount, 4);
  assert.equal(audit.needsFix, true);
});

test('auditSlideCopy supports target="script" and target="both" with script, guidance (both shapes), and bannedWords', () => {
  const slides = [
    {
      slideNumber: 1,
      sectionHtml: '<section><h1>这不是工具升级，而是全面赋能。</h1></section>',
      script: '大家好，今天用**赋能**一词开场，最后感谢各位聆听。',
      guidance: {
        headline: '核心在于：找准抓手',
        items: ['不是替代老系统，而是新旧并行'],
        note: '顺着这个逻辑我们再看下一页',
      },
    },
    {
      slideNumber: 2,
      sectionHtml: '<section><h1>干净页面</h1><p>订单对账耗时压到 10 分钟。</p></section>',
      script: '订单对账耗时已经压到 10 分钟。',
      guidance: {
        headline: '直接给实测数字',
        flow: ['对比人工与自动耗时'],
        transition: '落地节奏如下',
      },
    },
  ];

  // target: 'script' ignores slide HTML issues, audits script + guidance + bannedWords
  const scriptOnly = auditSlideCopy(slides, { target: 'script', bannedWords: ['赋能', '抓手'] });
  assert.ok(scriptOnly.issues.every((i) => i.field === 'script' || i.field === 'guidance'));
  assert.ok(scriptOnly.issues.some((i) => i.field === 'script' && i.ruleId === 'cliche_closing'));
  assert.ok(scriptOnly.issues.some((i) => i.field === 'script' && i.ruleId === 'banned_word'));
  assert.ok(scriptOnly.issues.some((i) => i.field === 'guidance' && i.ruleId === 'banned_word'));
  assert.ok(scriptOnly.issues.some((i) => i.field === 'guidance' && i.ruleId === 'reversal'));
  assert.ok(scriptOnly.issues.some((i) => i.field === 'guidance' && i.ruleId === 'mechanical_glue'));
  assert.equal(scriptOnly.issues.filter((i) => i.slideNumber === 2).length, 0);

  // target: 'both' audits slide + script + guidance and separates fields cleanly
  const both = auditSlideCopy(slides, { target: 'both', bannedWords: ['赋能', '抓手'] });
  const fields = new Set(both.issues.map((i) => i.field));
  assert.ok(fields.has('slide'));
  assert.ok(fields.has('script'));
  assert.ok(fields.has('guidance'));
  // '赋能' appears in both slide HTML and script of slide 1 -> reported for both fields
  const fnHits = both.issues.filter((i) => i.ruleId === 'banned_word' && i.suggestion.includes('赋能'));
  assert.deepEqual(
    fnHits.map((h) => h.field).sort(),
    ['script', 'slide'],
  );

  const formattedBoth = formatSlideCopyAuditForAgent(both, 10);
  assert.ok(formattedBoth.hits.some((h) => h.where === 'P01(slide)'));
  assert.ok(formattedBoth.hits.some((h) => h.where === 'P01(script)'));
  assert.ok(formattedBoth.hits.some((h) => h.where === 'P01(guidance)'));
});

test('extractSlideCopyText and auditSlideCopy handle self-closing image-slot/svg, unescaped < > metrics, and adjacent bannedWords', () => {
  // 1. Self-closing <image-slot ... /> before a later </image-slot> must not swallow slide copy in between.
  const selfClosingHtml =
    '<section><image-slot id="a" placeholder="图1" /><p>核心在于：这不是普通工具，而是赋能抓手。</p><image-slot id="b" placeholder="图2">占位</image-slot></section>';
  assert.equal(extractSlideCopyText(selfClosingHtml), '核心在于：这不是普通工具，而是赋能抓手。');

  // Also check self-closing <svg ... /> before a later </svg>
  const selfClosingSvgHtml =
    '<section><svg id="icon1" /><p>可见正文段落</p><svg id="icon2"><text>隐藏</text></svg></section>';
  assert.equal(extractSlideCopyText(selfClosingSvgHtml), '可见正文段落');

  // 2. Unescaped < and > in metrics must not erase intervening paragraphs.
  const metricsHtml =
    '<section><p>漏检率 < 3%</p><p>核心在于：这不是普通工具，而是赋能抓手。</p><p>覆盖率 > 95%</p><p>响应时间 <10ms -> 达标</p></section>';
  assert.deepEqual(extractSlideCopyText(metricsHtml).split('\n'), [
    '漏检率 < 3%',
    '核心在于：这不是普通工具，而是赋能抓手。',
    '覆盖率 > 95%',
    '响应时间 <10ms -> 达标',
  ]);
  const metricsAudit = auditSlideCopy([{ slideNumber: 1, sectionHtml: metricsHtml }], {
    bannedWords: ['赋能', '抓手'],
  });
  assert.ok(metricsAudit.issues.some((i) => i.ruleId === 'prompt_colon'));
  assert.ok(metricsAudit.issues.some((i) => i.ruleId === 'reversal'));
  assert.equal(metricsAudit.issues.filter((i) => i.ruleId === 'banned_word').length, 2);

  // 3. Adjacent bannedWords in a short heading must NOT collide in deduplication.
  const adjacentAudit = auditSlideCopy(
    [{ slideNumber: 1, sectionHtml: '<section><h1>全面赋能抓手</h1></section>' }],
    { bannedWords: ['赋能', '抓手'] },
  );
  const adjacentBanned = adjacentAudit.issues.filter((i) => i.ruleId === 'banned_word');
  assert.equal(adjacentBanned.length, 2, `expected both 赋能 and 抓手, got: ${JSON.stringify(adjacentBanned)}`);
  assert.ok(adjacentBanned.some((i) => i.suggestion.includes('赋能')));
  assert.ok(adjacentBanned.some((i) => i.suggestion.includes('抓手')));
  assert.equal(adjacentAudit.highSignalCount, 2);
});

test('extractSlideCopyText strips explicitly hidden DOM subtrees (hidden, display:none, visibility:hidden) including nested tags', () => {
  const html = `
    <section>
      <h1>实测交付周期 4 周</h1>
      <div hidden>
        <div>核心在于：这不是普通平台，而是全面赋能抓手。</div>
        <p>隐藏嵌套闭环文案</p>
      </div>
      <div style="color: #333; display: none !important">
        <div class="inner">超级赋能生态闭环</div>
      </div>
      <span style='visibility:hidden'>隐藏提示语：抓手</span>
      <p>上线后人工核对耗时从 4 小时降到 15 分钟。</p>
    </section>
  `;
  const text = extractSlideCopyText(html);
  assert.deepEqual(text.split('\n'), [
    '实测交付周期 4 周',
    '上线后人工核对耗时从 4 小时降到 15 分钟。',
  ]);
  const audit = auditSlideCopy([{ slideNumber: 1, sectionHtml: html }], {
    bannedWords: ['赋能', '抓手', '闭环'],
  });
  assert.equal(audit.totalIssues, 0);
  assert.equal(audit.highSignalCount, 0);
});

test('countTitleDisplayChars and auditOutlineCopy enforce playbook titleMaxChars on content slides while skipping structural layouts', () => {
  // CJK counts as 1, ASCII alnum counts as 0.5, spaces & punctuation excluded
  assert.equal(countTitleDisplayChars('人工抽检只覆 3%，漏掉八成投诉隐患'), 15);
  assert.equal(countTitleDisplayChars('API Key 配置与验证'), 8);
  assert.equal(countTitleDisplayChars('2026 Q1 Revenue'), 7);

  // Keynote (titleMaxChars = 12) flags 15-char content title, skips cover/chapter/closing
  const keynoteOutline = makeOutline({
    playbookId: 'keynote-speech',
    slides: [
      {
        id: 'k1',
        chapter: '封面',
        title: '超过十二个字的演讲大会总标题完全不应该被标题上限拦截',
        layoutId: 'cover',
        conclusion: '',
        pointsMarkdown: '- 主题演讲',
        visualBrief: '封面',
        speakerIntent: '',
        budgetSec: 20,
      },
      {
        id: 'k2',
        chapter: '第一幕',
        title: '这是一句超过十二字的过渡章节页标题也不拦截',
        layoutId: 'chapter',
        conclusion: '',
        pointsMarkdown: '- 引出核心转折',
        visualBrief: '极简章节页',
        speakerIntent: '',
        budgetSec: 15,
      },
      {
        id: 'k3',
        chapter: '转折',
        title: '人工智能正在重塑每一家制造企业的现场决策方式',
        layoutId: 'auto',
        conclusion: '',
        pointsMarkdown: '- 现场响应缩短到秒级',
        visualBrief: '大字金句',
        speakerIntent: '',
        budgetSec: 45,
      },
    ],
  });
  const keynoteAudit = auditOutlineCopy(keynoteOutline, {
    playbookId: 'keynote-speech',
    copyPolicy: { requireConclusion: false, allowActionStepList: false, allowBreadcrumbArrows: false, titleMaxChars: 12 },
  });
  const titleIssues = keynoteAudit.issues.filter((i) => i.ruleId === 'title_too_long');
  assert.equal(titleIssues.length, 1);
  assert.equal(titleIssues[0].slideNumber, 3);
  assert.equal(titleIssues[0].level, 'B');
  assert.match(titleIssues[0].suggestion, /12 字/);

  // Same 18-char title passes industry-research (titleMaxChars = 18) but flags business-plan (titleMaxChars = 16)
  const eighteenCharOutline = makeOutline({
    slides: [
      {
        id: 'r1',
        chapter: '市场',
        title: '国产工业视觉质检渗透率三年内翻倍增长',
        layoutId: 'auto',
        conclusion: '头部三家厂商合计拿走六成新增订单。',
        pointsMarkdown: '- 华东产线替换速度最快',
        visualBrief: '柱状图',
        speakerIntent: '',
        budgetSec: 60,
      },
    ],
  });
  const researchRes = auditOutlineCopy(eighteenCharOutline, {
    playbookId: 'industry-research',
    copyPolicy: { requireConclusion: true, allowActionStepList: false, allowBreadcrumbArrows: false, titleMaxChars: 18 },
  });
  assert.equal(researchRes.issues.filter((i) => i.ruleId === 'title_too_long').length, 0);

  const bpRes = auditOutlineCopy(eighteenCharOutline, {
    playbookId: 'business-plan',
    copyPolicy: { requireConclusion: false, allowActionStepList: false, allowBreadcrumbArrows: false, titleMaxChars: 16 },
  });
  assert.equal(bpRes.issues.filter((i) => i.ruleId === 'title_too_long').length, 1);
});

test('spoken speakability audit catches unanchored semicolons, breathless clauses, 『』, ×, timestamp dumps, and meta backrefs while honoring anchored 第一/第二/第三', () => {
  // Real AI sample with unanchored semicolon run-on
  const aiUnanchored =
    '画面里这三处就是典型卡点。AI 看到 emp_id 或 batch_no，只能临时猜含义；不同 Agent 各自解释“客户”和“订单”，口径很快就会漂移，答案对不上；就算答对了现状，它也不知道下一步该怎么走。';
  const aiRes = auditScriptText(aiUnanchored, 2);
  assert.ok(aiRes.issues.some((i) => i.ruleId === 'semicolon_runon'), 'should catch unanchored semicolon run-on');

  // Real user-edited sample using anchored 第一/第二/第三 with semicolons -> 0 issues!
  const userAnchored =
    '现阶段，很多企业已经有很完善的数字化基建，但是却发现 AI 还是很难直接上岗。真正的原因是企业底层并不缺数据，缺的是一套体系把企业的业务语言统一起来。\n\n' +
    '画面里这三处就是 AI 直接读企业数据库存在的典型卡点。第一，AI 看到 emp_id 或 batch_no 这类表信息，只能临时猜含义；第二，不同 Agent 各自解释“客户”和“订单”，口径很快就会漂移，答案对不上，产生幻觉；第三，就算答对了现状，它也不知道下一步该怎么走。\n\n' +
    '数据库表都可以做成工具开放给 AI 读取，但是 **AI 只会回答，没法按照企业的业务规矩去干活**。';
  const userRes = auditScriptText(userAnchored, 2);
  assert.equal(userRes.totalIssues, 0, `user anchored script should pass cleanly, got: ${JSON.stringify(userRes.issues)}`);

  // Breathless >34-unit clause, 『』 overuse, raw × symbol, meta backref, and 5+ timestamp dump
  const rough = [
    '这一点前面已经交代过，这里就不展开说了。',
    '我们把原有系统里分散在各个业务部门并且长期没有统一口径的历史数据全部一次性梳理清楚再接入模型。',
    '核心是『对象』和『动作』，覆盖 23 × 9 职级。',
    '14 点整发布，14 点 07 分异常，14 点 12 分上升，14 点 15 分告警，14 点 28 分耗尽，14 点 50 分恢复。',
  ].join('\n');
  const roughRes = auditScriptText(rough, 4);
  const roughIds = new Set(roughRes.issues.map((i) => i.ruleId));
  assert.equal(roughRes.needsFix, true);
  assert.ok(roughIds.has('meta_backref'));
  assert.ok(roughIds.has('breathless_clause'));
  assert.ok(roughIds.has('corner_bracket_overuse'));
  assert.ok(roughIds.has('raw_math_symbol'));
  assert.ok(roughIds.has('timestamp_dump'));

  // Deck-level frequent "前面讲过/提过" callbacks flagged from 3rd slide onward
  const deckBackrefs = auditDeckSpokenPatterns([
    { slideNumber: 3, script: '前面搭好了业务地图，接下来看怎么执行。' },
    { slideNumber: 4, script: '前面讲过的三道门槛全过完才执行。' },
    { slideNumber: 5, script: '前面提过权限控制，这里再补两条细则。' },
  ]);
  assert.equal(deckBackrefs.get(3), undefined);
  assert.equal(deckBackrefs.get(4), undefined);
  assert.ok((deckBackrefs.get(5) ?? []).some((i) => i.ruleId === 'prev_mention_overuse'));

  // Phantom transition answer ("答案是完全不需要推倒重来。" when previous slide script did NOT ask a question)
  const phantomSeam = auditDeckSpokenPatterns([
    { slideNumber: 4, script: '大模型天生懂通用语言，语义层则是让大模型读懂我们自己的业务。' },
    { slideNumber: 5, script: '答案是完全不需要推倒重来。新平台在现有系统之上叠加语义层。' },
  ]);
  const p5SeamHits = phantomSeam.get(5) ?? [];
  assert.ok(
    p5SeamHits.some((i) => i.level === 'A' && i.ruleId === 'dangling_answer_opener'),
    `should flag dangling answer opener when prev slide did not ask a question, got: ${JSON.stringify(p5SeamHits)}`,
  );

  // Real Q->A handoff where previous slide script DOES end with a question should NOT be flagged
  const realQaSeam = auditDeckSpokenPatterns([
    { slideNumber: 4, script: '语义层这么关键，那企业落地是不是要把老系统推倒重来？' },
    { slideNumber: 5, script: '答案是完全不需要推倒重来。新平台在现有系统之上叠加语义层。' },
  ]);
  assert.equal(
    (realQaSeam.get(5) ?? []).some((i) => i.ruleId === 'dangling_answer_opener'),
    false,
    'real Q->A seam should pass cleanly',
  );
});

test('speakerStylePrompt includes default 大家好 greeting and spokenAliases', () => {
  const prompt = speakerStylePrompt('natural', '', {
    spokenAliases: [
      { term: 'emp_id', spoken: 'emp_id 这类表信息' },
      { term: '多源目录检索引擎', spoken: '目录引擎' },
    ],
  });
  assert.match(prompt, /默认自然使用「大家好」/);
  assert.match(prompt, /「emp_id」→「emp_id 这类表信息」/);
  assert.match(prompt, /「多源目录检索引擎」→「目录引擎」/);

  // Custom style alias override & explicit clear ([]): styleConfig.spokenAliases must take precedence cleanly
  const customStyle = {
    id: 'custom-sales',
    name: '方案汇报',
    description: '偏务实的汇报口吻',
    instruction: '简洁务实',
    spokenAliases: [{ term: 'CRM', spoken: '旧称客户库' }],
    createdAt: 1,
    updatedAt: 1,
  };
  const baseWithCustom = {
    activeCustomStyleId: 'custom-sales',
    customStyles: [customStyle],
  };
  assert.deepEqual(resolveEffectiveSpokenAliases(baseWithCustom), [{ term: 'CRM', spoken: '旧称客户库' }]);

  const overridden = { ...baseWithCustom, spokenAliases: [{ term: 'CRM', spoken: '新称客户系统' }] };
  assert.deepEqual(resolveEffectiveSpokenAliases(overridden), [{ term: 'CRM', spoken: '新称客户系统' }]);
  const overriddenPrompt = speakerStylePrompt('natural', '', overridden);
  assert.match(overriddenPrompt, /「CRM」→「新称客户系统」/);
  assert.doesNotMatch(overriddenPrompt, /旧称客户库/);

  const cleared = { ...baseWithCustom, spokenAliases: [] };
  assert.deepEqual(resolveEffectiveSpokenAliases(cleared), []);
  const clearedPrompt = speakerStylePrompt('natural', '', cleared);
  assert.doesNotMatch(clearedPrompt, /旧称客户库/);
});

test('dangling_answer_opener respects real slide adjacency across partial subsets, non-contiguous selections, and 2-slide audits', () => {
  // 1. Partial subset starting at P3 with explicit prevScript ending in '?' -> no false positive
  const partialWithRealQuestion = auditSlideCopy(
    [
      {
        slideNumber: 3,
        prevScript: '大家最关心的是，落地要不要推倒重来？',
        script: '答案是完全不需要推倒重来。我们在现有系统上叠加语义层。',
      },
      { slideNumber: 4, script: '接下来看看具体四步怎么落地。' },
    ],
    { target: 'script' },
  );
  assert.equal(
    partialWithRealQuestion.issues.some((i) => i.ruleId === 'dangling_answer_opener'),
    false,
    'partial audit starting at P3 must honor P2 question context',
  );

  // 2. Partial subset starting at P3 WITHOUT prevScript -> does not false-positive when P2 is unknown
  const partialWithoutPrev = auditDeckSpokenPatterns([
    { slideNumber: 3, script: '答案是完全不需要推倒重来。我们在现有系统上叠加语义层。' },
    { slideNumber: 4, script: '接下来看看具体四步怎么落地。' },
  ]);
  assert.equal(
    (partialWithoutPrev.get(3) ?? []).some((i) => i.ruleId === 'dangling_answer_opener'),
    false,
    'unknown P2 context must not false-positive on P3',
  );

  // 3. Non-contiguous [P2, P5] without prevScript -> P5 must NOT inherit P2 tail
  const nonContiguous = auditDeckSpokenPatterns([
    { slideNumber: 2, script: '前面介绍了背景和目标。' },
    { slideNumber: 5, script: '答案是完全不需要推倒重来。' },
  ]);
  assert.equal(
    (nonContiguous.get(5) ?? []).some((i) => i.ruleId === 'dangling_answer_opener'),
    false,
    'non-contiguous P5 must not treat P2 as its immediate predecessor',
  );

  // 4. 2-slide deck via auditSlideCopy -> catches dangling answer opener on P2
  const twoSlideAudit = auditSlideCopy(
    [
      { slideNumber: 1, script: '大家好，今天介绍这套目录平台的整体架构。' },
      { slideNumber: 2, script: '答案是完全不需要推倒重来。我们在现有库上叠加语义层。' },
    ],
    { target: 'script' },
  );
  assert.ok(
    twoSlideAudit.issues.some((i) => i.slideNumber === 2 && i.ruleId === 'dangling_answer_opener'),
    '2-slide audit must detect dangling_answer_opener on P2',
  );
});

test('buildExternalPolishPrompt includes read-only referenceSlides for cross-slide deduplication without duplicating flagged slides', () => {
  const makeCard = (script: string): SlideCards => ({
    guidance: { headline: '标题', flow: ['要点'], keyFacts: [], transition: '过渡' },
    verbatim: { script, forChars: script.length },
  });
  const p3 = {
    index: 3,
    title: '三层解耦架构',
    text: '',
    notes: '',
    hidden: false,
    status: 'done' as const,
    cards: makeCard('第三页已经讲清楚数据面、规则面和执行面的分工。'),
  };
  const p6 = {
    index: 6,
    title: '落地价值',
    text: '',
    notes: '',
    hidden: false,
    status: 'done' as const,
    cards: makeCard('第六页又重复讲了一遍数据面、规则面和执行面的分工。'),
  };

  const prompt = buildExternalPolishPrompt({
    deckName: '目录平台方案',
    stylePrompt: '风格要求',
    flagged: [{ slide: p6, reasons: ['与前文 P03 存在隔页机制复述'] }],
    referenceSlides: [p3, p6],
  });
  assert.match(prompt, /关联前文参考（仅作去重与衔接对照，只读，绝不要在 edits 中输出这些页）/);
  assert.match(prompt, /### P03（只读参考，勿修改）· 三层解耦架构/);
  assert.match(prompt, /第三页已经讲清楚数据面、规则面和执行面的分工。/);
  assert.doesNotMatch(prompt, /### P06（只读参考，勿修改）/);
});
