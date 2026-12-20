// How the spoken script is written: each slide has a job in the talk (opening, agenda, section break,
// content, case, close), the voice is spoken and audience-first, and users can freely compose built-in
// tones, custom style presets, delivery traits, banned words, and reference speech samples.

import { isLight } from './pace';
import { SCRIPT_ANTI_AI_RULES } from './studio-copy-rules';
import type { CustomSpeakingStyle, DeckSlide, ScriptStyleSettings, SpeakingTone, SpeakingTrait } from './types';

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
    '开场白（PPT 封面）：简短问候后，用一句大白话点明整份方案的核心价值（替业务解决什么真问题），再用一句话引出接下来要讲的主线。严禁提前剧透后面架构层细节，严禁说“今天不拽黑话/听完有底气”之类的空洞元话语。',
  agenda:
    '大纲页（PPT 目录）：用一条清晰的逻辑递进或业务动线，把接下来的几个章节为什么按这个顺序推进讲顺，干净利落；绝不要把封面页已经说过的定位和架构换种说法复述一遍。',
  section:
    '过渡页（PPT 章节页）：1～2 句话收束上一章的核心结论，顺势抛出下一章要回答的关键问题（例如“理清了整体定位，接下来我们看……”），不拖沓、不喊口号。',
  content:
    '内容页（PPT 正文）：按这一页的版面结构带听众看懂逻辑，绝不照念卡片条目！架构图按分层顺序拆、对比页先破旧做法再亮新方案、流程页顺着步骤讲前因后果、数据页先抛结论再讲体感；不要在非产品截图页里假装“点击按钮/操作界面”。',
  case: '案例页（PPT 案例）：直接按真实业务故事动线讲清“旧做法怎么卡住 → 接上后做了什么 → 现场发生什么变化”，紧扣页面数据与事实；**严禁把“原状、动作、变化、业务变化、第一条/第二条”这类大纲标签词或栏位编号当台词念出来**。',
  closing: '结束语（PPT 尾页）：一句沉稳有力的判断回扣开场核心价值，给出清晰的下一步推进建议，真诚自然致谢（如“今天就聊到这，谢谢大家，欢迎提问交流”），**绝不说“感谢聆听 / 感谢各位聆听”**。',
};

export const ROLE_NAMES: Record<SlideRole, string> = {
  opening: '开场白',
  agenda: '大纲页',
  section: '过渡页',
  content: '内容页',
  case: '案例页',
  closing: '结束语',
};

export const TONE_LABELS: Record<SpeakingTone, string> = {
  demo: '带看演示',
  natural: '自然交流',
  executive: '高管汇报',
  keynote: '路演宣讲',
  concise: '极简半脱稿',
};

export const TONE_DESCRIPTIONS: Record<SpeakingTone, string> = {
  demo: '资深方案负责人现场讲 PPT 的语感：冷静克制、顺着页面结构把机制讲透，按需点缀客户顾虑预判与边界兜底，绝不念稿也不喊麦。',
  natural: '像在会议室和业务方、同事面对面聊方案，松弛真诚、有对话感，把书面长句化开成大白话。',
  executive: '面向决策层或评审专家：第一句直接给结论，接着摆核心数据和结果，干脆利落，不寒暄不铺垫。',
  keynote: '节奏起伏鲜明、有画面感和感染力，善用场景对比与适度设问抓听众注意力，适合讲标或公开演讲。',
  concise: '每段只保留定调核心句和关键数据对比，字数比常规更精炼，把展开空间留给现场自由发挥。',
};

