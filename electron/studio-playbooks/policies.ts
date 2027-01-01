import { tr, translateFor, type Message, type UiLocale } from '../i18n';
import type { BuiltinPlaybookId, DeckDeliveryMode, DeckPlaybookId, SlideChromeMode } from '../types';

export interface PlaybookCopyPolicy {
  /** Whether content slides are expected to carry a bottom conclusion sentence by default. */
  requireConclusion: boolean;
  /** Exempt numbered imperative UI steps ("1. 点击… / 2. 输入…") from isomorphic-bullet warnings. */
  allowActionStepList: boolean;
  /** Allow menu breadcrumb connectors ("设置 ▸ 模型服务" or "A → B") inside step descriptions. */
  allowBreadcrumbArrows: boolean;
  /** Recommended maximum Hanzi/character count for slide titles. */
  titleMaxChars: number;
}

export interface PlaybookGuidanceLabels {
  coachRoleName: string;
  headlineLabel: string;
  headlinePlaceholder: string;
  headlineNoteTag: string;
  flowLabel: string;
  flowEditLabel: string;
  flowNoteTag: string;
  keyFactsLabel: string;
  keyFactsHudBadge?: string;
  keyFactsEditLabel: string;
  keyFactsEmpty: string;
  keyFactsNoteTag: string;
  transitionLabel: string;
  transitionPlaceholder: string;
  transitionNoteTag: string;
  verbatimModeLabel: string;
}

export interface BuiltinPlaybookProfile {
  defaultDeliveryMode: DeckDeliveryMode;
  defaultChromeMode: SlideChromeMode;
  defaultQaSec: number;
  copyPolicy: PlaybookCopyPolicy;
  guidanceLabels: PlaybookGuidanceLabels;
  scriptCoachDirective: string;
  trimHint: string;
}

const SOLUTION_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('汇报答辩教练'); },
  get headlineLabel() { return tr('核心定调'); },
  get headlinePlaceholder() { return tr('一句话点破本页核心判断'); },
  get headlineNoteTag() { return tr('核心定调'); },
  get flowLabel() { return tr('讲解顺序'); },
  get flowEditLabel() { return tr('讲解顺序（每行一条）'); },
  get flowNoteTag() { return tr('讲演脉络'); },
  get keyFactsLabel() { return tr('关键数字 / 口径'); },
  get keyFactsEditLabel() { return tr('关键数字 / 口径备忘（每行一条）'); },
  get keyFactsEmpty() { return tr('（无特定数字备忘）'); },
  get keyFactsNoteTag() { return tr('关键锚点'); },
  get transitionLabel() { return tr('翻页过渡语'); },
  get transitionPlaceholder() { return tr('自然引出下一页的一句过渡语'); },
  get transitionNoteTag() { return tr('翻页过渡'); },
  get verbatimModeLabel() { return tr('口播稿'); },
};

const SHOWCASE_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('产品发布与路演编导'); },
  get headlineLabel() { return tr('亮点体感'); },
  get headlinePlaceholder() { return tr('一句话点出用户最直观的价值体感'); },
  get headlineNoteTag() { return tr('亮点体感'); },
  get flowLabel() { return tr('演绎节奏'); },
  get flowEditLabel() { return tr('演绎推进节奏（每行一条）'); },
  get flowNoteTag() { return tr('演绎节奏'); },
  get keyFactsLabel() { return tr('Demo 切屏 / 指标'); },
  get keyFactsHudBadge() { return tr('演示 / 指标'); },
  get keyFactsEditLabel() { return tr('实机切屏提示 / 核心指标（每行一条）'); },
  get keyFactsEmpty() { return tr('（无切屏或指标提示）'); },
  get keyFactsNoteTag() { return tr('演示与指标锚点'); },
  get transitionLabel() { return tr('串场过渡语'); },
  get transitionPlaceholder() { return tr('引出下一特性或演示环节的过渡语'); },
  get transitionNoteTag() { return tr('串场过渡'); },
  get verbatimModeLabel() { return tr('口播稿'); },
};

const TRAINING_MANUAL_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('实操培训带教讲师'); },
  get headlineLabel() { return tr('本步目标'); },
  get headlinePlaceholder() { return tr('一句话说清本页带学员完成什么操作'); },
  get headlineNoteTag() { return tr('本步目标'); },
  get flowLabel() { return tr('带教口令'); },
  get flowEditLabel() { return tr('操作带教口令（每行一条）'); },
  get flowNoteTag() { return tr('操作口令'); },
  get keyFactsLabel() { return tr('方位 / 防坑 / 停顿'); },
  get keyFactsHudBadge() { return tr('防坑 / 停顿'); },
  get keyFactsEditLabel() { return tr('控件屏幕方位 / 易错提醒 / 停顿跟做点（每行一条）'); },
  get keyFactsEmpty() { return tr('（无额外防坑或停顿提醒）'); },
  get keyFactsNoteTag() { return tr('带教防坑与停顿'); },
  get transitionLabel() { return tr('下一步衔接'); },
  get transitionPlaceholder() { return tr('确认学员完成后切入下一步的衔接语'); },
  get transitionNoteTag() { return tr('下一步衔接'); },
  get verbatimModeLabel() { return tr('带教口播'); },
};

