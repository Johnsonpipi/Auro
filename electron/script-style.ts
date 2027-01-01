// How the spoken script is written: each slide has a job in the talk (opening, agenda, section break,
// content, case, close), the voice is spoken and audience-first, and users can freely compose built-in
// tones, custom style presets, delivery traits, banned words, and reference speech samples.

import { tr, uiLocale } from './i18n';
import { isLight } from './pace';
import { SCRIPT_ANTI_AI_RULES } from './studio-copy-rules';
import type { CustomSpeakingStyle, DeckSlide, ScriptStyleSettings, SpeakingTone, SpeakingTrait, SpokenTermAlias } from './types';

export type SlideRole = 'opening' | 'agenda' | 'section' | 'content' | 'case' | 'closing';

const AGENDA = /^\s*(目\s*录|contents|agenda|议程|大纲|提纲)/i;
const CASE = /案例|实践|标杆|客户故事|case\s*stud/i;

export function slideRole(slides: DeckSlide[], slide: DeckSlide): SlideRole {
  const shown = slides.filter((s) => !s.hidden);
  if (slide.index === shown[0]?.index) return 'opening';
  if (slide.index === shown.at(-1)?.index) return 'closing';
  if (AGENDA.test(slide.title)) return 'agenda';
  if (isLight(slide)) return 'section';
  if (CASE.test(slide.title) || CASE.test(slide.text.slice(0, 80))) return 'case';
  return 'content';
}

const ROLE_GUIDE: Record<SlideRole, string> = {
  opening:
    '开场白（PPT 封面）：自然礼貌问好（未指定称呼时默认用「大家好」），从容引出今天要聊的主题以及它解决什么业务问题，语流完整、不生硬抢话，不要用「今天只聊一件事」「落点就一个」这类过冲的短视频开场，也不提前剧透后面架构细节。',
  agenda:
    '大纲页（PPT 目录）：用一条清晰的问题递进或业务主线把接下来的章节串顺，干净利落；不要复述封面刚讲过的定位，也不要说「前面定下了……这里就不展开说了」这类自我提醒套话。',
  section:
    '过渡页（PPT 章节页）：1～2 句话承上启下，自然引出下一章要回答的关键问题，不拖沓、不喊口号。',
  content:
    '内容页（PPT 正文）：顺着版面结构把因果逻辑讲清楚，不照念卡片条目；遇到画面上明确编号的 01/02/03 分点页，可用清晰的「第一，……第二，……第三，……」帮听众耳朵定位；遇到 5 个以上时间节点或密集参数表，按 2～3 组关键转折归纳讲，绝不逐条念流水账；非产品截图页不虚构软件点击操作。',
  case: '案例页（PPT 案例）：按真实业务故事动线讲清「旧做法怎么卡住 → 接上后做了什么 → 现场发生什么变化」，紧扣页面数据与事实；严禁把「原状、动作、变化、业务变化、第一条/第二条」这类大纲栏位标签当台词念出来。',
  closing: '结束语（PPT 尾页）：一句沉稳自然的判断回扣整场主题，给出清晰的下一步交流或推进建议，真诚致谢（如「今天就聊到这，谢谢大家，欢迎提问交流」），绝不说「感谢聆听 / 感谢各位聆听」。',
};

export const ROLE_NAMES: Record<SlideRole, string> = {
  get opening() { return tr('开场白'); },
  get agenda() { return tr('大纲页'); },
  get section() { return tr('过渡页'); },
  get content() { return tr('内容页'); },
  get case() { return tr('案例页'); },
  get closing() { return tr('结束语'); },
};

export const TONE_LABELS: Record<SpeakingTone, string> = {
  get demo() { return tr('带看演示'); },
  get natural() { return tr('自然交流'); },
  get executive() { return tr('高管汇报'); },
  get keynote() { return tr('路演宣讲'); },
  get concise() { return tr('极简半脱稿'); },
};

export const TONE_DESCRIPTIONS: Record<SpeakingTone, string> = {
  get demo() { return tr('资深方案负责人现场讲 PPT 的语感：冷静克制、顺着页面结构把机制讲透，按需点缀客户顾虑预判与边界兜底，绝不念稿也不喊麦。'); },
  get natural() { return tr('像在会议室和业务方、同事面对面聊方案，松弛真诚、有对话感，把书面长句化开成大白话。'); },
  get executive() { return tr('面向决策层或评审专家：第一句直接给结论，接着摆核心数据和结果，干脆利落，不寒暄不铺垫。'); },
  get keynote() { return tr('节奏起伏鲜明、有画面感和感染力，善用场景对比与适度设问抓听众注意力，适合讲标或公开演讲。'); },
  get concise() { return tr('每段只保留定调核心句和关键数据对比，字数比常规更精炼，把展开空间留给现场自由发挥。'); },
};

