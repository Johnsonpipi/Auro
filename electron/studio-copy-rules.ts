import {
  getBuiltinOrDefaultCopyPolicy,
  type PlaybookCopyPolicy,
} from './studio-playbooks/policies';
import type { DeckPlaybookId, SlideArchetype, StudioOutline, StudioOutlineSlide } from './types';

/**
 * Cross-genre universal syntactic anti-AI rules (shared across solution pitches,
 * product showcases, user manuals, and custom playbooks).
 */
export const UNIVERSAL_ANTI_AI_RULES = `2. **直白去 AI 味硬规矩（只盯高信号句法病灶，同时守住信息守恒）**：
   - **禁翻案腔**：不写「不是 A，而是 B」「并非……而是……」「与其说……不如说……」「看似……实则……」「不在于……而在于……」，**直接正面下判断**（被否定面若含关键边界，平实并列保留，如「挂在现有系统外层跑，不动原库」）。
   - **禁提示语冒号与起手式**：不写「核心在于：」「关键是：」「一句话总结：」「原因如下：」「说白了，」「先说结论，」，删掉壳子直接写结论。
   - **禁长定语与翻译腔壳**：中心词前不堆超过 15 字的长定语或连续两个「的」；不写「对于……来说」「就……而言」「在……方面」「当……时，」（操作手册中确需描述界面触发条件除外），把对象放回主语位拆成短句。
   - **禁顿号连串过密**：单句内顿号不超过 2 个（不堆「覆盖采集、清洗、建模、治理、编排、审计全流程」），合并概括或拆成具体动作。
   - **全篇锁死同一个原名（禁同义重命名）**：同一个系统、产品、界面模块或动作全篇用同一个大白话原名，绝不为了避重复轮换叫「底座 / 中枢 / 引擎 / 基座 / 范式」或「提升 / 提高 / 增强 / 优化」。
   - **打破机械同构三连**：非编号操作步骤页的相邻要点不逐字复刻同一句法骨架（如连续三条全是「通过 X 实现 Y，助力 Z」），按事实本身写；少用装饰性破折号（\`——\`），不用「像一位永不疲倦的超级大脑/智慧导师」类拟人空喻。
   - **信息守恒与反误伤**：保留具体数字、时间、比例、清晰编号、精确控件名称与限定词（「约 / 可能 / 试点阶段」绝不改成绝对断言），绝不为了口语化删减实质事实。`;

/**
 * Static writing & speakable-structure rules for PPT outlines (Stage 1).
 * Kept 100% static so provider KV-caches stay byte-identical across turns.
 */
export const OUTLINE_COPY_RULES = `## 大纲文案与脱稿结构铁律（直观易懂 · 去 AI 味 · 随体裁自适应）
每页大纲的目标是让主讲人或读者**一秒抓住核心重点，扫一眼标题和结构就能顺畅开口讲人话或照着操作**：
1. **槽位明确分工，随当前体裁（Playbook）自适应，严禁标题和结论互抄**：
   - \`title\`：按当前生效体裁起名——方案汇报写带主语和动词的直接业务判断（≤16 字，例：✅「人工对账卡住交付，一单平均耗 2 天」；❌「传统业务流程痛点与效率瓶颈剖析」）；商业计划书（BP）写投资人扫一眼记住的算账结论或硬核验证判断（≤16 字，例：「付费转化率 11.4%，单客 4 个月回本」）；产品介绍写高记忆点能力定调或用户体感短句（≤14 字）；操作手册直指当前任务或步骤目标（≤20 字，例：「步骤 2：填写模型 API Key 并验证连通性」）。
   - \`pointsMarkdown\`（忠实保留真实条数/层数/表格/步骤）：禁写「构建…体系 / 打造…生态 / 完善…机制 / 形成…闭环」类悬空口号。方案汇报页采用「**2～5 字短锚点**：一句带主语动作的白话事实」（痛点走「以前怎么干 → 卡在哪 → 代价」，方案走「输入 → 系统动作 → 结果」，对比直给「旧做法 vs 新做法」）；商业计划书页直给自下而上的市场算账、单位经济模型（LTV/CAC/回本周期）、壁垒证据与融资里程碑；产品介绍页提炼极简特性短句与关键指标；操作手册页采用编号步骤写清「点哪里/填什么 → 预期界面反馈」（控件原名加 \`【...】\`，菜单路径用 \`▸\` 连接）。
   - \`conclusion\`：**禁止把 \`title\` 换词复述一遍**；方案汇报页写讲完本页后听众该带走的一句实话或过门句（≤28 字）；商业计划书、产品特写页与操作手册步骤页若无需底部横幅可留空 \`""\`（配合 \`chromeMode: "no-conclusion"\` 或 \`"compact"\` 释放核心数字与大画面空间）。
   - \`chapter\`（≤8 字）：按当前体裁自然推进（方案按听众问题链、BP 按创投决策逻辑链、产品按场景与亮点体验流、手册按上手任务流），告别「背景与趋势 / 痛点与挑战 / 价值展望」空洞八股目录。
${UNIVERSAL_ANTI_AI_RULES}`;

/**
 * Static copy-fidelity rule for Stage 2 HTML slide generation (`SLIDE_FILL_SYSTEM_PROMPT`).
 * Prevents the slide generator from "polishing" plain outline copy back into AI clichés.
 */
export const SLIDE_COPY_FIDELITY_RULE = `5. **白话保真，严禁把大纲润色回 AI 腔**：
   - 填入卡片标题、正文、结论条的文字必须保留大纲的直白人话与原词，**严禁二次“拔高”成四字口号、翻案腔（「不是……而是……」「并非……而是……」）、提示语冒号（「核心在于：」「关键是：」）、空心公文句（「构建…体系 / 打造…生态」）、过长前置定语或三连同骨架排比句**。
   - 同一页里指代同一系统或概念只用同一个原名，不轮换「底座 / 中枢 / 引擎 / 范式」；不写装饰性破折号（\`——\`）和拟人空喻；保留大纲里的真实数字、限定词和动作主语，让讲演者看着页面就能顺畅脱稿讲。`;

/**
 * Concise copy-fidelity rule for `editableFrame` fast-path structural slides (cover / chapter / closing).
 */
export const FIXED_FRAME_COPY_RULE =
  '文案必须白话保真：直接沿用大纲的平实原词与真实业务信息，严禁润色成翻案腔（「不是…而是…」）、空洞四字口号或「构建…体系 / 赋能新范式」类 AI 套话。';

/**
 * Static anti-AI-tone & natural-speech rules shared by all oral script generators and polishers.
 */
export const SCRIPT_ANTI_AI_RULES = `- **直白去 AI 腔（像真人在会议室张嘴说话，绝不写书面报告体）**：
  - **禁翻案腔**：不写「不是 A，而是 B」「并非……而是……」「与其说……不如说……」「看似……实则……」，直接正面给判断（需要讲清边界时平实并列说，如「挂在现有系统外层跑，不动原库」）。
  - **禁提示语壳与播音起手式**：不写「核心在于：」「关键是：」「一句话总结：」「原因如下：」「说白了，」「说穿了，」「先说结论，」「换句话说，」「简单来说，」「值得注意的是，」「需要强调的是，」「不难发现，」「更重要的是，」，删掉壳子直接讲内容。
  - **禁书面翻译腔与公文路标**：不堆超过 15 字的长前置定语，不写「对于……来说」「就……而言」「在……方面」，不在段首写「然而，」「因此，」「此外，」「与此同时，」「综上所述，」，拆成主谓宾短句直说。
  - **禁顿号连串、破折号泛滥与空心口号**：单句内顿号不超过 2 个（嘴上念不顺的词串直接拆成动作）；口播正文**尽量不用破折号（\`——\`）**，用逗号、句号或自然换气断开；禁写「构建…体系 / 打造…生态 / 完善…机制 / 形成…闭环」类空心公文句和「像一位永不疲倦的助手/导师」类拟人空喻。
  - **全篇锁死同一个原名（禁同义重命名）**：同一个系统、产品或动作全篇坚持叫同一个大白话原名，不为了避重复轮换「底座 / 中枢 / 引擎 / 基座 / 范式」或「提升 / 提高 / 增强 / 优化」。
  - **打破机械排比、自问自答、连续报数与页尾报幕**：不连续三句复刻同一句法骨架；全篇自问自答（「这背后的原因是什么呢？」「这意味着什么呢？」）克制在 0～2 处；不要连续 3 页以上都用「顺着看 + 第一/第二/第三」导游报数，案例页直接讲真实业务故事动线，**严禁把「原状 / 动作 / 变化 / 业务变化 / 右边第一条」这类大纲结构标签当台词念出来**；全篇至少一半以上内容页在结论落地处干脆收住，**绝不每页末尾都加「我们看下一页 / 我们往下看 / 接下来我们看…」式报幕预告**；换新话题直接切入画面和事实，不用「这也解释了为什么……」「顺着这个逻辑……」硬粘连，尾页真诚致谢绝不说「感谢聆听」。
  - **信息守恒**：去掉 AI 腔时完整保留真实数字、时间、比例与限定词（「约 / 可能 / 试点阶段」绝不改成绝对断言）。`;

export type OutlineCopyIssueLevel = 'A' | 'B';

export type OutlineCopyRuleId =
  | 'reversal'
  | 'prompt_colon'
  | 'comma_prompt_shell'
  | 'mechanical_glue'
  | 'opener'
  | 'when_clause'
  | 'topic_shell'
  | 'leading_connector'
  | 'dense_enum'
  | 'long_modifier'
  | 'anthropomorphic'
  | 'hollow_slogan'
  | 'dash_overuse'
  | 'synonym_cycling'
  | 'title_conclusion_dup'
  | 'title_too_long'
  | 'isomorphic_bullets'
  | 'rhetorical_qa_overuse'
  | 'repeated_opener'
  | 'outline_label_leak'
  | 'cliche_closing'
  | 'trailer_overuse'
  | 'list_tour_overuse'
  | 'meta_backref'
  | 'semicolon_runon'
  | 'breathless_clause'
  | 'corner_bracket_overuse'
  | 'raw_math_symbol'
  | 'timestamp_dump'
  | 'prev_mention_overuse'
  | 'dangling_answer_opener'
  | 'banned_word';

export interface OutlineCopyIssue {
  level: OutlineCopyIssueLevel;
  ruleId: OutlineCopyRuleId;
  ruleName: string;
  /** 1-based slide number, or null for global outline fields. */
  slideNumber: number | null;
  field:
    | 'positioning'
    | 'coreBase'
    | 'title'
    | 'conclusion'
    | 'pointsMarkdown'
    | 'slide'
    | 'script'
    | 'guidance'
    | 'outline';
  excerpt: string;
  suggestion: string;
}

export interface OutlineCopyAuditResult {
  totalIssues: number;
  highSignalCount: number;
  needsFix: boolean;
  issues: OutlineCopyIssue[];
}

interface RegexRuleDef {
  level: OutlineCopyIssueLevel;
  ruleId: OutlineCopyRuleId;
  ruleName: string;
  pattern: RegExp;
  suggestion: string;
}