const HANDOUT_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('外发自学文档与备注撰稿'); },
  get headlineLabel() { return tr('本页摘要'); },
  get headlinePlaceholder() { return tr('一句话概括本页核心任务或用途'); },
  get headlineNoteTag() { return tr('本页摘要'); },
  get flowLabel() { return tr('阅读要点'); },
  get flowEditLabel() { return tr('核心步骤 / 阅读要点（每行一条）'); },
  get flowNoteTag() { return tr('核心步骤与要点'); },
  get keyFactsLabel() { return tr('前置 / 注意事项'); },
  get keyFactsHudBadge() { return tr('注意事项'); },
  get keyFactsEditLabel() { return tr('前置条件 / 排错注意事项（每行一条）'); },
  get keyFactsEmpty() { return tr('（无额外前置或注意事项）'); },
  get keyFactsNoteTag() { return tr('前置与注意事项'); },
  get transitionLabel() { return tr('关联指引'); },
  get transitionPlaceholder() { return tr('关联配置或下一环节提示'); },
  get transitionNoteTag() { return tr('关联指引'); },
  get verbatimModeLabel() { return tr('详细备注'); },
};

const BUSINESS_PLAN_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('融资路演与 BP 教练'); },
  get headlineLabel() { return tr('核心投资亮点'); },
  get headlinePlaceholder() { return tr('一句话点透本页打动投资人的硬核判断'); },
  get headlineNoteTag() { return tr('核心投资亮点'); },
  get flowLabel() { return tr('路演推进'); },
  get flowEditLabel() { return tr('路演推进脉络（每行一条）'); },
  get flowNoteTag() { return tr('路演脉络'); },
  get keyFactsLabel() { return tr('财务口径 / 追问防守'); },
  get keyFactsHudBadge() { return tr('口径 / 防守'); },
  get keyFactsEditLabel() { return tr('核心经营财务口径 / 投资人高频追问防守（每行一条）'); },
  get keyFactsEmpty() { return tr('（无额外财务口径或追问备忘）'); },
  get keyFactsNoteTag() { return tr('核心口径与追问防守'); },
  get transitionLabel() { return tr('路演过门语'); },
  get transitionPlaceholder() { return tr('紧扣下一环商业逻辑的过门语'); },
  get transitionNoteTag() { return tr('路演过门'); },
  get verbatimModeLabel() { return tr('路演逐字稿'); },
};

const WORK_REVIEW_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('业务汇报与经营复盘教练'); },
  get headlineLabel() { return tr('本页结论'); },
  get headlinePlaceholder() { return tr('一句话交代指标达成或核心归因'); },
  get headlineNoteTag() { return tr('核心结论'); },
  get flowLabel() { return tr('汇报顺序'); },
  get flowEditLabel() { return tr('汇报推进顺序（每行一条）'); },
  get flowNoteTag() { return tr('汇报脉络'); },
  get keyFactsLabel() { return tr('达成口径 / 波动追问'); },
  get keyFactsHudBadge() { return tr('口径 / 归因'); },
  get keyFactsEditLabel() { return tr('核心达成数字口径 / 管理层高频追问归因（每行一条）'); },
  get keyFactsEmpty() { return tr('（无额外指标口径或归因备忘）'); },
  get keyFactsNoteTag() { return tr('达成口径与波动归因'); },
  get transitionLabel() { return tr('衔接下页'); },
  get transitionPlaceholder() { return tr('由结果/问题自然切入下阶段计划或支持诉求'); },
  get transitionNoteTag() { return tr('衔接下页'); },
  get verbatimModeLabel() { return tr('汇报口播'); },
};

