import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WHOLE_DECK_CARDS_SCHEMA } from './card-generator';
import { SCRIPT_STYLE, TONE_PROMPTS } from './script-style';
import { DECK_SCRIPTS_SCHEMA, detectScriptQualityIssues } from './studio-ai';
import { buildAgentSystemPrompt } from './studio-agent';
import {
  auditDeckSpokenPatterns,
  auditGuidanceCard,
  auditOutlineCopy,
  auditScriptText,
  formatOutlineCopyAuditForAgent,
  formatScriptCopyAuditForAgent,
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
        title: '录音落盘自动筛查，可疑单 5 分钟推给班组长',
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
        title: '先拿售后组试跑两周，验证后再全员推广',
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