const REGEX_RULES: RegexRuleDef[] = [
  {
    level: 'A',
    ruleId: 'reversal',
    ruleName: '翻案腔',
    pattern:
      /(?:不是|并非|不在于|与其说)[^，。！？\n]{1,22}[，、]?(?:而是|而在于|不如说)|(?:看似|表面(?:上)?)[^，。！？\n]{1,18}[，]?(?:实则|其实|实际上)/g,
    suggestion: '删掉虚立的反面壳子，直接正面给判断（若反面含边界条件，平实并列保留）',
  },
  {
    level: 'A',
    ruleId: 'prompt_colon',
    ruleName: '提示语冒号',
    pattern:
      /(?:一句话(?:总结|说|概括)|简单说|说白了|总结|小结|结论|核心(?:是|在于|观点)?|关键(?:是|在于)?|重点(?:是)?|原因(?:如下|有|在于)?|问题(?:是|在于)?|答案(?:是)?|本质(?:是|上)?|具体(?:来说|如下|包括)?|举例(?:来说)?|换句话说|也就是说|我的(?:观点|判断|结论)|建议(?:是)?)[：:]/g,
    suggestion: '删掉提示语直接写结论；若前半句承接上文，保留意思并换逗号或句号',
  },
  {
    level: 'A',
    ruleId: 'opener',
    ruleName: '起手式',
    pattern: /(?:说白了|说穿了|先说结论)[，,]/g,
    suggestion: '直接删掉起手式，开口给判断',
  },
  {
    level: 'A',
    ruleId: 'when_clause',
    ruleName: '当…时从句',
    pattern: /当[^，。！？\n]{2,20}(?<!的时候)时[，,]/g,
    suggestion: '删掉「当…时」，让条件直接作前一分句',
  },
  {
    level: 'A',
    ruleId: 'topic_shell',
    ruleName: '前置话题壳',
    pattern: /(?:对于[^，。！？\n]{2,15}来说|对[^，。！？\n]{2,15}而言|就[^，。！？\n]{2,15}而言|在[^，。！？\n]{2,12}方面)/g,
    suggestion: '删掉话题壳，直接把对象放回主语位置',
  },
  {
    level: 'A',
    ruleId: 'leading_connector',
    ruleName: '句首连接词',
    pattern: /(?:^|\n)\s*(?:[-*+•]\s*)?(?:然而|因此|此外|与此同时|换言之|总而言之|综上所述)[，、,]/g,
    suggestion: '去掉公文路标词或改放句中，直接切入事实',
  },
  {
    level: 'B',
    ruleId: 'dense_enum',
    ruleName: '顿号并列过密',
    pattern: /[^，。！？；：、|\n]{1,14}、[^，。！？；：、|\n]{1,14}、[^，。！？；：、|\n]{1,14}/g,
    suggestion: '单句超过 2 个顿号不易口头念顺，建议合并概括或拆成具体动作',
  },
  {
    level: 'B',
    ruleId: 'long_modifier',
    ruleName: '过长前置定语',
    pattern: /(?:一个|一种|一套|这种|这个|面向)[^，。、；：！？\n]{15,}的[\u4e00-\u9fff]{2,5}/g,
    suggestion: '定语过长像翻译腔，拆成两个主谓宾短句',
  },
  {
    level: 'B',
    ruleId: 'anthropomorphic',
    ruleName: '拟人化空喻',
    pattern:
      /(?:像|如同|好比|犹如|相当于)[^，。！？\n]{0,6}一[位名个][^，。！？\n]{0,14}(?:导师|秘书|助手|顾问|管家|审查员|实习生|军师|教练|伙伴|专家|舵手|灯塔|大脑)/g,
    suggestion: '直接平实说明系统实际做了什么动作，不用宏大拟人比喻',
  },
  {
    level: 'B',
    ruleId: 'hollow_slogan',
    ruleName: '空心公文动宾句',
    pattern: /(?:构建|打造|完善|形成|健全|深化)[^，。！？；：\n]{3,16}(?:体系|生态|机制|格局|矩阵|新范式|闭环)/g,
    suggestion: '空心口号上台不好展开，改成「谁对什么做了哪步具体动作、带来什么变化」',
  },
];

// Synonym-cycling groups adapted from lieflat-less-ai-tone + PPT architecture buzzwords.
const SLIDE_SYN_GROUPS: ReadonlyArray<readonly string[]> = [
  ['使用', '采用', '运用', '利用', '借助'],
  ['方法', '方式', '途径', '路径', '做法'],
  ['提升', '提高', '增强', '强化', '优化'],
  ['显示', '表明', '揭示', '反映', '说明'],
  ['重要', '关键', '核心', '至关重要'],
  ['问题', '难题', '挑战', '困境', '痛点'],
  ['帮助', '协助', '助力', '支持'],
];

const PPT_ARCH_SYN_GROUP: readonly string[] = ['底座', '中枢', '引擎', '基座', '范式'];

const STRUCTURAL_LAYOUTS = new Set(['cover', 'toc', 'chapter', 'closing']);
const TABLE_LINE_RE = /^\s*\|/;
const URL_RE = /https?:\/\/\S+/g;
const LEADING_BULLET_RE = /^\s*(?:[-*+•·▪▸]|\d+[.、)])\s*/;

function extractHanzi(text: string): string {
  return (text.match(/[\u4e00-\u9fff]/g) ?? []).join('');
}

function hanziBigrams(hanzi: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < hanzi.length - 1; i += 1) {
    out.add(hanzi.slice(i, i + 2));
  }
  return out;
}

function cleanSnippet(raw: string, maxLen = 42): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

const SHORT_BULLET_ANCHOR_RE = /^(?:问题|原因|建议|重点|结论|总结|小结|核心|关键|答案|本质)[：:]$/;
const SLIDE_SHORT_LABEL_RE = /^(?:问题|原因|建议|重点|现象|排查|注意|提示)[：:]$/;
const MANUAL_SLIDE_ARCHETYPES = new Set<string>(['ui-walkthrough', 'prereq-checklist', 'troubleshoot-faq']);
const NUMBERED_OR_UI_ACTION_LINE_RE =
  /^(?:\d+[.、)]|[①②③④⑤⑥⑦⑧⑨⑩]|步骤\s*\d+[：:.\s])\s*|【[^】\n]{1,24}】|▸|(?:⌘|⌥|⇧|⌃|Ctrl\+|Alt\+|Shift\+)/i;

function resolveCopyPolicy(
  playbookId?: unknown,
  override?: Partial<PlaybookCopyPolicy>,
  slideArchetype?: SlideArchetype,
): PlaybookCopyPolicy {
  const base = getBuiltinOrDefaultCopyPolicy(playbookId);
  const isManualArchetype = Boolean(slideArchetype && MANUAL_SLIDE_ARCHETYPES.has(slideArchetype));
  return {
    requireConclusion: isManualArchetype ? false : (override?.requireConclusion ?? base.requireConclusion),
    allowActionStepList: isManualArchetype ? true : (override?.allowActionStepList ?? base.allowActionStepList),
    allowBreadcrumbArrows: isManualArchetype ? true : (override?.allowBreadcrumbArrows ?? base.allowBreadcrumbArrows),
    titleMaxChars: override?.titleMaxChars ?? base.titleMaxChars,
  };
}

function isLineEndingColon(text: string, matchEndIndex: number): boolean {
  // X-level rule from lieflat-less-ai-tone: empty-lead-in colon directly introducing a list ("如下:\n- ...") is NOT AI-specific.
  const rest = text.slice(matchEndIndex);
  return /^\s*(?:\n|$)/.test(rest);
}

function isBulletShortAnchorColon(
  text: string,
  matchStartIndex: number,
  matchedText: string,
  pattern: RegExp = SHORT_BULLET_ANCHOR_RE,
): boolean {
  if (!pattern.test(matchedText)) return false;
  const lineStart = text.lastIndexOf('\n', matchStartIndex - 1) + 1;
  const beforeOnLine = text.slice(lineStart, matchStartIndex);
  // Allow optional list marker ("- ", "1. ") and bold opening ("**") right before a 2-char anchor label.
  return /^\s*(?:[-*+•·▪▸]|\d+[.、)])?\s*(?:\*\*)?$/.test(beforeOnLine);
}

function scanFieldWithRegex(
  text: string,
  slideNumber: number | null,
  field: OutlineCopyIssue['field'],
  issues: OutlineCopyIssue[],
  policy?: PlaybookCopyPolicy,
): void {
  if (!text.trim()) return;
  const sanitized = text.replace(URL_RE, '');
  const lines = sanitized.split('\n');

  for (const rule of REGEX_RULES) {
    if (rule.ruleId === 'when_clause' && policy?.allowActionStepList) {
      // Operational manuals and troubleshooting guides naturally describe conditional triggers ("当提示端口占用时，关闭旧进程").
      continue;
    }
    if (rule.ruleId === 'dense_enum') {
      // Skip markdown table rows for dense enumeration checks.
      for (const line of lines) {
        if (TABLE_LINE_RE.test(line)) continue;
        rule.pattern.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = rule.pattern.exec(line)) !== null) {
          issues.push({
            level: rule.level,
            ruleId: rule.ruleId,
            ruleName: rule.ruleName,
            slideNumber,
            field,
            excerpt: cleanSnippet(m[0]),
            suggestion: rule.suggestion,
          });
          if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex += 1;
        }
      }
      continue;
    }

    rule.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.pattern.exec(sanitized)) !== null) {
      // Respect X-level boundary (list lead-in colon) and exempt valid 2-char bullet anchor labels ("- 问题：...", "- 原因：...").
      if (
        rule.ruleId === 'prompt_colon' &&
        (isLineEndingColon(sanitized, m.index + m[0].length) ||
          (field === 'pointsMarkdown' && isBulletShortAnchorColon(sanitized, m.index, m[0])) ||
          (field === 'slide' && isBulletShortAnchorColon(sanitized, m.index, m[0], SLIDE_SHORT_LABEL_RE)))
      ) {
        if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex += 1;
        continue;
      }
      const ctxStart = Math.max(0, m.index - 6);
      const ctxEnd = Math.min(sanitized.length, m.index + m[0].length + 14);
      issues.push({
        level: rule.level,
        ruleId: rule.ruleId,
        ruleName: rule.ruleName,
        slideNumber,
        field,
        excerpt: cleanSnippet(sanitized.slice(ctxStart, ctxEnd)),
        suggestion: rule.suggestion,
      });
      if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex += 1;
    }
  }
}

function checkTitleConclusionDup(slide: StudioOutlineSlide, slideNumber: number, issues: OutlineCopyIssue[]): void {
  if (STRUCTURAL_LAYOUTS.has((slide.layoutId || '').trim().toLowerCase())) return;
  const titleHan = extractHanzi(slide.title || '');
  const concHan = extractHanzi(slide.conclusion || '');
  if (titleHan.length < 6 || concHan.length < 6) return;

  const titleBi = hanziBigrams(titleHan);
  const concBi = hanziBigrams(concHan);
  if (titleBi.size === 0 || concBi.size === 0) return;

  let shared = 0;
  for (const bg of titleBi) {
    if (concBi.has(bg)) shared += 1;
  }
  const minSize = Math.min(titleBi.size, concBi.size);
  const overlap = shared / minSize;
  if (overlap >= 0.65) {
    issues.push({
      level: 'B',
      ruleId: 'title_conclusion_dup',
      ruleName: '标题与结论重复',
      slideNumber,
      field: 'conclusion',
      excerpt: cleanSnippet(`${slide.title} / ${slide.conclusion}`, 46),
      suggestion: '底部结论不要复述标题，改为讲完这页听众该带走的实话或引向下一页的过门句',
    });
  }
}