const INDUSTRY_RESEARCH_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('行业研究与咨询分析顾问'); },
  get headlineLabel() { return tr('核心洞察'); },
  get headlinePlaceholder() { return tr('一句话点破本页行业格局或调研判断'); },
  get headlineNoteTag() { return tr('核心洞察'); },
  get flowLabel() { return tr('论证顺序'); },
  get flowEditLabel() { return tr('MECE 论证顺序（每行一条）'); },
  get flowNoteTag() { return tr('论证逻辑'); },
  get keyFactsLabel() { return tr('数据口径 / 出处'); },
  get keyFactsHudBadge() { return tr('口径 / 出处'); },
  get keyFactsEditLabel() { return tr('统计时间窗口、样本量与数据来源（每行一条）'); },
  get keyFactsEmpty() { return tr('（无额外口径或出处备注）'); },
  get keyFactsNoteTag() { return tr('数据口径与出处'); },
  get transitionLabel() { return tr('递进过渡'); },
  get transitionPlaceholder() { return tr('由本页证据引向下一页趋势判断或战略建议'); },
  get transitionNoteTag() { return tr('递进过渡'); },
  get verbatimModeLabel() { return tr('解读口播'); },
};

const KEYNOTE_SPEECH_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('大会主旨演讲导演'); },
  get headlineLabel() { return tr('核心命题'); },
  get headlinePlaceholder() { return tr('本页留给全场听众的一句核心金句'); },
  get headlineNoteTag() { return tr('核心命题'); },
  get flowLabel() { return tr('演说节拍'); },
  get flowEditLabel() { return tr('故事与情绪节拍（每行一条）'); },
  get flowNoteTag() { return tr('演说节拍'); },
  get keyFactsLabel() { return tr('故事细节 / 停顿气口'); },
  get keyFactsHudBadge() { return tr('故事 / 气口'); },
  get keyFactsEditLabel() { return tr('具体案例细节、重读金句与留白停顿提示（每行一条）'); },
  get keyFactsEmpty() { return tr('（无额外故事细节或气口提示）'); },
  get keyFactsNoteTag() { return tr('故事与停顿气口'); },
  get transitionLabel() { return tr('情绪承接'); },
  get transitionPlaceholder() { return tr('带起悬念或情绪转折的下一句开场'); },
  get transitionNoteTag() { return tr('情绪承接'); },
  get verbatimModeLabel() { return tr('演讲逐字稿'); },
};

const TECH_REVIEW_LABELS: PlaybookGuidanceLabels = {
  get coachRoleName() { return tr('技术架构评审教练'); },
  get headlineLabel() { return tr('核心决策'); },
  get headlinePlaceholder() { return tr('一句话明确本页架构权衡或故障根因结论'); },
  get headlineNoteTag() { return tr('核心决策'); },
  get flowLabel() { return tr('推演顺序'); },
  get flowEditLabel() { return tr('技术推演顺序（每行一条）'); },
  get flowNoteTag() { return tr('技术推演'); },
  get keyFactsLabel() { return tr('基线指标 / 同行质询'); },
  get keyFactsHudBadge() { return tr('指标 / 质询'); },
  get keyFactsEditLabel() { return tr('压测基线/SLA口径、备选方案取舍与评审高频质询（每行一条）'); },
  get keyFactsEmpty() { return tr('（无额外基线指标或质询备忘）'); },
  get keyFactsNoteTag() { return tr('基线指标与评审质询'); },
  get transitionLabel() { return tr('推导下页'); },
  get transitionPlaceholder() { return tr('由约束/权衡自然引出实现细节、压测或回滚预案'); },
  get transitionNoteTag() { return tr('推导下页'); },
  get verbatimModeLabel() { return tr('评审口播'); },
};