// Keep user-facing default banned words minimal & clean; meta-hype/AI clichés are already
// enforced silently by built-in prompt & audit rules without cluttering the Settings UI.
export const DEFAULT_BANNED_WORDS: string[] = ['赋能', '抓手', '闭环'];
const ENGLISH_BANNED_WORDS = ['leverage', 'synergy', 'paradigm shift'];

export function defaultBannedWords(): string[] {
  return uiLocale() === 'en' ? ENGLISH_BANNED_WORDS : DEFAULT_BANNED_WORDS;
}

/** Legacy 17-word default list persisted by earlier builds (auto-slimmed if untouched by user). */
export const LEGACY_DEFAULT_BANNED_WORDS: readonly string[] = [
  '赋能',
  '抓手',
  '闭环',
  '旨在',
  '综上所述',
  '不难看出',
  '具有重要意义',
  '全方位',
  '多维度',
  '随着…的发展',
  '话不多说',
  '揭开底牌',
  '把天聊死',
  '不拽黑话',
  '死穴',
  '感谢聆听',
  '感谢各位聆听',
];

export const SPEAKING_TRAIT_META: Array<{
  id: SpeakingTrait;
  label: string;
  desc: string;
  promptRule: string;
}> = [
  {
    id: 'anticipate_objections',
    get label() { return tr('预判客户顾虑'); },
    get desc() { return tr('先替听众说出心里怀疑，再反手讲清兜底机制'); },
    get promptRule() { return tr('主动替听众说出心里的真实怀疑（例如“很多领导/团队会担心……”“大家看到这肯定会问……”），紧接着用具体机制打消顾虑，制造面对面对话感。'); },
  },
  {
    id: 'edge_case_proof',
    get label() { return tr('极端场景补刀'); },
    get desc() { return tr('用“如果 / 哪怕 / 甚至”讲透容错与真实边界'); },
    get promptRule() { return tr('不只讲顺风顺水的理想流程；只要画布或资料中涉及容错、零侵入、安全边界、异常处理或人工兜底，就落到一个具体突发瞬间（用“如果…… / 哪怕…… / 甚至……”）顺嘴补一句，建立极强的懂行信任感。'); },
  },
  {
    id: 'human_analogy',
    get label() { return tr('打比方讲人话'); },
    get desc() { return tr('把晦涩技术名词翻译成身边角色和日常动作'); },
    get promptRule() { return tr('把技术架构和专业能力翻译成一线角色的具体动作或日常比喻（如“绝不会背着人直接改掉底账”“先过一遍筛子再放行”），坚决不用宣传册口号，也不用“像一位永不疲倦的助手/导师”这类拟人空喻。'); },
  },
  {
    id: 'pain_before_solution',
    get label() { return tr('先痛点后解法'); },
    get desc() { return tr('先共情以前怎么干的麻烦，再引出新做法'); },
    get promptRule() { return tr('讲核心能力前，先用一句接地气的场景共情旧做法的痛点（如“以前要么……要么……”“最头疼的是……”），再顺势亮出新方案省掉了哪一步。'); },
  },
  {
    id: 'flowing_cadence',
    get label() { return tr('长短句自然呼吸'); },
    get desc() { return tr('娓娓道来、舒展顺口，不切碎成电报体'); },
    get promptRule() { return tr('允许在讲完整业务动线或因果链时写出舒展顺口的复合口语长句，再配一句干净利落的短句收口，像真人在屏幕旁娓娓道来，不要把每句话机械切碎成“金句卡片”。'); },
  },
  {
    id: 'conclusion_first',
    get label() { return tr('结论先行直奔数据'); },
    get desc() { return tr('减少铺垫，开门见山先给判断和硬结果'); },
    get promptRule() { return tr('每页开门见山先亮核心判断，紧接着摆最硬的 1～2 组真实数字或结果对比，减少客套铺垫。'); },
  },
];

const TRAIT_MAP = new Map(SPEAKING_TRAIT_META.map((t) => [t.id, t]));

export const TONE_DEFAULT_TRAITS: Record<SpeakingTone, SpeakingTrait[]> = {
  demo: ['anticipate_objections', 'edge_case_proof', 'human_analogy', 'flowing_cadence'],
  natural: ['human_analogy', 'pain_before_solution', 'flowing_cadence'],
  executive: ['conclusion_first', 'anticipate_objections'],
  keynote: ['pain_before_solution', 'human_analogy', 'conclusion_first'],
  concise: ['conclusion_first'],
};