export const DEFAULT_BANNED_WORDS: string[] = [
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
    label: '预判客户顾虑',
    desc: '先替听众说出心里怀疑，再反手讲清兜底机制',
    promptRule:
      '主动替听众说出心里的真实怀疑（例如“很多领导/团队会担心……”“大家看到这肯定会问……”），紧接着用具体机制打消顾虑，制造面对面对话感。',
  },
  {
    id: 'edge_case_proof',
    label: '极端场景补刀',
    desc: '用“如果 / 哪怕 / 甚至”讲透容错与真实边界',
    promptRule:
      '不只讲顺风顺水的理想流程；只要画布或资料中涉及容错、零侵入、安全边界、异常处理或人工兜底，就落到一个具体突发瞬间（用“如果…… / 哪怕…… / 甚至……”）顺嘴补一句，建立极强的懂行信任感。',
  },
  {
    id: 'human_analogy',
    label: '打比方讲人话',
    desc: '把晦涩技术名词翻译成身边角色和日常动作',
    promptRule:
      '把技术架构和专业能力翻译成一线角色的具体动作或日常比喻（如“绝不会背着人直接改掉底账”“先过一遍筛子再放行”），坚决不用宣传册口号，也不用“像一位永不疲倦的助手/导师”这类拟人空喻。',
  },
  {
    id: 'pain_before_solution',
    label: '先痛点后解法',
    desc: '先共情以前怎么干的麻烦，再引出新做法',
    promptRule:
      '讲核心能力前，先用一句接地气的场景共情旧做法的痛点（如“以前要么……要么……”“最头疼的是……”），再顺势亮出新方案省掉了哪一步。',
  },
  {
    id: 'flowing_cadence',
    label: '长短句自然呼吸',
    desc: '娓娓道来、舒展顺口，不切碎成电报体',
    promptRule:
      '允许在讲完整业务动线或因果链时写出舒展顺口的复合口语长句，再配一句干净利落的短句收口，像真人在屏幕旁娓娓道来，不要把每句话机械切碎成“金句卡片”。',
  },
  {
    id: 'conclusion_first',
    label: '结论先行直奔数据',
    desc: '减少铺垫，开门见山先给判断和硬结果',
    promptRule:
      '每页开门见山先亮核心判断，紧接着摆最硬的 1～2 组真实数字或结果对比，减少客套铺垫。',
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

const DEMO_FEW_SHOT_ANCHOR = `### 语感标杆对照（学习“冷静专业、按 PPT 版面拆解逻辑、句句落肉”的演示语感与节奏，严禁照抄示例中的任何业务词或案例）
- ❌ 禁止的 AI 公文报告腔：
  “本系统实现了数据治理与智能执行的双底座协同，通过本地规则校验保障合规性，有效提升业务流转效率并降低人工操作成本。”
- ❌ 禁止的卖课喊麦腔与“元话语”（反复谈论“这场怎么讲/听完有什么用”而不是讲方案本身）：
  “各位同事好！今天咱们不拽技术黑话、不碰一行代码！大家见客户肯定常被追问三个死穴，讲浅了怕被当成套壳，讲深了又容易把天聊死。话不多说，咱们直接揭开第一张底牌，听完就能直接转成对客话术！”
- ❌ 禁止的伪软件实操腔（PPT 架构/方案页却假装在点软件界面）：
  “现在我点一下左侧按钮（等待 3 秒出结果），大家看右边弹出抽屉，我再点一下『全部接受』……”
- ✅ 学习的冷静专业 PPT 讲演腔：
  “各位好，今天这套方案只解决一件事，**不动企业现有的老系统，把 AI 稳稳接进真实业务流里**。
  大家看页面上这张三层架构图。最底下这层，原有的 ERP、CRM 和历史数据库全部原封不动，我们只接一层只读通道理顺数据口径，让 AI 引用的每个数字后面都挂着原始台账出处，不靠模型凭空猜。
  再往上看中间的权限与审批层。很多团队一听让 AI 干活，最担心它越权乱改业务数据，所以这一层把动作拆得很细，查询和汇总这类低风险任务自动跑完，但凡涉及写入、改价或外发指令，系统都会自动挂起并列出修改依据，**等业务负责人确认才生效**。”`;

export const TONE_PROMPTS: Record<SpeakingTone, string> = {
  demo: `带看演示深聊风（PPT 现场讲演版）：像一位极其懂业务一线的资深方案负责人，站在大屏旁冷静、克制、句句落肉地带着听众一页页看懂 PPT。80% 篇幅用来顺着 PPT 版面结构（分层架构、左右对比、流程链路、数据表）讲清逻辑因果、具体机制与落地边界；只在全篇最关键的 2～3 处自然点缀“预判疑问 / 边界兜底 / 身边类比”，绝不油滑喊麦、绝不念 PPT 宣传词，也不在非产品截图页虚构软件点击动作。
${DEMO_FEW_SHOT_ANCHOR}`,
  natural:
    '自然交流风：像在会议室和业务方、同事面对面讲清楚一件事，松弛真诚、克制有对话感，把书面长句化开成大白话，不油滑不煽情，避免每页反复使用同一个口头禅。',
  executive:
    '高管汇报风：面向决策层或评审专家，结论前置、直切要害，只讲最关键的判断、硬数据和落地风险兜底，干脆利落，不寒暄、不煽情、不绕弯子。',
  keynote:
    '路演宣讲风：节奏起伏鲜明、有画面感和感染力，善用场景对比、反差数字和适度设问抓听众注意力，语言凝练有记忆点。',
  concise:
    '极简半脱稿风：只写每段定调的核心句与关键数据对比句，总字数比常规更精炼，把展开空间留给演讲者现场自然发挥。',
};

// Rules shared by every prompt that writes a script.
export const SCRIPT_STYLE = `PPT 口播稿的写法（冷静专业、顺着 PPT 版面讲透逻辑、句句落肉、像真人在会议室脱稿交流）：
- **按 PPT 版面叙事，绝不照念卡片，也不假装点软件**：PPT 台面呈现结论与骨架，口播负责把背后的“为什么、怎么配合、边界在哪”讲透。顺着这一页真实的版面结构牵引视线（架构页从底往上或分层拆解、对比页先破左栏旧做法再亮右栏新方案、流程页按步骤讲前因后果、数据页先给反差再落体感）；**严禁在架构/概念/方案页里虚构“我点一下按钮 / 等待几秒 / 弹出抽屉”等软件实操口吻**（仅当该页明确嵌入了真实产品界面截图或演示视频时，才按界面交互讲解）。
- **视线引导融进正文，不写脚本括号**：直接用自然口语带视线（如“先看左边这组对比”“再往上看中间这一层”），不要在口播正文里插入 \`（指左侧）\`、\`（切回主窗口）\`、\`（停顿）\` 这类舞台动作括号，保持上台扫读干净顺滑；核心模块名或专有概念可按需用『』突出。
- **严禁“元话语”与卖课喊麦腔**：直接讲方案、画面与真实机制，严禁反复谈论“这场汇报怎么讲/今天不拽黑话/听完就能拿去用/话不多说揭开第一张底牌”这类空洞凑字数的话；信息量少的封面/目录/过渡页宁短勿水，绝不为凑时长预算硬拉字数。
- **杜绝模板腔、连续报数疲劳与隔页失忆重讲**：严禁在相邻页面重复相同的起手式；**不要连续 3 页以上都用「顺着画面看 + 第一/第二/第三」导游报数结构**（对比页先破后立、案例页讲真实业务故事动线不念大纲标签、观点页先结论后举例，只在确有先后工序的流程页报步数）；**跨页自带前文记忆**：如果后面页面画布再次提到前面已经展开过的机制（如只读接入、人工审批等），绝不装作第一次见到重新科普一遍，用半句前文记忆带过（如“前面讲过的只读挂接和人工审批是底线，这里重点补两道新管控”），把篇幅留给本页新增细节。
- **克制的排版与重读标记**：按说话气口用换行符（\\n）自然分成 1～4 段（每段 1～2 句顺口完整话，不要切碎成电报体）。每页只在最关键的 **1～3 处**核心判断、机制结论或数字上用 **双星号** 加粗（绝不要每句都加粗）；\`/\` 换气停顿符宁少勿滥，**只在超过 22 字的无标点长分句中间按需放 0～2 处**，十几字的短句一口气说完绝不用 \`/\` 切碎，且**严禁在句号/问号/感叹号/分号/冒号前后或换行处加 \`/\`**。
- **讲细节与数据有体感，绝不编造**：所有数字、接口、边界规则与场景例子必须来自页面画布、大纲口径、背景资料或知识库，绝不杜撰未给出的客户名或百分比。
- **干脆收口、不每页报幕**：全篇**至少一半以上的内容页在重锤结论或动作落地处直接干脆收住**（真人在会议室讲完这句就会直接停顿按翻页器），**严禁每页末尾都写「我们看下一页 / 我们往下看 / 接下来我们看…」式的报幕预告句**；\`guidance.transition\` 留给提词卡扫读即可，不必每页都硬念进 \`script\` 末尾（仅在跨大章节或强因果悬念处偶用 1～2 处）；换到新模块或新话题时直接入题看画面，不硬凑「这也解释了为什么……」「顺着这个逻辑……」。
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

export function speakerStylePrompt(
  tone: SpeakingTone,
  speakerNotes: string,
  styleConfig?: ScriptStyleSettings,
): string {
  const customStyle = resolveActiveCustomStyle(styleConfig);
  const lines: string[] = ['## 口播语气与表达风格要求'];

  if (customStyle) {
    lines.push(`- 当前采用自定义风格「${customStyle.name}」${customStyle.description ? `（${customStyle.description}）` : ''}：`);
    if (customStyle.instruction.trim()) {
      lines.push(customStyle.instruction.trim());
    }
  } else {
    lines.push(`- 预设风格：${TONE_PROMPTS[tone] ?? TONE_PROMPTS.natural}`);
  }

  const greeting = (customStyle?.audienceGreeting || styleConfig?.audienceGreeting || '').trim();
  if (greeting) {
    lines.push(`- 听众称呼习惯：统一称呼为「${greeting}」（自然穿插在开场和关键互动处，不必每页都喊）。`);
  }

  const effectiveTraits =
    styleConfig?.traits !== undefined
      ? styleConfig.traits
      : customStyle?.traits !== undefined
        ? customStyle.traits
        : TONE_DEFAULT_TRAITS[tone] ?? [];
  if (effectiveTraits.length > 0) {
    lines.push('- 可按需点缀的口播技巧（**克制使用：全篇按页面契合度分散穿插，严禁每页把所有技巧硬塞一遍**）：');
    for (const tid of effectiveTraits) {
      const meta = TRAIT_MAP.get(tid);
      if (meta) lines.push(`  - **${meta.label}**：${meta.promptRule}`);
    }
  }

  const effectiveBanned =
    styleConfig?.bannedWords !== undefined
      ? styleConfig.bannedWords
      : customStyle?.bannedWords !== undefined
        ? customStyle.bannedWords
        : DEFAULT_BANNED_WORDS;
  if (effectiveBanned.length > 0) {
    lines.push(`- 禁用词 / 避雷词（严禁出现）：${effectiveBanned.join('、')}。`);
  }

  const refSample = (customStyle?.referenceSample || styleConfig?.referenceSample || '').trim();
  if (refSample) {
    lines.push(
      `- 风格参考范例（**只模仿这段话的语气、口吻、句式节奏与推进方式，严禁照抄其中的行业名词、产品名或案例事实**）：\n"""\n${refSample}\n"""`,
    );
  }

  const customNotes = speakerNotes.trim();
  if (customNotes) {
    lines.push(`- 演讲者个人说话习惯 / 原话样本（请贴合这种口吻和用词习惯）：\n${customNotes}`);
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