export const BUILTIN_PLAYBOOK_PROFILES: Readonly<Record<BuiltinPlaybookId, BuiltinPlaybookProfile>> = {
  'solution-pitch': {
    defaultDeliveryMode: 'live-talk',
    defaultChromeMode: 'standard',
    defaultQaSec: 600,
    copyPolicy: {
      requireConclusion: true,
      allowActionStepList: false,
      allowBreadcrumbArrows: false,
      titleMaxChars: 16,
    },
    guidanceLabels: SOLUTION_LABELS,
    scriptCoachDirective: '',
    trimHint: '',
  },
  'product-showcase': {
    defaultDeliveryMode: 'live-talk',
    defaultChromeMode: 'no-conclusion',
    defaultQaSec: 0,
    copyPolicy: {
      requireConclusion: false,
      allowActionStepList: false,
      allowBreadcrumbArrows: false,
      titleMaxChars: 16,
    },
    guidanceLabels: SHOWCASE_LABELS,
    scriptCoachDirective: `## 当前交付与讲稿角色：产品发布与路演布道师（\`playbookId: "product-showcase"\`，\`deliveryMode: "live-talk"\`）
这套文稿采用**台面少字留白、重产品视觉特写**的发布会/产品推介风格，台面故意省去了冗长说明，需要靠主讲人的口播把用户体感与亮点故事讲活：
- \`guidance.headline\`：写最有记忆点的**用户价值体感**（≤24 字，禁“赋能/颠覆”空话）；
- \`guidance.flow\`：按「痛点场景共鸣 → 核心特性破局 → 实际体验变化」列出 2～3 个**演绎节奏落点**；
- \`guidance.keyFacts\`：专门提醒**「实机 Demo 切屏时机 / 内嵌视频播放口令 / 不可说错的核心性能指标」**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：富有节奏感的亮点串场词；
- \`script\`：用**有画面感、真诚自信的产品主讲人口吻**把台面极简短句背后的真实使用场景、交互爽点和数据对比讲透，绝不照念卡片标题，也绝不写成卖课喊麦腔。`,
    trimHint:
      '\n\n【产品介绍/路演取舍准则】：开场一句话定位、核心主打 Hero 亮点页、关键实机演示页与收尾行动页标为 must（必讲）；补充细节矩阵、次要对比或扩展生态页标为 optional（超时可一句话带过）。',
  },
  'user-manual': {
    defaultDeliveryMode: 'training',
    defaultChromeMode: 'compact',
    defaultQaSec: 0,
    copyPolicy: {
      requireConclusion: false,
      allowActionStepList: true,
      allowBreadcrumbArrows: true,
      titleMaxChars: 20,
    },
    guidanceLabels: TRAINING_MANUAL_LABELS,
    scriptCoachDirective: '',
    trimHint:
      '\n\n【实操手册/培训取舍准则】：前置环境配置与打通核心主流程的必做步骤页标为 must（必讲）；高频排错与常规步骤标为 normal；快捷键汇总、进阶个性化配置或次要扩展技巧页标为 optional（时间紧时一句话提示课后看手册即可）。',
  },
  'business-plan': {
    defaultDeliveryMode: 'live-talk',
    defaultChromeMode: 'no-conclusion',
    defaultQaSec: 600,
    copyPolicy: {
      requireConclusion: false,
      allowActionStepList: false,
      allowBreadcrumbArrows: false,
      titleMaxChars: 16,
    },
    guidanceLabels: BUSINESS_PLAN_LABELS,
    scriptCoachDirective: `## 当前交付与讲稿角色：创始人融资路演与 BP 教练（\`playbookId: "business-plan"\`，\`deliveryMode: "live-talk"\`）
主讲人正在向投资人或立项投委会做**高密度、重算账逻辑与商业确定性的融资/商业计划书路演**，提词浮窗需要在扫一眼时稳住关键财务口径与追问防线：
- \`guidance.headline\`：写一句话最打动投资人的**核心投资亮点或底层商业判断**（≤24 字，禁“万亿蓝海/颠覆行业”空话）；
- \`guidance.flow\`：按「真实痛点与时机 → 算账逻辑或验证数据 → 商业壁垒与增长确定性」列出 2～3 个**路演推进落点**；
- \`guidance.keyFacts\`：专门提示**「绝不能说错的核心经营/财务口径（客单价、毛利、LTV/CAC、TAM 测算底数、融资金额）+ 投资人在本页最可能打断追问的防守要点」**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：紧扣商业因果链的自然过门句；
- \`script\`：采用**真诚笃定、对一线业务与单位经济账本烂熟于胸的创始人路演口吻**，用真实客户案例、自下而上的算账过程和已验证数据说话，坦诚交代前提假设，绝不喊空洞口号或照念台面标题。`,
    trimHint:
      '\n\n【商业计划书/融资路演取舍准则】：开场一句话定位、核心痛点与 Why Now、产品验证/Traction 核心数据页、商业模式与单位经济账、核心团队及本轮融资诉求页标为 must（必讲）；宏观行业背景铺垫、次要功能细节或远期生态扩展页标为 optional（投资人赶时间时可一句话带过，留出充足问答互动时间）。',
  },
  'work-review': {
    defaultDeliveryMode: 'live-talk',
    defaultChromeMode: 'standard',
    defaultQaSec: 300,
    copyPolicy: {
      requireConclusion: true,
      allowActionStepList: false,
      allowBreadcrumbArrows: false,
      titleMaxChars: 16,
    },
    guidanceLabels: WORK_REVIEW_LABELS,
    scriptCoachDirective: `## 当前交付与讲稿角色：内部业务汇报与经营复盘教练（\`playbookId: "work-review"\`，\`deliveryMode: "live-talk"\`）
主讲人正在向内部管理层或跨部门团队做**周/月/季报、QBR、OKR 复盘或年终总结汇报**，提词浮窗需要在扫一眼时稳住目标对账、偏差归因与拍板诉求：
- \`guidance.headline\`：一句话直给本页**目标达成结果或关键归因判断**（≤24 字，不绕弯子不报喜不报忧）；
- \`guidance.flow\`：按「目标 vs 实际达成 → 正负向拆解归因 → 纠偏动作或下周期计划」列出 2～3 个**汇报推进落点**；
- \`guidance.keyFacts\`：专门提示**「绝不能念错的达成率/同比环比口径 + 老板在本页最可能追问的缺口原因与所需资源支持」**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：自然引出下一模块或拍板决策项的衔接语；
- \`script\`：采用**坦诚、务实、对业务数字烂熟于胸的内部团队负责人汇报口吻**，先交结果再讲原因，有缺口直说根因与抓手，绝不套用外部售前推销词或政企公文免责腔。`,
    trimHint:
      '\n\n【工作汇报/经营复盘取舍准则】：核心 KPI/OKR 达成一页总览、关键成果定量归因、未达标项根因与纠偏动作、下阶段重点目标及需拍板支持事项标为 must（必讲）；常规过程流水、细分背景或零散进展标为 optional（会议超时时一句话带过，留足管理层讨论与拍板时间）。',
  },
  'industry-research': {
    defaultDeliveryMode: 'handout',
    defaultChromeMode: 'standard',
    defaultQaSec: 0,
    copyPolicy: {
      requireConclusion: true,
      allowActionStepList: false,
      allowBreadcrumbArrows: false,
      titleMaxChars: 18,
    },
    guidanceLabels: INDUSTRY_RESEARCH_LABELS,
    scriptCoachDirective: `## 当前交付与讲稿角色：行业研究与咨询分析顾问（\`playbookId: "industry-research"\`，\`deliveryMode: "live-talk"\`）
主讲人正在向决策层或研究团队解读**行业研究、市场调研或竞品深度分析报告**，提词浮窗需要守住客观中立与数据出处严谨性：
- \`guidance.headline\`：用一句**结论先行（Action Title）的客观洞察**概括本页发现（≤24 字）；
- \`guidance.flow\`：按 MECE 逻辑列出 2～3 个**证据递进落点**（宏观/结构数据 → 竞品或样本分化 → 趋势推演）；
- \`guidance.keyFacts\`：专门提示**「统计时间窗口、样本量、权威数据来源及需明确交代的测算前提」**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：紧扣研究逻辑链的自然递进过门语；
- \`script\`：采用**冷静、客观、论据扎实的行业分析师/咨询顾问口吻**，明确区分已验证事实与趋势判断，严格忠实于材料中的数据与来源口径，绝不编造统计数字或写成产品软文推销腔。`,
    trimHint:
      '\n\n【行业研究/调研报告取舍准则】：执行摘要（Executive Summary）、核心市场规模与竞争格局判断、关键竞品/用户调研发现及战略建议页标为 must（必讲）；细分数据附表、调研方法论说明或背景名词页标为 optional（超时时引导听众会后参阅阅读版备注）。',
  },
  'keynote-speech': {
    defaultDeliveryMode: 'live-talk',
    defaultChromeMode: 'no-conclusion',
    defaultQaSec: 0,
    copyPolicy: {
      requireConclusion: false,
      allowActionStepList: false,
      allowBreadcrumbArrows: false,
      titleMaxChars: 12,
    },
    guidanceLabels: KEYNOTE_SPEECH_LABELS,
    scriptCoachDirective: `## 当前交付与讲稿角色：大会主旨演讲与 Keynote 导演（\`playbookId: "keynote-speech"\`，\`deliveryMode: "live-talk"\`）
这套文稿遵循**「一页一念」极简大屏美学**，台面只留一句金句、一个大数字或一张强冲击画面，**85% 的故事、场景细节与情绪推进全部依靠提词逐字稿演绎**：
- \`guidance.headline\`：写本页要钉在听众脑海里的**唯一核心命题**（≤20 字）；
- \`guidance.flow\`：按「具体场景/故事切入 → 冲突转折 → 观点点睛」列出 2～3 个**演说节拍**；
- \`guidance.keyFacts\`：专门提示**「真实人物/案例细节、关键重读金句、需要刻意停顿 1～2 秒让大屏画面说话的气口」**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：带悬念或情绪递进的下一句开场衔接；
- \`script\`：采用**松弛笃定、有画面感和呼吸节奏的大会演讲者口吻**，短句为主、善用具体故事和反常识观察引发共鸣，自然留出气口换行，绝不照念大屏字，也绝不写成官僚汇报或卖课喊麦腔。`,
    trimHint:
      '\n\n【主题演讲/Keynote 取舍准则】：开场钩子、核心主命题揭示、最具感染力的代表故事页与收尾行动号召页标为 must（必讲）；次要佐证案例或过渡铺垫页标为 optional（临场压时长时可顺畅跳过，保住主线情绪完整）。',
  },
  'tech-review': {
    defaultDeliveryMode: 'live-talk',
    defaultChromeMode: 'standard',
    defaultQaSec: 600,
    copyPolicy: {
      requireConclusion: false,
      allowActionStepList: false,
      allowBreadcrumbArrows: false,
      titleMaxChars: 16,
    },
    guidanceLabels: TECH_REVIEW_LABELS,
    scriptCoachDirective: `## 当前交付与讲稿角色：技术架构与方案评审教练（\`playbookId: "tech-review"\`，\`deliveryMode: "live-talk"\`）
主讲人正在面向工程师同行与技术委员会做**技术方案评审（RFC）、架构设计、性能优化或故障复盘（Postmortem）**，提词浮窗需要在高频技术质询下守住边界、指标与权衡依据：
- \`guidance.headline\`：一句话点清本页**核心架构决策、取舍结论或故障根因**（≤24 字）；
- \`guidance.flow\`：按「约束/现状瓶颈 → 方案权衡（Trade-offs）→ 指标验证或容灾回滚」列出 2～3 个**技术推演落点**；
- \`guidance.keyFacts\`：专门提示**「压测基线（QPS/P99/容量/SLA）、放弃备选方案的具体原因、灰度监控与回滚阈值（或故障时间线关键节点）」**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：紧扣工程因果推导的衔接语；
- \`script\`：采用**严谨克制、实事求是的资深工程师同行评审口吻**，明确 Goals/Non-Goals 与已知局限，坦诚讲清 Trade-off 代价；若为故障复盘则坚持 Blameless 客观还原时间线、根因链与可执行 Action Items，严禁任何售前营销词或空洞口号。`,
    trimHint:
      '\n\n【技术方案评审/故障复盘取舍准则】：Goals/Non-Goals 与系统约束、核心架构与 Option A/B/C Trade-off 权衡表、关键压测基线及灰度/回滚预案（或故障时间线、根因链与 P0 防护 Action Items）标为 must（必讲）；次要模块实现细节、历史演进背景或远期二期规划标为 optional（评审超时时留作 RFC 文档细读）。',
  },
};