const DEMO_FEW_SHOT_ANCHOR = `### 语感标杆对照（学习“冷静专业、句子好念顺嘴、主语完整、有自然缓冲”的职场讲演感，严禁照抄示例中的业务词）
- ❌ 禁止的 AI 公文报告腔：
  “本系统实现了数据治理与智能执行的双底座协同，通过本地规则校验保障合规性，有效提升业务流转效率并降低人工操作成本。”
- ❌ 禁止的卖课喊麦腔或过冲江湖短促腔：
  “各位好！今天只聊一件事，不拽技术黑话！表就在那儿，直接揭开底牌，把活干起来！”
- ❌ 禁止的伪软件实操腔（PPT 架构/方案页却假装在点软件界面）：
  “现在我点一下左侧按钮（等待 3 秒出结果），大家看右边弹出抽屉，我再点一下全部接受……”
- ❌ 禁止的书面分号长句与硬切英文（看着短，念出来喘不上气）：
  “AI 看到 emp_id 或 batch_no，只能临时猜含义；不同 Agent 各自解释『客户』，答案对不上；就算答对了，也不知道下一步怎么走。”
- ✅ 学习的冷静专业 PPT 讲演腔：
  “大家好，今天和大家聊一聊，怎么在不改动企业现有老系统的前提下，把 AI 稳稳接进真实业务流里。
  先看页面上这张三层架构图。最底层，企业原有的 ERP、CRM 和历史数据库全部保持原样，我们只接入只读通道把数据口径统一起来。这样 AI 引用的每一个数字，点开都能追回原始台账，不会靠模型凭空猜测。
  再往上看中间的权限与审批层。很多团队在上线 AI 时，最担心的是系统越权乱改业务数据。所以在这一层，查询和汇总这类低风险任务可以自动跑完。一旦涉及写入、改价或者外发指令，系统就会先拦下来并列出依据，**等业务负责人确认后才正式生效**。”`;

export const TONE_PROMPTS: Record<SpeakingTone, string> = {
  demo: `带看演示深聊风（PPT 现场讲演版）：像资深方案负责人在会议室大屏旁冷静、从容地带着听众一页页看懂方案。语流完整顺嘴、专业克制，80% 篇幅顺着 PPT 版面拆清逻辑因果与落地边界，按需在全篇最关键的 2～3 处点缀顾虑预判、边界兜底或日常类比，不喊麦、不抖机灵，也不在非产品截图页虚构软件点击动作。
${DEMO_FEW_SHOT_ANCHOR}`,
  natural: `自然交流风：像在会议室和业务方、同事面对面把方案聊透，松弛真诚、主语完整、有自然的语境铺垫和职场分寸感，既不端着念公文，也不用「把活干起来」「表就在那儿」这类偏江湖的短促腔。
- 正面语感示例（只学节奏与口吻）：
  “大家好，今天和大家聊一聊我们这套方案是怎么落地的。现阶段，很多团队已经把基础数据打通了，但是真让 AI 去接具体业务，还是很难直接上岗。真正的原因在于底层并不缺数据，缺的是把业务口径和执行规矩统一起来。”`,
  executive: `高管汇报风：面向决策层或评审专家，先亮结论再摆硬数据与落地边界，句子干净利落、专业稳重，不绕弯子不寒暄，同时保持主语清晰、上嘴顺畅，不写成电报提纲。
- 正面语感示例（只学节奏与口吻）：
  “大家好，先汇报核心结论。这套方案在售后组试跑了两周，人工复核耗时从每天 4 小时压到了 40 分钟。下面我重点讲清两件事，一是效率怎么来的，二是高风险工单的审批边界怎么守住。”`,
  keynote: `路演宣讲风：节奏起伏鲜明、有画面感和感染力，善用具体业务场景、反差数字和适度设问抓听众注意力，语言凝练有记忆点，但不油滑不喊麦。
- 正面语感示例（只学节奏与口吻）：
  “大家好。上个月我们在一家工厂做调研，发现一次临时缺料，计划员要翻五张表格、打十几通电话，半天时间就耗在来回核对上。如果系统能把这几张表的关系提前连成一张图，现场会变成什么样？”`,
  concise: `极简半脱稿风：每页保留定调核心句、关键数字与最要紧的一条因果解释，字数精炼但句子依然完整顺嘴，把展开发挥的空间留给演讲者现场自由补充。`,
};