/**
 * Computes CJK-equivalent display width of a slide title: Hanzi/full-width chars count as 1,
 * ASCII letters/digits count as 0.5, and whitespace/punctuation are excluded.
 */
export function countTitleDisplayChars(title: string): number {
  const cleaned = (title || '')
    .replace(/\*\*|__/g, '')
    .replace(/`/g, '')
    .replace(/[\s，。、：；！？,.;:!?()（）【】[\]「」『』《》·—–\-…/\\'"+*%％]/g, '');
  let units = 0;
  for (const ch of cleaned) {
    units += /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/.test(ch) ? 1 : 0.5;
  }
  return Math.ceil(units);
}

function checkTitleMaxChars(
  slide: StudioOutlineSlide,
  slideNumber: number,
  issues: OutlineCopyIssue[],
  policy: PlaybookCopyPolicy,
): void {
  if (STRUCTURAL_LAYOUTS.has((slide.layoutId || '').trim().toLowerCase())) return;
  const maxChars = policy.titleMaxChars;
  if (!Number.isFinite(maxChars) || maxChars <= 0) return;
  const rawTitle = (slide.title || '').trim();
  if (!rawTitle) return;
  const displayLen = countTitleDisplayChars(rawTitle);
  if (displayLen > maxChars) {
    issues.push({
      level: 'B',
      ruleId: 'title_too_long',
      ruleName: '页面标题偏长',
      slideNumber,
      field: 'title',
      excerpt: cleanSnippet(rawTitle, 36),
      suggestion: `当前体裁单页标题上限为 ≤${maxChars} 字（当前约 ${displayLen} 字），请精简修饰词保留核心判断，确保单行落稳`,
    });
  }
}

function bulletSkeletonSignature(line: string, policy?: PlaybookCopyPolicy): string | null {
  const trimmedRaw = line.trim();
  if (policy?.allowActionStepList && NUMBERED_OR_UI_ACTION_LINE_RE.test(trimmedRaw)) {
    // Still flag genuine AI buzzword adverbial slogans even inside numbered lists,
    // while exempting natural numbered UI operation steps, hotkeys, and menu paths.
    const bodyOnly = trimmedRaw
      .replace(LEADING_BULLET_RE, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .trim();
    if (/^(?:全面|深度|持续|精准|高效|智能|统一|全链路|全方位|端到端)[\u4e00-\u9fff]{2,6}/.test(bodyOnly)) {
      return 'frame:buzz_adv_verb';
    }
    return null;
  }

  const cleaned = trimmedRaw
    .replace(LEADING_BULLET_RE, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .trim();
  if (cleaned.length < 12 || TABLE_LINE_RE.test(cleaned)) return null;

  // Strip optional short anchor prefix ("锚点：正文") so we compare the body sentence skeleton.
  const colonIdx = cleaned.search(/[：:]/);
  const hasAnchor = colonIdx > 0 && colonIdx <= 10;
  const body = hasAnchor ? cleaned.slice(colonIdx + 1).trim() : cleaned;
  if (body.length < 10) return null;

  // Only flag genuinely rigid AI template skeletons (never plain natural bullets that merely share a comma count).
  if (/(?:通过|借助|依托|基于).{2,16}(?:实现|达成|助力|赋能|提升|构建|打造|保障)/.test(body)) {
    return 'frame:via_achieve';
  }
  if (/(?:从|由).{2,10}(?:向|到|升级为|演进为|转向)/.test(body)) {
    return 'frame:from_to';
  }
  if (/^以.{2,10}为.{2,10}/.test(body)) {
    return 'frame:with_as';
  }
  if (/^(?:全面|深度|持续|精准|高效|智能|统一|全链路|全方位|端到端)[\u4e00-\u9fff]{2,6}/.test(body)) {
    return 'frame:buzz_adv_verb';
  }
  // Identical repeated 2-char starter across all 3 bullet bodies ("支持… / 支持… / 支持…", "能够… / 能够… / 能够…")
  const lead = body.match(/^(?:支持|能够|可以|帮助|助力|实现|提供|构建|打造|覆盖|满足|确保|有效)/)?.[0];
  if (lead) {
    return `lead:${lead}`;
  }
  return null;
}

function checkIsomorphicBullets(
  slide: StudioOutlineSlide,
  slideNumber: number,
  issues: OutlineCopyIssue[],
  policy?: PlaybookCopyPolicy,
): void {
  if (STRUCTURAL_LAYOUTS.has((slide.layoutId || '').trim().toLowerCase())) return;
  const raw = (slide.pointsMarkdown || '').replace(/\\r\\n|\\n/g, '\n');
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !TABLE_LINE_RE.test(l));
  if (lines.length < 3) return;

  for (let i = 0; i <= lines.length - 3; i += 1) {
    const s0 = bulletSkeletonSignature(lines[i], policy);
    if (!s0) continue;
    const s1 = bulletSkeletonSignature(lines[i + 1], policy);
    const s2 = bulletSkeletonSignature(lines[i + 2], policy);
    if (s1 === s0 && s2 === s0) {
      issues.push({
        level: 'B',
        ruleId: 'isomorphic_bullets',
        ruleName: '要点骨架三连同构',
        slideNumber,
        field: 'pointsMarkdown',
        excerpt: cleanSnippet(`${lines[i]} ／ ${lines[i + 1]}`, 48),
        suggestion: '连续 3 条要点复刻同一句法骨架，建议拆散其中 1～2 条（改为具体场景、数字或直白动作）',
      });
      return; // At most once per slide.
    }
  }
}

export interface OutlineCopyAuditOptions {
  playbookId?: DeckPlaybookId;
  copyPolicy?: Partial<PlaybookCopyPolicy>;
}

/**
 * Pure TypeScript, millisecond-level outline copy auditor based on lieflat-less-ai-tone's
 * empirically verified A/B rules + Playbook-aware PPT speakability checks.
 */
export function auditOutlineCopy(
  outline: StudioOutline,
  options?: OutlineCopyAuditOptions,
): OutlineCopyAuditResult {
  const issues: OutlineCopyIssue[] = [];
  const effectivePlaybookId = options?.playbookId ?? outline.playbookId;
  const deckPolicy = resolveCopyPolicy(effectivePlaybookId, options?.copyPolicy);

  scanFieldWithRegex(outline.positioning || '', null, 'positioning', issues, deckPolicy);
  scanFieldWithRegex(outline.coreBase || '', null, 'coreBase', issues, deckPolicy);

  let totalHan = extractHanzi(`${outline.positioning || ''}${outline.coreBase || ''}`).length;
  let totalDashes = ((outline.positioning || '') + (outline.coreBase || '')).split('——').length - 1;
  const archBuzzwordsFound = new Set<string>();
  const activeSlides = (outline.slides ?? []).filter((s) => !s.skip);

  for (let idx = 0; idx < outline.slides.length; idx += 1) {
    const slide = outline.slides[idx];
    if (slide.skip) continue;
    const slideNumber = idx + 1;
    const slidePolicy = resolveCopyPolicy(effectivePlaybookId, options?.copyPolicy, slide.archetype);

    scanFieldWithRegex(slide.title || '', slideNumber, 'title', issues, slidePolicy);
    scanFieldWithRegex(slide.conclusion || '', slideNumber, 'conclusion', issues, slidePolicy);
    scanFieldWithRegex(slide.pointsMarkdown || '', slideNumber, 'pointsMarkdown', issues, slidePolicy);

    checkTitleConclusionDup(slide, slideNumber, issues);
    checkTitleMaxChars(slide, slideNumber, issues, slidePolicy);
    checkIsomorphicBullets(slide, slideNumber, issues, slidePolicy);

    const slideText = `${slide.title || ''}\n${slide.conclusion || ''}\n${slide.pointsMarkdown || ''}`;
    totalHan += extractHanzi(slideText).length;
    totalDashes += slideText.split('——').length - 1;

    for (const w of PPT_ARCH_SYN_GROUP) {
      if (slideText.includes(w)) archBuzzwordsFound.add(w);
    }

    // Intra-slide synonym cycling: >=3 distinct members of the same group on one slide.
    for (const group of SLIDE_SYN_GROUPS) {
      const hit = group.filter((w) => slideText.includes(w));
      if (hit.length >= 3) {
        issues.push({
          level: 'B',
          ruleId: 'synonym_cycling',
          ruleName: '同义词轮换',
          slideNumber,
          field: 'slide',
          excerpt: hit.join(' / '),
          suggestion: `同一页反复换用近义词（${hit.join('、')}），统一锁定一个最平实的原词更顺嘴`,
        });
      }
    }
  }

  // Whole-outline architecture buzzword cycling (底座 / 中枢 / 引擎 / 基座 / 范式).
  if (archBuzzwordsFound.size >= 3 && activeSlides.length >= 3) {
    const hitList = [...archBuzzwordsFound];
    issues.push({
      level: 'B',
      ruleId: 'synonym_cycling',
      ruleName: '架构词轮换',
      slideNumber: null,
      field: 'outline',
      excerpt: hitList.join(' / '),
      suggestion: `全篇轮换使用了 ${hitList.join('、')}，建议统一叫同一个产品/系统原名，少用抽象架构词`,
    });
  }

  // Decorative em-dash density check (>2 per 1000 Hanzi and at least 3 occurrences).
  const dashPerK = totalHan > 0 ? (totalDashes / totalHan) * 1000 : 0;
  if (totalDashes >= 3 && dashPerK > 2.0) {
    issues.push({
      level: 'B',
      ruleId: 'dash_overuse',
      ruleName: '破折号偏密',
      slideNumber: null,
      field: 'outline',
      excerpt: `全篇共 ${totalDashes} 处「——」（${dashPerK.toFixed(1)} 次/千字）`,
      suggestion: '去掉悬置结论或装饰性破折号，直接写完整短句或用逗号/句号',
    });
  }

  // Deduplicate identical (slideNumber, ruleId, excerpt) hits and sort A-level first.
  const seen = new Set<string>();
  const deduped: OutlineCopyIssue[] = [];
  for (const item of issues) {
    const key = `${item.slideNumber ?? 'global'}|${item.ruleId}|${item.excerpt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  deduped.sort((a, b) => {
    if (a.level !== b.level) return a.level === 'A' ? -1 : 1;
    return (a.slideNumber ?? 0) - (b.slideNumber ?? 0);
  });

  const highSignalCount = deduped.filter(
    (i) => i.level === 'A' || i.ruleId === 'title_conclusion_dup' || i.ruleId === 'isomorphic_bullets',
  ).length;
  const needsFix = highSignalCount >= 2 || deduped.length >= 3;

  return {
    totalIssues: deduped.length,
    highSignalCount,
    needsFix,
    issues: deduped,
  };
}

/**
 * Compact agent-facing audit payload attached to `write_outline` / `patch_outline`
 * ONLY when `audit.needsFix` is true.
 */
export function formatOutlineCopyAuditForAgent(audit: OutlineCopyAuditResult, maxItems = 8): {
  issueCount: number;
  guidance: string;
  hits: Array<{ where: string; rule: string; excerpt: string; fix: string }>;
} {
  const hits = audit.issues.slice(0, maxItems).map((item) => ({
    where: item.slideNumber === null ? `全局(${item.field})` : `P${String(item.slideNumber).padStart(2, '0')}(${item.field})`,
    rule: `${item.level}级·${item.ruleName}`,
    excerpt: item.excerpt,
    fix: item.suggestion,
  }));
  return {
    issueCount: audit.totalIssues,
    guidance:
      '本地文案体检发现上述 AI 腔或重复结构。如你仍在分批追加大纲页，请先补齐全部页面，再统一调用 1 次 patch_outline 按「最小改动 + 信息守恒」修顺上述命中处（保留所有数字、限定词和有效信息）；如全部页面已写入，请现在调用 1 次 patch_outline 局部改顺后再呈现给用户（最多修 1 轮，勿反复重改）。',
    hits,
  };
}

export interface ScriptCopyAuditResult {
  totalIssues: number;
  highSignalCount: number;
  needsFix: boolean;
  issues: OutlineCopyIssue[];
}

function stripScriptMarkup(raw: string): string {
  return raw
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(?<![A-Za-z0-9:/])\s*\/\s*(?![A-Za-z0-9/])/g, ' ')
    .replace(/\\r\\n|\\n/g, '\n')
    .trim();
}

function checkProseIsomorphicSentences(plainScript: string, slideNumber: number | null, issues: OutlineCopyIssue[]): void {
  const sents = plainScript
    .split(/[。！？；\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 10);
  if (sents.length < 3) return;
  for (let i = 0; i <= sents.length - 3; i += 1) {
    const s0 = bulletSkeletonSignature(sents[i]);
    if (!s0) continue;
    const s1 = bulletSkeletonSignature(sents[i + 1]);
    const s2 = bulletSkeletonSignature(sents[i + 2]);
    if (s1 === s0 && s2 === s0) {
      issues.push({
        level: 'B',
        ruleId: 'isomorphic_bullets',
        ruleName: '三句骨架同构',
        slideNumber,
        field: 'slide',
        excerpt: cleanSnippet(`${sents[i]} ／ ${sents[i + 1]}`, 48),
        suggestion: '连续 3 句复刻同一句法骨架，打散其中 1～2 句的语序或改成直接陈述',
      });
      return;
    }
  }
}

// Spoken-specific regex rules calibrated for oral scripts (reduces false positives on natural speech
// while catching spoken AI broadcaster habits like comma prompt shells and mechanical transition glue).
const SPOKEN_EXTRA_RULES: RegexRuleDef[] = [
  {
    level: 'A',
    ruleId: 'comma_prompt_shell',
    ruleName: '口播提示壳',
    pattern: /(?:换句话说|简单来说|值得注意的是|需要强调的是|不难发现|更重要的是|不可否认的是|换个角度看)[，,]/g,
    suggestion: '删掉播音提示壳，直接讲后面的核心事实或判断',
  },
  {
    level: 'A',
    ruleId: 'mechanical_glue',
    ruleName: '机械过渡套话',
    pattern:
      /(?:这也解释了为什么|顺着这个逻辑(?:往下看|我们再看|来看)?|基于(?:前面|上述|以上)(?:讲的|提到的|分析)?[，,]?|看完(?:了)?[^，。！？\n]{1,10}[，,]?接下来我们(?:再)?看)/g,
    suggestion: '换新话题直接切入画面或事实，不要用万能过渡套话硬粘连',
  },
  {
    level: 'A',
    ruleId: 'outline_label_leak',
    ruleName: '大纲标签当台词念',
    pattern:
      /(?:(?:看|对照|来到|到了)(?:左边|右边|下面|上面|右侧|左侧)?第[一二三四\d]+(?:条|步|栏|项)\s*(?:原状|动作|变化|业务变化|落地动作|原业务卡点|痛点|方案|举措)|第[一二三四\d]+(?:条|步)\s*(?:原状|业务变化|落地动作|原业务卡点))/g,
    suggestion: '删掉大纲结构标签与栏位报数，改用真实业务故事动线直讲（以前怎么卡住 → 接上后怎么做 → 现场有什么变化）',
  },
  {
    level: 'A',
    ruleId: 'cliche_closing',
    ruleName: '谦敬误用套话',
    pattern: /(?:感谢|谢谢)(?:各位|大家|诸位|领导|专家)?聆听/g,
    suggestion: '「聆听」是听众对长辈/专家的谦敬词，汇报人自用不合语体，改为「今天就聊到这，谢谢大家，欢迎提问交流」',
  },
  {
    level: 'A',
    ruleId: 'meta_backref',
    ruleName: '前文元复述套话',
    pattern:
      /(?:这一点前面已经交代过|前面已经交代过|这里就不(?:再)?(?:重复)?展开(?:说了)?|这里不再赘述|前面(?:已经)?说过的这里不再重复)/g,
    suggestion: '删掉「前面交代过 / 这里不展开」这类自我提醒套话，直接顺着讲本页新增重点',
  },
];

const UNANCHORED_SEMI_SIGNPOST_RE =
  /^\s*(?:第[一二三四五六七八九十\d]+[，,、：:\s]|首先|其次|再次|最后|另外|再[看说来]|一是|二是|三是|四是)/;
const CLOCK_TIMESTAMP_RE = /(?:\d{1,2}\s*点(?:\s*\d{1,2}\s*分|整|半)?|\b\d{1,2}:\d{2}\b)/g;
const RAW_MATH_SYMBOL_RE = /(?:\d+|[A-Za-z\u4e00-\u9fff])\s*[×÷]\s*(?:\d+|[A-Za-z\u4e00-\u9fff])/;
const CORNER_BRACKET_RE = /『[^』\n]{1,20}』/g;
const PREV_MENTION_RE = /(?:前面(?:讲过|提过|说过|搭好|定下|提到)|刚才(?:讲过|提过|说过)|还是前面说的)/;
const DANGLING_ANSWER_OPENER_RE =
  /^(?:答案(?:是|很明确|很简单|其实)|回答是|其实完全不(?:需要|用|必)|完全不需要|完全不用|其实并不(?:需要|会|是)|没错[，,。]|对[，,]?(?:确实|没错)|正是如此|确实如此)/;

function spokenClauseWeight(clause: string): number {
  const withoutUrls = clause.replace(URL_RE, '');
  const cjk = withoutUrls.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  const words = withoutUrls.match(/[A-Za-z0-9][A-Za-z0-9._%'-]*/g)?.length ?? 0;
  return cjk + Math.round(words * 1.5);
}

// In spoken scripts, bare conversational nouns ("一个问题：上线要停机多久？") are natural;
// only flag explicit declarative announcement shells with a colon.
const SPOKEN_PROMPT_COLON_RE =
  /(?:一句话(?:总结|说|概括)|简单说|说白了|核心(?:是|在于|观点)|关键(?:是|在于)|原因(?:如下|在于)|问题在于|答案是|本质(?:是|上)|具体(?:来说|如下|包括)|举例(?:来说)?|换句话说|也就是说|我的(?:观点|判断|结论)|总结|结论)[：:]/g;

const RHETORICAL_QA_RE =
  /(?:这背后的原因是|这意味着什么|那(?:我们)?是怎么做到的|那问题(?:就)?来了|为什么会这样|那怎么办)[^。！？\n]{0,8}[？?]/;

const OPENER_BUCKET_PATTERNS: Array<{ key: string; label: string; re: RegExp }> = [
  { key: 'dajiakan', label: '「大家看…」', re: /^(?:好[，,]?\s*)?(?:那\s*)?大家(?:先|再)?看/ },
  { key: 'jiexialai', label: '「接下来我们看…」', re: /^(?:好[，,]?\s*)?接下来(?:我们|咱们)(?:再|一起)?看/ },
  { key: 'zheyiye', label: '「这一页我们看…」', re: /^(?:好[，,]?\s*)?这一页(?:我们|咱们)/ },
  { key: 'zailaikan', label: '「再来看…」', re: /^(?:好[，,]?\s*)?(?:我们|咱们)?再(?:来)?看/ },
  { key: 'xiamian', label: '「下面我们看…」', re: /^(?:好[，,]?\s*)?下面(?:我们|咱们)/ },
];

// End-of-slide "MC trailer" patterns ("我们看下一页 / 我们往下看 / 最后看大家最关心的…")
const SLIDE_END_TRAILER_RE =
  /(?:(?:我们|咱们)(?:再|一起|往下)?看(?:下一页|下页|下面|一个|整套|大家|怎么|看)|看下一页|我们往下看|接下来(?:我们|咱们)(?:再|一起)?看|下面(?:我们|咱们)(?:再|一起)?看|最后(?:我们|咱们)?(?:再)?看[^。！？\n]{0,18}|最后用一句话收个尾)/;

const GUIDED_TOUR_CUE_RE = /顺着(?:画面|右边|左边|下面|上面|右侧|左侧|这)/;

function isListTourSlide(plain: string): boolean {
  const has1 = /第一(?!季度|期|代|版|年|月|周|天|时间|名)/.test(plain);
  const has2 = /第二(?!季度|期|代|版|年|月|周|天|名)/.test(plain);
  const has3 = /第三(?!季度|期|代|版|年|月|周|天|名)/.test(plain);
  if (has1 && has2 && has3) return true;
  if (GUIDED_TOUR_CUE_RE.test(plain) && has1 && has2) return true;
  return false;
}

function lastSpokenSentence(plain: string): string {
  const parts = plain
    .split(/[。！？!?\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts[parts.length - 1] || '';
}

function scanSpokenFieldWithRegex(
  text: string,
  slideNumber: number | null,
  field: OutlineCopyIssue['field'],
  issues: OutlineCopyIssue[],
): void {
  if (!text.trim()) return;
  const sanitized = text.replace(URL_RE, '');
  const lines = sanitized.split('\n');

  const spokenRules: RegexRuleDef[] = [
    ...REGEX_RULES.map((r) => {
      if (r.ruleId === 'when_clause') {
        // In natural speech, a single "当…时，" is often smooth; downgrade to B-level so 1 hit alone won't trigger LLM polish.
        return { ...r, level: 'B' as const };
      }
      if (r.ruleId === 'prompt_colon') {
        return { ...r, pattern: SPOKEN_PROMPT_COLON_RE };
      }
      return r;
    }),
    ...SPOKEN_EXTRA_RULES,
  ];

  for (const rule of spokenRules) {
    if (rule.ruleId === 'dense_enum') {
      for (const line of lines) {
        if (TABLE_LINE_RE.test(line)) continue;
        rule.pattern.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = rule.pattern.exec(line)) !== null) {
          issues.push({
            level: rule.level,
            ruleId: rule.ruleId,
            ruleName: rule.ruleName,
            slideNumber,
            field,
            excerpt: cleanSnippet(m[0]),
            suggestion: rule.suggestion,
          });
          if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex += 1;
        }
      }
      continue;
    }

    rule.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.pattern.exec(sanitized)) !== null) {
      if (rule.ruleId === 'prompt_colon' && isLineEndingColon(sanitized, m.index + m[0].length)) {
        if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex += 1;
        continue;
      }
      const ctxStart = Math.max(0, m.index - 6);
      const ctxEnd = Math.min(sanitized.length, m.index + m[0].length + 14);
      issues.push({
        level: rule.level,
        ruleId: rule.ruleId,
        ruleName: rule.ruleName,
        slideNumber,
        field,
        excerpt: cleanSnippet(sanitized.slice(ctxStart, ctxEnd)),
        suggestion: rule.suggestion,
      });
      if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex += 1;
    }
  }
}

/**
 * 0ms deterministic AI-tone & banned-word auditor for spoken PPT scripts (`verbatim.script`).
 * Uses spoken-calibrated rules (`when_clause` as B-level, declarative-only `prompt_colon`,
 * plus comma prompt shells, mechanical transition glue, and optional user `bannedWords`).
 */
export function auditScriptText(
  script: string,
  slideNumber: number | null = null,
  bannedWords?: string[],
): ScriptCopyAuditResult {
  const plain = stripScriptMarkup(script || '');
  if (!plain) {
    return { totalIssues: 0, highSignalCount: 0, needsFix: false, issues: [] };
  }

  const issues: OutlineCopyIssue[] = [];
  scanSpokenFieldWithRegex(plain, slideNumber, 'slide', issues);
  checkProseIsomorphicSentences(plain, slideNumber, issues);
  const compiledBanned = compileBannedWords(bannedWords);
  if (compiledBanned.length > 0) {
    scanBannedWords(plain, slideNumber, 'script', compiledBanned, issues);
  }

  // Intra-slide synonym cycling (>=3 distinct synonyms on the same slide).
  for (const group of SLIDE_SYN_GROUPS) {
    const hit = group.filter((w) => plain.includes(w));
    if (hit.length >= 3) {
      issues.push({
        level: 'B',
        ruleId: 'synonym_cycling',
        ruleName: '同义词轮换',
        slideNumber,
        field: 'slide',
        excerpt: hit.join(' / '),
        suggestion: `同页口播轮换近义词（${hit.join('、')}），统一用同一个最顺口的原词`,
      });
    }
  }
  const archHits = PPT_ARCH_SYN_GROUP.filter((w) => plain.includes(w));
  if (archHits.length >= 3) {
    issues.push({
      level: 'B',
      ruleId: 'synonym_cycling',
      ruleName: '架构词轮换',
      slideNumber,
      field: 'slide',
      excerpt: archHits.join(' / '),
      suggestion: `同页轮换抽象架构词（${archHits.join('、')}），直接叫系统原名更顺嘴`,
    });
  }

  // Spoken teleprompter scripts should avoid stacking em-dashes (>=2 on one slide).
  const dashCount = plain.split('——').length - 1;
  if (dashCount >= 2) {
    issues.push({
      level: 'B',
      ruleId: 'dash_overuse',
      ruleName: '口播破折号过多',
      slideNumber,
      field: 'slide',
      excerpt: `本页出现 ${dashCount} 处「——」`,
      suggestion: '口播稿用逗号、句号或自然换行断开，去掉装饰性破折号',
    });
  }

  // Speakability checks: unanchored semicolon run-ons, breathless clauses (>34 spoken units without pause),
  // noisy 『』 corner brackets, raw ×/÷ symbols, and 5+ timestamp dumps.
  const sentencesWithSemi = plain.split(/[。！？!?\n]+/).map((s) => s.trim()).filter((s) => s.includes('；'));
  let unanchoredSemiCount = 0;
  let unanchoredSemiSample = '';
  for (const sent of sentencesWithSemi) {
    const parts = sent.split('；');
    let sentUnanchored = 0;
    for (let i = 1; i < parts.length; i += 1) {
      if (!UNANCHORED_SEMI_SIGNPOST_RE.test(parts[i])) {
        sentUnanchored += 1;
        unanchoredSemiCount += 1;
        if (!unanchoredSemiSample) {
          unanchoredSemiSample = `${parts[i - 1].slice(-12)}；${parts[i].slice(0, 14)}`;
        }
      }
    }
    if (sentUnanchored >= 1 && spokenClauseWeight(sent) >= 52 && unanchoredSemiCount < 2) {
      unanchoredSemiCount = 2;
    }
  }
  if (unanchoredSemiCount >= 2) {
    issues.push({
      level: 'B',
      ruleId: 'semicolon_runon',
      ruleName: '分号硬拼长句',
      slideNumber,
      field: 'slide',
      excerpt: cleanSnippet(unanchoredSemiSample, 34),
      suggestion: '耳朵听不到分号，拆成独立句号短句，或加上「第一/第二/第三」等清晰口头路标',
    });
  }

  // Split on natural pause punctuation AND explicit '/' breath marks so authored breath pauses stay clean.
  const rawWithoutBold = (script || '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/\\r\\n|\\n/g, '\n');
  const pauseClauses = rawWithoutBold
    .split(/[，,。！？!?；;：:\n]+|(?<![A-Za-z0-9:/])\s*\/\s*(?![A-Za-z0-9/])/)
    .map((c) => c.trim())
    .filter(Boolean);
  for (const clause of pauseClauses) {
    const weight = spokenClauseWeight(clause);
    if (weight > 34) {
      issues.push({
        level: 'B',
        ruleId: 'breathless_clause',
        ruleName: '单分句偏长难换气',
        slideNumber,
        field: 'slide',
        excerpt: cleanSnippet(clause, 36),
        suggestion: `连续约 ${weight} 字无停顿一口气念完容易卡壳，中间拆成两句短话或补逗号换气`,
      });
      break;
    }
  }

  const cornerMatches = plain.match(CORNER_BRACKET_RE) ?? [];
  if (cornerMatches.length >= 2) {
    issues.push({
      level: 'B',
      ruleId: 'corner_bracket_overuse',
      ruleName: '正文夹杂『』括号',
      slideNumber,
      field: 'slide',
      excerpt: cornerMatches.slice(0, 3).join(' '),
      suggestion: '提词器已有加粗标重读，去掉正文里的『』括号上台扫读更顺眼',
    });
  }

  const mathMatch = plain.match(RAW_MATH_SYMBOL_RE);
  if (mathMatch) {
    issues.push({
      level: 'B',
      ruleId: 'raw_math_symbol',
      ruleName: '算术符号未转口语',
      slideNumber,
      field: 'slide',
      excerpt: cleanSnippet(mathMatch[0], 20),
      suggestion: '口播正文把「× / ÷」改成「乘 / 除以」，避免上嘴临时换算卡顿',
    });
  }

  const tsMatches = plain.match(CLOCK_TIMESTAMP_RE) ?? [];
  if (tsMatches.length >= 5) {
    issues.push({
      level: 'B',
      ruleId: 'timestamp_dump',
      ruleName: '时间节点流水账',
      slideNumber,
      field: 'slide',
      excerpt: `本页连报 ${tsMatches.length} 个时刻（${tsMatches.slice(0, 3).join('、')}…）`,
      suggestion: '单页连念 5 个以上时刻点听众记不住，按「触发 → 峰值 → 恢复」分组挑关键转折讲',
    });
  }

  const seen = new Set<string>();
  const deduped: OutlineCopyIssue[] = [];
  for (const item of issues) {
    const key =
      item.ruleId === 'banned_word'
        ? `${item.slideNumber ?? 's'}|${item.ruleId}|${item.suggestion}`
        : `${item.slideNumber ?? 's'}|${item.ruleId}|${item.excerpt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  deduped.sort((a, b) => {
    if (a.level !== b.level) return a.level === 'A' ? -1 : 1;
    if (a.ruleId !== b.ruleId) {
      if (a.ruleId === 'banned_word') return -1;
      if (b.ruleId === 'banned_word') return 1;
    }
    return 0;
  });

  const highSignalCount = deduped.filter((i) => i.level === 'A' || i.ruleId === 'isomorphic_bullets').length;
  const needsFix = highSignalCount >= 1 || deduped.length >= 2;

  return {
    totalIssues: deduped.length,
    highSignalCount,
    needsFix,
    issues: deduped,
  };
}

/**
 * 0ms deterministic AI-tone & banned-word auditor for cue card `guidance`
 * (`headline` / `flow` / `keyFacts` / `transition`).
 */
export function auditGuidanceCard(
  guidance:
    | { headline?: string; flow?: string[]; keyFacts?: string[]; transition?: string }
    | null
    | undefined,
  slideNumber: number | null = null,
  bannedWords?: string[],
): ScriptCopyAuditResult {
  if (!guidance) return { totalIssues: 0, highSignalCount: 0, needsFix: false, issues: [] };
  const parts = [
    (guidance.headline || '').trim(),
    ...(Array.isArray(guidance.flow) ? guidance.flow.map((f) => String(f || '').trim()) : []),
    (guidance.transition || '').trim(),
  ].filter(Boolean);
  const keyFacts = Array.isArray(guidance.keyFacts)
    ? guidance.keyFacts.map((f) => String(f || '').trim()).filter(Boolean)
    : [];
  if (parts.length === 0 && keyFacts.length === 0) {
    return { totalIssues: 0, highSignalCount: 0, needsFix: false, issues: [] };
  }

  const issues: OutlineCopyIssue[] = [];
  for (const part of parts) {
    scanSpokenFieldWithRegex(part, slideNumber, 'guidance', issues);
  }
  const compiledBanned = compileBannedWords(bannedWords);
  if (compiledBanned.length > 0) {
    const bannedTarget = [...parts, ...keyFacts].join('\n');
    if (bannedTarget) {
      scanBannedWords(bannedTarget, slideNumber, 'guidance', compiledBanned, issues);
    }
  }

  const seen = new Set<string>();
  const deduped: OutlineCopyIssue[] = [];
  for (const item of issues) {
    const key =
      item.ruleId === 'banned_word'
        ? `${item.slideNumber ?? 'g'}|${item.ruleId}|${item.suggestion}`
        : `${item.slideNumber ?? 'g'}|${item.ruleId}|${item.excerpt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  deduped.sort((a, b) => {
    if (a.level !== b.level) return a.level === 'A' ? -1 : 1;
    if (a.ruleId !== b.ruleId) {
      if (a.ruleId === 'banned_word') return -1;
      if (b.ruleId === 'banned_word') return 1;
    }
    return 0;
  });
  const highSignalCount = deduped.filter((i) => i.level === 'A' || i.ruleId === 'hollow_slogan').length;
  return {
    totalIssues: deduped.length,
    highSignalCount,
    needsFix: highSignalCount >= 1 || deduped.length >= 2,
    issues: deduped,
  };
}

function lastRawSentence(text: string): string {
  const plain = stripScriptMarkup(text || '');
  if (!plain) return '';
  const rawSents = plain
    .split(/(?<=[。！？!?])\s*|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return rawSents[rawSents.length - 1] || '';
}

/**
 * Cross-slide deck-level spoken pattern auditor:
 * - Dangling answer opener across genuinely adjacent slides (or slide 1)
 * - Self-Q&A broadcaster overuse (>=3 slides using rhetorical self-questions)
 * - Repeated identical opening starter across >=4 slides (or 3 consecutive slides)
 */
export function auditDeckSpokenPatterns(
  entries: Array<{ slideNumber: number; script: string; prevScript?: string }>,
): Map<number, OutlineCopyIssue[]> {
  const bySlide = new Map<number, OutlineCopyIssue[]>();
  const push = (slideNumber: number, issue: OutlineCopyIssue) => {
    const list = bySlide.get(slideNumber);
    if (list) list.push(issue);
    else bySlide.set(slideNumber, [issue]);
  };

  const qaMatches: Array<{ slideNumber: number; excerpt: string }> = [];
  const openerBuckets = new Map<string, { label: string; slides: number[] }>();
  const slideOpenerSeq: Array<{ slideNumber: number; key: string; label: string }> = [];
  const trailerMatches: Array<{ slideNumber: number; excerpt: string }> = [];
  const listTourSlides: number[] = [];
  const prevMentionMatches: Array<{ slideNumber: number; excerpt: string }> = [];
  let prevSlideNumber: number | null = null;
  let prevSlideTail = '';

  for (const entry of entries) {
    const plain = stripScriptMarkup(entry.script || '');
    if (!plain) {
      prevSlideNumber = null;
      prevSlideTail = '';
      continue;
    }

    const firstSent =
      plain
        .split(/(?<=[。！？!?])\s*|\n+/)
        .map((s) => s.trim())
        .filter(Boolean)[0] || '';
    const explicitPrev = typeof entry.prevScript === 'string' && entry.prevScript.trim() ? entry.prevScript : '';
    const hasPrevContext =
      Boolean(explicitPrev) ||
      entry.slideNumber === 1 ||
      (prevSlideNumber !== null && entry.slideNumber === prevSlideNumber + 1);
    const effectivePrevTail = explicitPrev
      ? lastRawSentence(explicitPrev)
      : entry.slideNumber === 1
        ? ''
        : prevSlideTail;

    if (
      hasPrevContext &&
      firstSent &&
      DANGLING_ANSWER_OPENER_RE.test(firstSent) &&
      !/[？?]\s*$/.test(effectivePrevTail)
    ) {
      push(entry.slideNumber, {
        level: 'A',
        ruleId: 'dangling_answer_opener',
        ruleName: '悬空作答断层',
        slideNumber: entry.slideNumber,
        field: 'slide',
        excerpt: cleanSnippet(firstSent, 28),
        suggestion:
          '上一页口播正文末尾并未发问，本页却以作答式开头导致页间断层（勿把上一页 guidance.transition 当成已说出口的话）；请在本页开头先自然带出问题再作答，或改为独立陈述起手',
      });
    }

    const qa = plain.match(RHETORICAL_QA_RE);
    if (qa) {
      qaMatches.push({ slideNumber: entry.slideNumber, excerpt: cleanSnippet(qa[0], 24) });
    }

    const lastSent = lastSpokenSentence(plain);
    if (lastSent && SLIDE_END_TRAILER_RE.test(lastSent)) {
      trailerMatches.push({ slideNumber: entry.slideNumber, excerpt: cleanSnippet(lastSent, 28) });
    }

    if (isListTourSlide(plain)) {
      listTourSlides.push(entry.slideNumber);
    }

    const prevM = plain.match(PREV_MENTION_RE);
    if (prevM) {
      prevMentionMatches.push({ slideNumber: entry.slideNumber, excerpt: cleanSnippet(prevM[0], 18) });
    }

    const firstLine = plain.split('\n')[0]?.trim() || '';
    for (const pat of OPENER_BUCKET_PATTERNS) {
      if (pat.re.test(firstLine)) {
        const bucket = openerBuckets.get(pat.key) ?? { label: pat.label, slides: [] };
        bucket.slides.push(entry.slideNumber);
        openerBuckets.set(pat.key, bucket);
        slideOpenerSeq.push({ slideNumber: entry.slideNumber, key: pat.key, label: pat.label });
        break;
      }
    }

    // Keep raw trailing punctuation (especially ？/?) so the next contiguous slide can verify whether a question was actually spoken.
    const rawSents = plain
      .split(/(?<=[。！？!?])\s*|\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    prevSlideNumber = entry.slideNumber;
    prevSlideTail = rawSents[rawSents.length - 1] || '';
  }

  // Flag from the 3rd rhetorical self-Q&A slide onward (1-2 uses across a deck can be natural).
  if (qaMatches.length >= 3) {
    for (const item of qaMatches.slice(2)) {
      push(item.slideNumber, {
        level: 'B',
        ruleId: 'rhetorical_qa_overuse',
        ruleName: '自问自答套路偏多',
        slideNumber: item.slideNumber,
        field: 'slide',
        excerpt: item.excerpt,
        suggestion: `全篇已有 ${qaMatches.length} 页使用自问自答转折，这一页改为直接陈述画面或结论`,
      });
    }
  }

  // Flag opener buckets repeated on >=4 slides (flag from the 4th occurrence onward).
  const flaggedOpenerSlides = new Set<number>();
  for (const bucket of openerBuckets.values()) {
    if (bucket.slides.length >= 4) {
      for (const sn of bucket.slides.slice(3)) {
        flaggedOpenerSlides.add(sn);
        push(sn, {
          level: 'B',
          ruleId: 'repeated_opener',
          ruleName: '跨页起手式雷同',
          slideNumber: sn,
          field: 'slide',
          excerpt: `全篇 ${bucket.slides.length} 页以${bucket.label}开头`,
          suggestion: `换一种开场切入方式（直接抛结论、数字或事实），避免多页重复${bucket.label}`,
        });
      }
    }
  }

  // Also flag 3 consecutive slides starting with the exact same opener bucket.
  for (let i = 2; i < slideOpenerSeq.length; i += 1) {
    const a = slideOpenerSeq[i - 2];
    const b = slideOpenerSeq[i - 1];
    const c = slideOpenerSeq[i];
    if (a.key === b.key && b.key === c.key && c.slideNumber === b.slideNumber + 1 && b.slideNumber === a.slideNumber + 1) {
      if (!flaggedOpenerSlides.has(c.slideNumber)) {
        flaggedOpenerSlides.add(c.slideNumber);
        push(c.slideNumber, {
          level: 'B',
          ruleId: 'repeated_opener',
          ruleName: '连续三页起手式雷同',
          slideNumber: c.slideNumber,
          field: 'slide',
          excerpt: `P${String(a.slideNumber).padStart(2, '0')}～P${String(c.slideNumber).padStart(2, '0')} 连续以${c.label}开头`,
          suggestion: `打破连续三页相同的${c.label}开头，改为直接陈述结论或切入新话题`,
        });
      }
    }
  }

  // Flag from the 3rd end-of-slide MC trailer onward (at most 2 across a deck is natural; most slides should end cleanly on their punchline).
  if (trailerMatches.length >= 3) {
    for (const item of trailerMatches.slice(2)) {
      push(item.slideNumber, {
        level: 'B',
        ruleId: 'trailer_overuse',
        ruleName: '页尾报幕过密',
        slideNumber: item.slideNumber,
        field: 'slide',
        excerpt: item.excerpt,
        suggestion: `全篇已有 ${trailerMatches.length} 页末尾使用报幕预告句，这一页删掉页尾预告，在上一句结论落地处直接干脆收住`,
      });
    }
  }

  // Flag excessive "guided list tour" slides (>=4 total or 3+ consecutive slides counting 第一/第二/第三).
  const flaggedTourSlides = new Set<number>();
  if (listTourSlides.length >= 4) {
    for (const sn of listTourSlides.slice(3)) {
      flaggedTourSlides.add(sn);
      push(sn, {
        level: 'B',
        ruleId: 'list_tour_overuse',
        ruleName: '连续报数导览疲劳',
        slideNumber: sn,
        field: 'slide',
        excerpt: `全篇 ${listTourSlides.length} 页均用「第一/第二/第三」报数导览`,
        suggestion: '打破报数导览疲劳，这一页改用因果叙述、旧vs新对比或真实业务故事动线直讲，不再报序号',
      });
    }
  }
  for (let i = 2; i < listTourSlides.length; i += 1) {
    const a = listTourSlides[i - 2];
    const b = listTourSlides[i - 1];
    const c = listTourSlides[i];
    if (b === a + 1 && c === b + 1 && !flaggedTourSlides.has(c)) {
      flaggedTourSlides.add(c);
      push(c, {
        level: 'B',
        ruleId: 'list_tour_overuse',
        ruleName: '连续三页报数导览',
        slideNumber: c,
        field: 'slide',
        excerpt: `P${String(a).padStart(2, '0')}～P${String(c).padStart(2, '0')} 连续用「第一/第二/第三」报数`,
        suggestion: '打破连续三页报数节奏，这一页改为因果递进或故事动线直讲',
      });
    }
  }

  // Flag excessive "前面讲过 / 前面提过" meta-callbacks across the deck (1–2 is natural; >=3 becomes a stiff template).
  if (prevMentionMatches.length >= 3) {
    for (const item of prevMentionMatches.slice(2)) {
      push(item.slideNumber, {
        level: 'B',
        ruleId: 'prev_mention_overuse',
        ruleName: '高频「前面讲过」套话',
        slideNumber: item.slideNumber,
        field: 'slide',
        excerpt: `全篇已有 ${prevMentionMatches.length} 页提及「${item.excerpt}」`,
        suggestion: '去掉自我提醒式前文复述，直接切入本页新增重点更顺滑',
      });
    }
  }

  return bySlide;
}

export function formatScriptCopyAuditForAgent(issues: OutlineCopyIssue[], maxItems = 6): {
  issueCount: number;
  guidance: string;
  hits: Array<{ where: string; rule: string; excerpt: string; fix: string }>;
} {
  const hits = issues.slice(0, maxItems).map((item) => ({
    where: item.slideNumber === null ? '当前页' : `P${String(item.slideNumber).padStart(2, '0')}`,
    rule: `${item.level}级·${item.ruleName}`,
    excerpt: item.excerpt,
    fix: item.suggestion,
  }));
  return {
    issueCount: issues.length,
    guidance:
      '本地口播体检发现上述 AI 书面腔、句法套路或禁用词。请立即调用 1 次 edit_slide_scripts 按「最小改动 + 信息守恒」仅修顺上述命中处（完整保留真实数字、专有名词与限定词，最多修 1 轮，勿顺手重改无问题句子）。',
    hits,
  };
}

// ---------------------------------------------------------------------------
// Slide canvas & unified deck copy auditing (zero-Electron, pure TypeScript)
// ---------------------------------------------------------------------------

const HTML_ENTITY_MAP: Record<string, string> = {
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '—',
  ndash: '–',
  hellip: '…',
  bull: '•',
  middot: '·',
  times: '×',
  divide: '÷',
  plusmn: '±',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  copy: '©',
  reg: '®',
  trade: '™',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (full, dec, hex, named) => {
    if (dec) {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (hex) {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (named) {
      const mapped = HTML_ENTITY_MAP[named.toLowerCase()];
      if (mapped !== undefined) return mapped;
    }
    return full;
  });
}

const SELF_CLOSING_NON_COPY_RE =
  /<(?:style|script|noscript|template|pre|image-slot|svg)\b(?:[^>"']|"[^"]*"|'[^']*')*\/\s*>/gi;
const NON_COPY_SUBTREE_RE =
  /<(style|script|noscript|template|pre|image-slot)\b(?:[^>"']|"[^"]*"|'[^']*')*(?<!\/)>[\s\S]*?<\/\1\s*>/gi;
const UNCLOSED_NON_COPY_RE = /<(?:image-slot|svg)\b(?:[^>"']|"[^"]*"|'[^']*')*\/?>/gi;
const INNER_SVG_SUBTREE_RE =
  /<svg\b(?:[^>"']|"[^"]*"|'[^']*')*(?<!\/)>(?:(?!<svg\b)[\s\S])*?<\/svg\s*>/gi;
const BLOCK_BOUNDARY_TAG_RE =
  /<\/?(?:h[1-6]|p|div|section|article|header|footer|main|aside|nav|blockquote|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|figcaption|figure|caption|summary|details|br|hr)(?=\s|\/?>)(?:[^>"']|"[^"]*"|'[^']*')*\/?>/gi;
const ANY_HTML_TAG_RE =
  /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>|<!DOCTYPE[^>]*>/gi;

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const HIDDEN_CSS_DECL_RE =
  /^(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*(?:0+(?:\.0+)?%?|\.0+%?))(?:\s*!important)?$/i;

function splitCssDeclarationsOutsideStrings(cssText: string): string[] {
  const withoutComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const decls: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ';') {
      const part = withoutComments.slice(start, i).trim();
      if (part) decls.push(part);
      start = i + 1;
    }
  }
  const tail = withoutComments.slice(start).trim();
  if (tail) decls.push(tail);
  return decls;
}

function hasHiddenCssDeclaration(rawStyleValue: string): boolean {
  if (!rawStyleValue) return false;
  const decoded = decodeHtmlEntities(rawStyleValue);
  for (const decl of splitCssDeclarationsOutsideStrings(decoded)) {
    if (HIDDEN_CSS_DECL_RE.test(decl)) return true;
  }
  return false;
}

/**
 * Lexical HTML opening-tag attribute scanner (honoring single-quoted, double-quoted, and
 * unquoted attribute values). Only matches genuine HTML attribute names:
 * - boolean `hidden` (empty, `hidden`, `true`, `until-found`, or valueless)
 * - `style` containing a real CSS hiding declaration (`display:none`, `visibility:hidden`, `opacity:0`)
 * Never false-matches words like `hidden` or `style=display:none` inside other attribute values
 * (such as `data-label`, `class`, `title`, or `aria-label`).
 */
export function isHiddenOpeningTag(tagAttrs: string): boolean {
  if (!tagAttrs) return false;
  let i = 0;
  const len = tagAttrs.length;
  let sawStyle = false;

  while (i < len) {
    while (i < len && (/\s/.test(tagAttrs[i]) || tagAttrs[i] === '/')) {
      i += 1;
    }
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagAttrs[i])) {
      i += 1;
    }
    const name = tagAttrs.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }

    while (i < len && /\s/.test(tagAttrs[i])) i += 1;

    let hasValue = false;
    let value = '';
    if (i < len && tagAttrs[i] === '=') {
      hasValue = true;
      i += 1;
      while (i < len && /\s/.test(tagAttrs[i])) i += 1;

      if (i < len && (tagAttrs[i] === '"' || tagAttrs[i] === "'")) {
        const quote = tagAttrs[i];
        i += 1;
        const valStart = i;
        while (i < len && tagAttrs[i] !== quote) {
          i += 1;
        }
        value = tagAttrs.slice(valStart, i);
        if (i < len && tagAttrs[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(tagAttrs[i])) {
          i += 1;
        }
        value = tagAttrs.slice(valStart, i);
        if (i === len && value.endsWith('/')) {
          value = value.slice(0, -1);
        }
      }
    }

    if (name === 'hidden') {
      if (!hasValue) return true;
      const norm = decodeHtmlEntities(value).trim().toLowerCase();
      if (norm === '' || norm === 'hidden' || norm === 'true' || norm === 'until-found') {
        return true;
      }
    } else if (name === 'style' && !sawStyle) {
      sawStyle = true;
      if (hasValue && hasHiddenCssDeclaration(value)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Linear-time tag-depth stripper removing explicitly hidden DOM subtrees
 * (`hidden`, `style="display: none"`, `style="visibility: hidden"`), safely handling
 * nested same-name elements and `>` inside quoted attribute values.
 */
function stripHiddenDomSubtrees(html: string): string {
  let out = '';
  let i = 0;
  const len = html.length;
  let skippingTag: string | null = null;
  let skipDepth = 0;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      if (!skippingTag) out += html.slice(i);
      break;
    }
    if (!skippingTag && lt > i) {
      out += html.slice(i, lt);
    }

    // Parse tag start: must begin with `<tagName` or `</tagName`
    let j = lt + 1;
    let isClosing = false;
    if (j < len && html[j] === '/') {
      isClosing = true;
      j += 1;
    }
    const nameStart = j;
    if (j < len && /[a-zA-Z]/.test(html[j])) {
      j += 1;
      while (j < len && /[a-zA-Z0-9:-]/.test(html[j])) j += 1;
    }
    const tagName = html.slice(nameStart, j).toLowerCase();
    if (!tagName || (j < len && !/[\s/>]/.test(html[j]))) {
      // Not a real HTML tag (e.g. `< 3%` or `<10ms`): keep `<` literal when not skipping.
      if (!skippingTag) out += '<';
      i = lt + 1;
      continue;
    }

    // Scan to closing `>` honoring single/double quoted attribute values.
    let quote: string | null = null;
    let gt = -1;
    for (let k = j; k < len; k += 1) {
      const ch = html[k];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = k;
        break;
      }
    }
    if (gt < 0) {
      if (!skippingTag) out += html.slice(lt);
      break;
    }

    const rawAttrs = html.slice(j, gt);
    const isSelfClosing = !isClosing && /\/\s*$/.test(rawAttrs);

    if (skippingTag) {
      if (tagName === skippingTag) {
        if (isClosing) {
          skipDepth -= 1;
          if (skipDepth <= 0) {
            skippingTag = null;
            skipDepth = 0;
            out += '\n';
          }
        } else if (!isSelfClosing && !VOID_HTML_TAGS.has(tagName)) {
          skipDepth += 1;
        }
      }
      i = gt + 1;
      continue;
    }

    if (!isClosing && isHiddenOpeningTag(rawAttrs)) {
      if (isSelfClosing || VOID_HTML_TAGS.has(tagName)) {
        out += '\n';
      } else {
        skippingTag = tagName;
        skipDepth = 1;
      }
      i = gt + 1;
      continue;
    }

    out += html.slice(lt, gt + 1);
    i = gt + 1;
  }

  return out;
}

/**
 * Extracts clean visible copy text from a slide's `sectionHtml`.
 * Strips `<style>`, `<script>`, `<svg>`, `<pre>`, `<image-slot>`, explicitly hidden DOM subtrees
 * (`hidden`, `display: none`, `visibility: hidden`), comments, HTML tags/attributes,
 * decodes HTML entities, collapses inline whitespace, and preserves block/line boundaries for
 * headings, paragraphs, list items, and table cells while keeping inline spans joined.
 */
export function extractSlideCopyText(sectionHtml: string): string {
  if (typeof sectionHtml !== 'string' || !sectionHtml.trim()) return '';

  let html = sectionHtml.replace(/<!--[\s\S]*?-->/g, '');
  // Strip explicit self-closing non-copy elements BEFORE subtree matching so e.g.
  // `<image-slot ... />` cannot swallow slide copy up to a later `</image-slot>`.
  html = html.replace(SELF_CLOSING_NON_COPY_RE, '\n');
  html = html.replace(NON_COPY_SUBTREE_RE, '\n');

  // Strip <svg>...</svg> (including nested <svg>) safely with bounded passes.
  for (let pass = 0; pass < 8; pass += 1) {
    const next = html.replace(INNER_SVG_SUBTREE_RE, '\n');
    if (next === html) break;
    html = next;
  }
  html = html.replace(UNCLOSED_NON_COPY_RE, '\n');

  // Strip explicitly hidden DOM subtrees (`hidden`, `display: none`, `visibility: hidden`).
  html = stripHiddenDomSubtrees(html);

  // Preserve block/line boundaries before stripping inline markup.
  html = html.replace(BLOCK_BOUNDARY_TAG_RE, '\n');
  html = html.replace(ANY_HTML_TAG_RE, '');

  const decoded = decodeHtmlEntities(html).replace(/\r\n?/g, '\n');
  const lines = decoded
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0\u2002\u2003\u2009]+/g, ' ').trim())
    .filter(Boolean);

  return lines.join('\n');
}

export interface SlideCopyAuditInput {
  slideNumber: number;
  title?: string;
  archetype?: SlideArchetype;
  sectionHtml?: string;
  text?: string;
  script?: string;
  /** Optional immediately preceding visible slide's script, used for accurate cross-slide seam checks on partial audits. */
  prevScript?: string;
  guidance?: {
    headline?: string;
    items?: string[];
    note?: string;
    flow?: string[];
    keyFacts?: string[];
    transition?: string;
  } | null;
}

export interface SlideCopyAuditOptions {
  target?: 'slide' | 'script' | 'both';
  bannedWords?: string[];
  playbookId?: DeckPlaybookId;
  copyPolicy?: Partial<PlaybookCopyPolicy>;
}

const SLIDE_COMMA_PROMPT_SHELL_RULE: RegexRuleDef = {
  level: 'A',
  ruleId: 'comma_prompt_shell',
  ruleName: '提示语外壳',
  pattern: /(?:换句话说|简单来说|值得注意的是|需要强调的是|不难发现|更重要的是|不可否认的是|换个角度看)[，,]/g,
  suggestion: '删掉空泛提示壳，直接呈现核心事实或判断',
};

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface CompiledBannedWord {
  raw: string;
  key: string;
  pattern: RegExp | null;
}

function compileBannedWords(words?: string[]): CompiledBannedWord[] {
  if (!Array.isArray(words) || words.length === 0) return [];
  const seen = new Set<string>();
  const out: CompiledBannedWord[] = [];
  for (const w of words) {
    if (typeof w !== 'string') continue;
    const trimmed = w.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    // Support placeholder ellipsis patterns like "随着…的发展" in addition to literal substring matches.
    let pattern: RegExp | null = null;
    if (/[…]|\.{3}/.test(trimmed)) {
      const parts = trimmed.split(/…|\.{3}/).filter((p) => p.length > 0);
      if (parts.length >= 2) {
        pattern = new RegExp(parts.map(escapeRegExp).join('[^，。！？\\n]{0,16}'), 'i');
      }
    }
    out.push({ raw: trimmed, key, pattern });
  }
  return out;
}

function scanBannedWords(
  text: string,
  slideNumber: number | null,
  field: OutlineCopyIssue['field'],
  bannedWords: CompiledBannedWord[],
  issues: OutlineCopyIssue[],
): void {
  if (!text.trim() || bannedWords.length === 0) return;
  const lower = text.toLowerCase();

  for (const bw of bannedWords) {
    let matchIndex = lower.indexOf(bw.key);
    let matchLen = bw.raw.length;

    if (matchIndex < 0 && bw.pattern) {
      const m = bw.pattern.exec(text);
      if (m) {
        matchIndex = m.index;
        matchLen = m[0].length;
      }
    }
    if (matchIndex < 0) continue;

    const ctxStart = Math.max(0, matchIndex - 8);
    const ctxEnd = Math.min(text.length, matchIndex + matchLen + 14);
    issues.push({
      level: 'A',
      ruleId: 'banned_word',
      ruleName: '禁用词',
      slideNumber,
      field,
      excerpt: cleanSnippet(text.slice(ctxStart, ctxEnd)),
      suggestion: `命中禁用词「${bw.raw}」，请替换为更具体直白的业务原词`,
    });
  }
}

function scanSlideCanvasCommaShells(text: string, slideNumber: number, issues: OutlineCopyIssue[]): void {
  if (!text.trim()) return;
  const sanitized = text.replace(URL_RE, '');
  const rule = SLIDE_COMMA_PROMPT_SHELL_RULE;
  rule.pattern.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = rule.pattern.exec(sanitized)) !== null) {
    const ctxStart = Math.max(0, m.index - 6);
    const ctxEnd = Math.min(sanitized.length, m.index + m[0].length + 14);
    issues.push({
      level: rule.level,
      ruleId: rule.ruleId,
      ruleName: rule.ruleName,
      slideNumber,
      field: 'slide',
      excerpt: cleanSnippet(sanitized.slice(ctxStart, ctxEnd)),
      suggestion: rule.suggestion,
    });
    if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex += 1;
  }
}

function checkSlideIsomorphicBullets(
  slideText: string,
  slideNumber: number,
  issues: OutlineCopyIssue[],
  policy?: PlaybookCopyPolicy,
): void {
  const substantiveLines = slideText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => {
      if (!l || TABLE_LINE_RE.test(l)) return false;
      const cleaned = l.replace(LEADING_BULLET_RE, '').replace(/\*\*([^*]+)\*\*/g, '$1').trim();
      return cleaned.length >= 12;
    });
  if (substantiveLines.length < 3) return;

  for (let i = 0; i <= substantiveLines.length - 3; i += 1) {
    const s0 = bulletSkeletonSignature(substantiveLines[i], policy);
    if (!s0) continue;
    const s1 = bulletSkeletonSignature(substantiveLines[i + 1], policy);
    const s2 = bulletSkeletonSignature(substantiveLines[i + 2], policy);
    if (s1 === s0 && s2 === s0) {
      issues.push({
        level: 'B',
        ruleId: 'isomorphic_bullets',
        ruleName: '要点骨架三连同构',
        slideNumber,
        field: 'slide',
        excerpt: cleanSnippet(`${substantiveLines[i]} ／ ${substantiveLines[i + 1]}`, 48),
        suggestion: '连续 3 条要点复刻同一句法骨架，建议拆散其中 1～2 条（改为具体场景、数字或直白动作）',
      });
      return;
    }
  }
}

/**
 * Pure TypeScript, millisecond-level slide canvas & script copy auditor.
 * Supports auditing slide HTML/text (`target: 'slide'`), scripts & guidance (`target: 'script'`),
 * or both (`target: 'both'`), plus user-configured `bannedWords`.
 */
export function auditSlideCopy(
  slides: SlideCopyAuditInput[],
  options?: SlideCopyAuditOptions,
): OutlineCopyAuditResult {
  const target = options?.target ?? 'slide';
  const auditSlide = target === 'slide' || target === 'both';
  const auditScript = target === 'script' || target === 'both';
  const bannedWords = compileBannedWords(options?.bannedWords);

  const issues: OutlineCopyIssue[] = [];
  let totalSlideHan = 0;
  let totalSlideDashes = 0;
  let auditedSlideCount = 0;
  const archBuzzwordsFound = new Set<string>();
  const scriptEntriesForDeck: Array<{ slideNumber: number; script: string; prevScript?: string }> = [];

  for (const slide of slides ?? []) {
    const slideNumber = slide.slideNumber;

    if (auditSlide) {
      const visibleText =
        typeof slide.sectionHtml === 'string' && slide.sectionHtml.trim()
          ? extractSlideCopyText(slide.sectionHtml)
          : typeof slide.text === 'string' && slide.text.trim()
            ? slide.text.replace(/\r\n?/g, '\n').trim()
            : typeof slide.title === 'string'
              ? slide.title.trim()
              : '';

      if (visibleText) {
        auditedSlideCount += 1;
        const slidePolicy = resolveCopyPolicy(options?.playbookId, options?.copyPolicy, slide.archetype);
        scanFieldWithRegex(visibleText, slideNumber, 'slide', issues, slidePolicy);
        scanSlideCanvasCommaShells(visibleText, slideNumber, issues);
        checkSlideIsomorphicBullets(visibleText, slideNumber, issues, slidePolicy);
        scanBannedWords(visibleText, slideNumber, 'slide', bannedWords, issues);

        totalSlideHan += extractHanzi(visibleText).length;
        totalSlideDashes += visibleText.split('——').length - 1;

        for (const w of PPT_ARCH_SYN_GROUP) {
          if (visibleText.includes(w)) archBuzzwordsFound.add(w);
        }

        // Intra-slide synonym cycling (>=3 distinct members on the same slide).
        for (const group of SLIDE_SYN_GROUPS) {
          const hit = group.filter((w) => visibleText.includes(w));
          if (hit.length >= 3) {
            issues.push({
              level: 'B',
              ruleId: 'synonym_cycling',
              ruleName: '同义词轮换',
              slideNumber,
              field: 'slide',
              excerpt: hit.join(' / '),
              suggestion: `同一页反复换用近义词（${hit.join('、')}），统一锁定一个最平实的原词更顺嘴`,
            });
          }
        }
        const slideArchHits = PPT_ARCH_SYN_GROUP.filter((w) => visibleText.includes(w));
        if (slideArchHits.length >= 3) {
          issues.push({
            level: 'B',
            ruleId: 'synonym_cycling',
            ruleName: '架构词轮换',
            slideNumber,
            field: 'slide',
            excerpt: slideArchHits.join(' / '),
            suggestion: `同页轮换抽象架构词（${slideArchHits.join('、')}），直接叫系统原名更清晰`,
          });
        }
      }
    }

    if (auditScript) {
      if (typeof slide.script === 'string' && slide.script.trim()) {
        const scriptAudit = auditScriptText(slide.script, slideNumber);
        for (const item of scriptAudit.issues) {
          issues.push({ ...item, field: 'script' });
        }
        const plainScript = stripScriptMarkup(slide.script);
        scanBannedWords(plainScript, slideNumber, 'script', bannedWords, issues);
        scriptEntriesForDeck.push({
          slideNumber,
          script: slide.script,
          ...(slide.prevScript !== undefined ? { prevScript: slide.prevScript } : {}),
        });
      }

      if (slide.guidance) {
        const g = slide.guidance;
        const flowItems = [
          ...(Array.isArray(g.flow) ? g.flow : []),
          ...(Array.isArray(g.items) ? g.items : []),
        ]
          .map((v) => String(v || '').trim())
          .filter(Boolean);
        const transitionText = [g.transition, g.note]
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter(Boolean)
          .join('\n');

        const gAudit = auditGuidanceCard(
          {
            headline: g.headline,
            flow: flowItems,
            transition: transitionText,
          },
          slideNumber,
        );
        issues.push(...gAudit.issues);

        const guidancePlain = [
          typeof g.headline === 'string' ? g.headline.trim() : '',
          ...flowItems,
          ...(Array.isArray(g.keyFacts) ? g.keyFacts.map((v) => String(v || '').trim()) : []),
          transitionText,
        ]
          .filter(Boolean)
          .join('\n');
        if (guidancePlain) {
          scanBannedWords(guidancePlain, slideNumber, 'guidance', bannedWords, issues);
        }
      }
    }
  }

  // Whole-deck slide checks (architecture buzzword cycling & em-dash density).
  if (auditSlide) {
    if (archBuzzwordsFound.size >= 3 && auditedSlideCount >= 3) {
      const hitList = [...archBuzzwordsFound];
      issues.push({
        level: 'B',
        ruleId: 'synonym_cycling',
        ruleName: '架构词轮换',
        slideNumber: null,
        field: 'slide',
        excerpt: hitList.join(' / '),
        suggestion: `全篇轮换使用了 ${hitList.join('、')}，建议统一叫同一个产品/系统原名，少用抽象架构词`,
      });
    }

    const dashPerK = totalSlideHan > 0 ? (totalSlideDashes / totalSlideHan) * 1000 : 0;
    if (totalSlideDashes >= 3 && dashPerK > 2.0) {
      const onlySlideNum = auditedSlideCount === 1 && slides.length === 1 ? slides[0].slideNumber : null;
      issues.push({
        level: 'B',
        ruleId: 'dash_overuse',
        ruleName: '破折号偏密',
        slideNumber: onlySlideNum,
        field: 'slide',
        excerpt: `共 ${totalSlideDashes} 处「——」（${dashPerK.toFixed(1)} 次/千字）`,
        suggestion: '去掉悬置结论或装饰性破折号，直接写完整短句或用逗号/句号',
      });
    }
  }

  // Cross-slide spoken patterns when auditing scripts across >=2 slides (or single slide with explicit prev context / slide 1).
  if (
    auditScript &&
    (scriptEntriesForDeck.length >= 2 ||
      (scriptEntriesForDeck.length === 1 &&
        (scriptEntriesForDeck[0].slideNumber === 1 || Boolean(scriptEntriesForDeck[0].prevScript?.trim()))))
  ) {
    const deckSpoken = auditDeckSpokenPatterns(scriptEntriesForDeck);
    for (const list of deckSpoken.values()) {
      for (const item of list) {
        issues.push({ ...item, field: 'script' });
      }
    }
  }

  // Deduplicate and sort: Level A before Level B, then slideNumber ascending (global last),
  // banned_word first within same slide+level.
  const seen = new Set<string>();
  const deduped: OutlineCopyIssue[] = [];
  for (const item of issues) {
    const key =
      item.ruleId === 'banned_word'
        ? `${item.slideNumber ?? 'global'}|${item.field}|${item.ruleId}|${item.suggestion}`
        : `${item.slideNumber ?? 'global'}|${item.field}|${item.ruleId}|${item.excerpt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  const fieldOrder = (f: OutlineCopyIssue['field']): number => {
    if (f === 'slide') return 0;
    if (f === 'script') return 1;
    if (f === 'guidance') return 2;
    return 3;
  };

  deduped.sort((a, b) => {
    if (a.level !== b.level) return a.level === 'A' ? -1 : 1;
    const sa = a.slideNumber ?? Number.MAX_SAFE_INTEGER;
    const sb = b.slideNumber ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    if (a.ruleId !== b.ruleId) {
      if (a.ruleId === 'banned_word') return -1;
      if (b.ruleId === 'banned_word') return 1;
    }
    return fieldOrder(a.field) - fieldOrder(b.field);
  });

  const highSignalCount = deduped.filter((i) => i.level === 'A').length;
  const needsFix = highSignalCount >= 1 || deduped.length >= 2;

  return {
    totalIssues: deduped.length,
    highSignalCount,
    needsFix,
    issues: deduped,
  };
}

/**
 * Compact agent-facing payload for `audit_deck_copy` and the high-signal `edit_slide` guardrail.
 */
export function formatSlideCopyAuditForAgent(
  audit: OutlineCopyAuditResult,
  maxItems = 10,
): {
  totalIssues: number;
  highSignalCount: number;
  needsFix: boolean;
  hits: Array<{
    level: OutlineCopyIssueLevel;
    rule: string;
    where: string;
    excerpt: string;
    suggestion: string;
  }>;
  instruction: string;
} {
  const limit = Math.max(0, maxItems);
  const hits = audit.issues.slice(0, limit).map((item) => ({
    level: item.level,
    rule: item.ruleName,
    where:
      item.slideNumber === null
        ? `全局(${item.field})`
        : `P${String(item.slideNumber).padStart(2, '0')}(${item.field})`,
    excerpt: item.excerpt,
    suggestion: item.suggestion,
  }));

  let instruction: string;
  if (audit.totalIssues === 0) {
    instruction = '文案检查通过，未发现 AI 书面腔或禁用词命中，无需改动。';
  } else if (audit.needsFix) {
    instruction =
      '请按「最小改动 + 信息守恒」仅修顺上述命中处（优先清除所有 A 级问题与禁用词，完整保留真实数字、专有名词、限定词和原有版式样式，勿顺手重改无问题句子）。';
  } else {
    instruction = '仅检出少量 B 级可优化项，按需局部微调即可，无需大幅改写。';
  }

  return {
    totalIssues: audit.totalIssues,
    highSignalCount: audit.highSignalCount,
    needsFix: audit.needsFix,
    hits,
    instruction,
  };
}