export const BUILTIN_PLAYBOOK_COPY_POLICIES: Readonly<Record<BuiltinPlaybookId, PlaybookCopyPolicy>> = {
  'solution-pitch': BUILTIN_PLAYBOOK_PROFILES['solution-pitch'].copyPolicy,
  'product-showcase': BUILTIN_PLAYBOOK_PROFILES['product-showcase'].copyPolicy,
  'user-manual': BUILTIN_PLAYBOOK_PROFILES['user-manual'].copyPolicy,
  'business-plan': BUILTIN_PLAYBOOK_PROFILES['business-plan'].copyPolicy,
  'work-review': BUILTIN_PLAYBOOK_PROFILES['work-review'].copyPolicy,
  'industry-research': BUILTIN_PLAYBOOK_PROFILES['industry-research'].copyPolicy,
  'keynote-speech': BUILTIN_PLAYBOOK_PROFILES['keynote-speech'].copyPolicy,
  'tech-review': BUILTIN_PLAYBOOK_PROFILES['tech-review'].copyPolicy,
};

function isBuiltinPlaybookKey(raw: string): raw is BuiltinPlaybookId {
  return Object.prototype.hasOwnProperty.call(BUILTIN_PLAYBOOK_PROFILES, raw);
}

/**
 * Pure browser/Node-safe lookup for built-in Playbook copy policies.
 * Custom playbooks pass their manifest `copyPolicy` explicitly via audit options.
 */