// Rules shared by every prompt that writes a script.
export const SCRIPT_STYLE = `PPT 口播稿写法（核心目标：上嘴念着顺畅、听众一耳朵听懂、专业克制像真人开会交流）：
- **用嘴的语法说话，严禁用分号硬拼长句**：口播是靠耳朵听的，单句控制在自然一口气（通常 12～24 字），用句号或自然逗号断开。**严禁把 2～3 个无路标的并列长句用分号（；）粘成一坨**；遇到画面上有明确 01/02/03 分点的页面，可以用清晰的「第一，……第二，……第三，……」或「先看…再看…最后…」帮听众耳朵定位（只在连续 3 页以上机械重复同一报数模板时才需变化节奏）。
- **职场自然口吻，严禁“元话语”与卖课喊麦腔**：既不写书面报告腔，也不要为了“接地气”写成短视频喊麦或江湖短促腔（少用「今天只聊一件事」「表就在那儿」「把活干起来」「硬啃」「今天不拽黑话 / 听完就能拿去用」）；开头与转折保留正常主语和自然缓冲（如「现阶段，很多企业……」「真正的原因是……」「但是……」），让句子饱满顺口。
- **中英文与符号上嘴顺滑，禁用『』括词**：口播正文里遇到英文代码、字段名或缩写时，自然补一个中文类别缓冲词（如「emp_id 或 batch_no 这类表信息」）；乘号/除号等按口语读法写出（如写「23 乘 9」而非「23 × 9」）；提词器已有 **加粗** 标重读，**口播正文不要使用『』书名号式括号**，也不要写 \`（指左侧）\` \`（停顿）\` 这类舞台动作括号。
- **按 PPT 版面讲透重点，不照念卡片也不假装点软件**：顺着版面结构自然带视线（架构分层拆、对比先旧后新、案例讲真实业务动线，不把「原状/动作/变化」等大纲标签当台词念）；遇到 5 个以上时间节点或密集参数表，按「触发 → 峰值/关键动作 → 恢复/结果」分成 2～3 组讲重点转折，绝不逐条念流水账；非真实产品截图页不虚构软件点击操作。
- **自然承接前文，严禁复读“前面讲过”元套话**：内容上不把前面讲过的背景和机制重新科普一遍，但直接切入本页新增重点即可，**严禁在全篇反复说「前面讲过……」「前面提过……」「这一点前面已经交代过」「既然前面定下了……这里就不展开说了」这类生硬的自我提醒套话**。
- **严禁「幽灵承接」与悬空作答（页间衔接只认上一页 \`script\` 正文）**：演讲者在口播模式下**只念 \`script\`，不会念 \`guidance.transition\`**。因此本页 \`script\` 开头严禁回答或指代「只在上一页 \`guidance.transition\` 写过、但上一页 \`script\` 末尾根本没说出口」的问题（例如上一页 \`script\` 句号收尾，本页却突然以「答案是……」「完全不需要……」「没错，……」开口）。想用一问一答开场时，要么上一页 \`script\` 末尾确实问出了该问题，要么在本页开头自己先自然引出问题再答（如「说到落地，很多团队担心是不是要把老系统推倒重来，其实完全不需要。」）。
- **克制的排版、收口与事实底线**：按说话气口用 \\n 分成 1～4 段；每页只在最关键的 **1～3 处**用 **双星号** 加粗；\`/\` 换气停顿符宁少勿滥（仅超过 22 字无标点长分句按需放 0～2 处，句末标点前后与段尾绝不加 \`/\`）。至少一半内容页在核心结论落地处干脆收住，不每页末尾写「我们看下一页 / 接下来我们看…」式报幕预告；所有数字、专有名词与规则严格忠于页面与资料，绝不编造。
${SCRIPT_ANTI_AI_RULES}`;

export function resolveActiveCustomStyle(
  styleConfig?: ScriptStyleSettings,
): CustomSpeakingStyle | null {
  if (!styleConfig?.activeCustomStyleId || !Array.isArray(styleConfig.customStyles)) return null;
  return styleConfig.customStyles.find((s) => s.id === styleConfig.activeCustomStyleId) ?? null;
}

export function activeSpeakingStyleName(
  tone: SpeakingTone,
  styleConfig?: ScriptStyleSettings,
): string {
  const custom = resolveActiveCustomStyle(styleConfig);
  if (custom) return custom.name;
  return TONE_LABELS[tone] ?? TONE_LABELS.natural;
}

export function resolveEffectiveSpokenAliases(
  styleConfig?: ScriptStyleSettings,
  customStyle?: CustomSpeakingStyle | null,
): SpokenTermAlias[] {
  const resolvedCustom = customStyle === undefined ? resolveActiveCustomStyle(styleConfig) : customStyle;
  const source =
    styleConfig?.spokenAliases !== undefined
      ? styleConfig.spokenAliases
      : resolvedCustom?.spokenAliases ?? [];
  const out: SpokenTermAlias[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    const term = item.term.trim();
    const spoken = item.spoken.trim();
    if (!term || !spoken) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ term, spoken });
  }
  return out;
}