export function getBuiltinOrDefaultCopyPolicy(playbookId?: unknown): PlaybookCopyPolicy {
  if (typeof playbookId === 'string') {
    const trimmed = playbookId.trim();
    if (isBuiltinPlaybookKey(trimmed)) {
      return BUILTIN_PLAYBOOK_PROFILES[trimmed].copyPolicy;
    }
  }
  return BUILTIN_PLAYBOOK_PROFILES['solution-pitch'].copyPolicy;
}

/**
 * Default Q&A budget (seconds) for a playbook when the outline author omits `qaSec`.
 * Built-in defaults match their presentation cadence; custom playbooks default to 0.
 */
export function getDefaultPlaybookQaSec(playbookId?: DeckPlaybookId | string | null): number {
  const raw = typeof playbookId === 'string' ? playbookId.trim() : '';
  if (!raw) return BUILTIN_PLAYBOOK_PROFILES['solution-pitch'].defaultQaSec;
  if (isBuiltinPlaybookKey(raw)) return BUILTIN_PLAYBOOK_PROFILES[raw].defaultQaSec;
  return 0;
}

export function resolveEffectivePlaybookProfile(
  playbookId?: DeckPlaybookId | string | null,
  deliveryMode?: DeckDeliveryMode | string | null,
): {
  playbookKey: BuiltinPlaybookId;
  deliveryMode: DeckDeliveryMode;
  defaultChromeMode: SlideChromeMode;
  defaultQaSec: number;
  copyPolicy: PlaybookCopyPolicy;
} {
  const rawPb = typeof playbookId === 'string' ? playbookId.trim() : '';
  const playbookKey: BuiltinPlaybookId = isBuiltinPlaybookKey(rawPb) ? rawPb : 'solution-pitch';
  const profile = BUILTIN_PLAYBOOK_PROFILES[playbookKey];
  const rawMode = typeof deliveryMode === 'string' ? deliveryMode.trim() : '';
  const resolvedMode: DeckDeliveryMode =
    rawMode === 'live-talk' || rawMode === 'training' || rawMode === 'handout'
      ? rawMode
      : profile.defaultDeliveryMode;
  return {
    playbookKey,
    deliveryMode: resolvedMode,
    defaultChromeMode: profile.defaultChromeMode,
    defaultQaSec: profile.defaultQaSec,
    copyPolicy: profile.copyPolicy,
  };
}

/**
 * Pure browser/Node-safe UI & Speaker Notes field labels adapted to Playbook + deliveryMode.
 * When omitted or `solution-pitch` + `live-talk`, returns the exact historical labels.
 */
export function getPlaybookGuidanceLabels(
  playbookId?: DeckPlaybookId | string | null,
  deliveryMode?: DeckDeliveryMode | string | null,
): PlaybookGuidanceLabels {
  const { playbookKey, deliveryMode: mode } = resolveEffectivePlaybookProfile(playbookId, deliveryMode);
  if (mode === 'handout') return HANDOUT_LABELS;
  if (mode === 'training') return TRAINING_MANUAL_LABELS;
  return BUILTIN_PLAYBOOK_PROFILES[playbookKey].guidanceLabels;
}

const NOTE_TAG_KEYS: Record<string, readonly [Message, Message, Message, Message]> = {
  handout: ['本页摘要', '核心步骤与要点', '前置与注意事项', '关联指引'],
  training: ['本步目标', '操作口令', '带教防坑与停顿', '下一步衔接'],
  'solution-pitch': ['核心定调', '讲演脉络', '关键锚点', '翻页过渡'],
  'product-showcase': ['亮点体感', '演绎节奏', '演示与指标锚点', '串场过渡'],
  'business-plan': ['核心投资亮点', '路演脉络', '核心口径与追问防守', '路演过门'],
  'work-review': ['核心结论', '汇报脉络', '达成口径与波动归因', '衔接下页'],
  'industry-research': ['核心洞察', '论证逻辑', '数据口径与出处', '递进过渡'],
  'keynote-speech': ['核心命题', '演说节拍', '故事与停顿气口', '情绪承接'],
  'tech-review': ['核心决策', '技术推演', '基线指标与评审质询', '推导下页'],
};

export function getPlaybookNoteTags(
  playbookId: DeckPlaybookId | string | null | undefined,
  deliveryMode: DeckDeliveryMode | string | null | undefined,
  language: UiLocale,
): Pick<PlaybookGuidanceLabels, 'headlineNoteTag' | 'flowNoteTag' | 'keyFactsNoteTag' | 'transitionNoteTag'> {
  const { playbookKey, deliveryMode: mode } = resolveEffectivePlaybookProfile(playbookId, deliveryMode);
  const keys =
    mode === 'handout'
      ? NOTE_TAG_KEYS.handout
      : mode === 'training'
        ? NOTE_TAG_KEYS.training
        : NOTE_TAG_KEYS[playbookKey] ?? NOTE_TAG_KEYS['solution-pitch'];
  return {
    headlineNoteTag: translateFor(language, keys[0]),
    flowNoteTag: translateFor(language, keys[1]),
    keyFactsNoteTag: translateFor(language, keys[2]),
    transitionNoteTag: translateFor(language, keys[3]),
  };
}

/**
 * Deck-wide static coach persona & `guidance` slot mapping directive injected into `staticPrefix`
 * so `SYSTEM_PROMPT` and JSON schemas remain 100% byte-identical across all decks and turns.
 * Returns empty string for default `solution-pitch` + `live-talk` to preserve legacy prompt prefixes.
 */