export function speakerStylePrompt(
  tone: SpeakingTone,
  speakerNotes: string,
  styleConfig?: ScriptStyleSettings,
): string {
  const customStyle = resolveActiveCustomStyle(styleConfig);
  const lines: string[] = [tr('## 口播语气与表达风格要求')];

  if (customStyle) {
    lines.push(tr('- 当前采用自定义风格「{0}」{1}：', customStyle.name, customStyle.description ? tr('（{0}）', customStyle.description) : ''));
    if (customStyle.instruction.trim()) {
      lines.push(customStyle.instruction.trim());
    }
  } else {
    const preset = uiLocale() === 'en'
      ? `${TONE_LABELS[tone]} · ${TONE_DESCRIPTIONS[tone]}`
      : TONE_PROMPTS[tone] ?? TONE_PROMPTS.natural;
    lines.push(tr('- 预设风格：{0}', preset));
  }

  const greeting = (customStyle?.audienceGreeting || styleConfig?.audienceGreeting || '').trim();
  if (greeting) {
    lines.push(tr('- 听众称呼与开场问候：统一称呼为「{0}」（自然穿插在开场和关键互动处，不必每页都喊）。', greeting));
  } else {
    lines.push(tr('- 开场问候习惯：开场默认自然使用「大家好」（避免生硬的「各位好」），并贴合当前听众角色。'));
  }

  const effectiveTraits =
    styleConfig?.traits !== undefined
      ? styleConfig.traits
      : customStyle?.traits !== undefined
        ? customStyle.traits
        : TONE_DEFAULT_TRAITS[tone] ?? [];
  if (effectiveTraits.length > 0) {
    lines.push(tr('- 可按需点缀的口播技巧（**克制使用：全篇按页面契合度分散穿插，严禁每页把所有技巧硬塞一遍**）：'));
    for (const tid of effectiveTraits) {
      const meta = TRAIT_MAP.get(tid);
      if (meta) lines.push(`  - **${meta.label}**${tr('：')}${meta.promptRule}`);
    }
  }

  const effectiveBanned =
    styleConfig?.bannedWords !== undefined
      ? styleConfig.bannedWords
      : customStyle?.bannedWords !== undefined
        ? customStyle.bannedWords
        : defaultBannedWords();
  if (effectiveBanned.length > 0) {
    lines.push(tr('- 禁用词 / 避雷词（严禁出现）：{0}。', effectiveBanned.join(tr('、'))));
  }

  const effectiveAliases = resolveEffectiveSpokenAliases(styleConfig, customStyle);
  if (effectiveAliases.length > 0) {
    lines.push(
      tr('- 口头叫法 / 术语读法对照（凡涉及下列术语或英文标识，口播正文请按右侧口语习惯表达）：\n{0}', effectiveAliases
        .map((a) => `  - ${tr('「{0}」', a.term)}→${tr('「{0}」', a.spoken)}`)
        .join('\n')),
    );
  }

  const refSample = (customStyle?.referenceSample || styleConfig?.referenceSample || '').trim();
  if (refSample) {
    lines.push(
      tr('- 风格参考范例（**只模仿这段话的语气、口吻、句式节奏与推进方式，严禁照抄其中的行业名词、产品名或案例事实**）：\n"""\n{0}\n"""', refSample),
    );
  }

  const customNotes = speakerNotes.trim();
  if (customNotes) {
    lines.push(tr('- 演讲者个人说话习惯 / 原话样本（请贴合这种口吻和用词习惯）：\n{0}', customNotes));
  }

  return lines.join('\n');
}

// The slide's job and its neighbours, so the script opens and hands over in the right place.
export function roleText(slides: DeckSlide[], slide: DeckSlide): string {
  const role = slideRole(slides, slide);
  const shown = slide.hidden ? slides : slides.filter((s) => !s.hidden);
  const at = shown.findIndex((s) => s.index === slide.index);
  const prev = at > 0 ? shown[at - 1] : null;
  const next = at >= 0 && at < shown.length - 1 ? shown[at + 1] : null;
  return `这一页在整场里是「${ROLE_NAMES[role]}」。${ROLE_GUIDE[role]}
上一页：${prev ? `P${prev.index} ${prev.title}` : '（没有，这是第一页）'}；下一页：${next ? `P${next.index} ${next.title}` : '（没有，这是最后一页）'}。`;
}