export function buildPlaybookScriptCoachDirective(
  playbookId?: DeckPlaybookId | string | null,
  deliveryMode?: DeckDeliveryMode | string | null,
): string {
  const { playbookKey, deliveryMode: mode } = resolveEffectivePlaybookProfile(playbookId, deliveryMode);

  if (mode === 'handout' && playbookKey === 'industry-research') {
    return `## 当前交付与讲稿角色：行业研究外发阅读版与分析备注撰稿（\`deliveryMode: "handout"\`，体裁 \`${playbookId || 'industry-research'}\`）
这份研究报告主要用于**脱离现场主讲人、发给管理层或决策读者独立研读**，你撰写的 \`script\` 与 \`guidance\` 将直接写入导出 PPTX 的原生演讲者备注（Speaker Notes）：
- \`guidance.headline\`：用一句**结论先行（Action Title）的核心洞察**概括本页判断（≤25 字）；
- \`guidance.flow\`：按 MECE 逻辑列出本页 2～3 条核心证据与推演要点；
- \`guidance.keyFacts\`：专门列出**统计时间窗口、样本量、权威数据出处与测算假设前提**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：写明本页结论如何承接下一章节的格局判断或战略建议；
- \`script\`：写成**客观克制、自解释完整的书面研究解读备注**（去掉口头寒暄，完整补充台面放不下的指标口径、样本分层、竞品对比依据与方法论边界；保持自然分段与去 AI 味，绝不杜撰未提供数据）。`;
  }

  if (mode === 'handout') {
    return `## 当前交付与讲稿角色：外发自学文档与演讲者备注模式（\`deliveryMode: "handout"\`，体裁 \`${playbookId || playbookKey}\`）
这份文稿主要用于**脱离现场主讲人、发给读者/用户独立阅读或作为操作参考手册**，你撰写的 \`script\` 与 \`guidance\` 将直接写入导出 PPTX 的原生演讲者备注（Speaker Notes）：
- \`guidance.headline\`：写清本页一句话摘要或任务目的（≤25 字）；
- \`guidance.flow\`：列出本页 2～3 条核心阅读要点或关键操作步骤；
- \`guidance.keyFacts\`：专门列出**前置准备条件、必填参数口径或极易踩坑的注意事项**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：写关联章节或完成后下一步操作指引（无则简短收口）；
- \`script\`：写成**平实清晰、自解释完整的书面/半口语补充说明**（去掉寒暄与客套开场，完整补充台面放不下的操作前提、精确菜单/按钮原文、预期状态反馈与常见报错处理；保持自然分段与直白去 AI 味，不编造事实）。`;
  }

  if (playbookKey === 'user-manual' || mode === 'training') {
    return `## 当前交付与讲稿角色：实操培训带教讲师（\`playbookId: "${playbookId || 'user-manual'}"\`，\`deliveryMode: "training"\`）
主讲人正在现场或线上**带教学员一步步上手操作软件/系统**，提词浮窗需要在讲师余光扫一眼时给出精准带教提示：
- \`guidance.headline\`：写明**本步操作目标**（如「配好 API Key 并跑通首次连通测试」，≤24 字）；
- \`guidance.flow\`：按操作先后列出 2～3 步**清晰带教口令**（每步 ≤12 字，动作明确）；
- \`guidance.keyFacts\`：专门输出**「按钮屏幕方位（如右上角齿轮）+ 学员最易点错的防坑提醒 + 停顿等待跟做提示（如停 5 秒确认绿标）」**（最多 4 条，每条 ≤16 字）；
- \`guidance.transition\`：确认大家跟上后切入下一步的自然衔接话术；
- \`script\`：采用**耐心、口令清晰、带画面方位引导的真人培训讲师口吻**（如“大家看屏幕右上角【设置】…”），所有菜单名、按钮名与快捷键必须 100% 忠于页面原文，绝不编造不存在的控件，也不写 \`（指左侧）\` 等舞台括号。`;
  }

  return BUILTIN_PLAYBOOK_PROFILES[playbookKey].scriptCoachDirective;
}

/**
 * Genre-specific user-tail addendum for `generateTrims` so `TRIM_PROMPT` stays 100% static.
 */
export function buildPlaybookTrimHint(
  playbookId?: DeckPlaybookId | string | null,
  deliveryMode?: DeckDeliveryMode | string | null,
): string {
  const { playbookKey, deliveryMode: mode } = resolveEffectivePlaybookProfile(playbookId, deliveryMode);
  if (playbookKey === 'user-manual' || mode === 'training') {
    return BUILTIN_PLAYBOOK_PROFILES['user-manual'].trimHint;
  }
  return BUILTIN_PLAYBOOK_PROFILES[playbookKey].trimHint;
}
