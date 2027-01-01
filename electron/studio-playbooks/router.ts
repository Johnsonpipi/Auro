import type { DeckBrief, DeckDeliveryMode, DeckPlaybookId, PptStyleId } from '../types';
import { getStylePreset } from '../ppt-styles';
import {
  DEFAULT_PLAYBOOK_ID,
  getDeckPlaybook,
  listDeckPlaybooks,
  type LoadedDeckPlaybook,
  resolveValidPlaybookId,
} from './registry';

export interface PlaybookRouteInput {
  userPrompt?: string;
  brief?: DeckBrief;
  uploadedImagesCount?: number;
  uploadedVideosCount?: number;
  existingPlaybookId?: unknown;
  playbookPinned?: boolean;
  existingDeliveryMode?: unknown;
  preferredStyleId?: PptStyleId;
}

export interface PlaybookRouteRecommendation {
  playbookId: DeckPlaybookId;
  deliveryMode: DeckDeliveryMode;
  confidence: 'pinned' | 'explicit' | 'locked' | 'inferred' | 'default';
  reason: string;
}

const EXPLICIT_MANUAL_RE =
  /操作手册|使用手册|用户手册|上手手册|上手指南|操作指南|使用指南|实操手册|实操培训|培训手册|操作教程|使用教程|安装指南|配置手册|配置指南|运维手册|排错手册|故障排查手册|\b(?:user\s*(?:manual|guide)|training\s*manual|operations?\s*manual|installation\s*guide|getting\s*started\s*guide|quick\s*start\s*guide|walkthrough|sop)\b/i;

const EXPLICIT_PRODUCT_RE =
  /产品介绍|产品发布|新品发布|发布会|产品推介|产品宣讲|产品亮点|功能介绍|特性介绍|产品彩页|产品手册|功能路演|\b(?:product\s*(?:intro(?:duction)?|overview|demo|presentation)|product\s*launch|product\s*showcase|feature\s*showcase|release\s*deck)\b/i;

const EXPLICIT_BP_RE =
  /商业计划书|融资路演|创投路演|投资人路演|融资计划书|创业计划书|(?:项目路演|融资|创业|路演|投资人|阅读版)\s*BP\b|(?:天使轮|种子轮|Pre-?A\s*轮?|A\s*轮|B\s*轮|C\s*轮)\s*(?:融资|路演|BP|计划书)|(?:撰写|制作|生成|整理|写|做|改)(?:一份|一套|个)?\s*BP\b|\bBP\s*(?:文稿|PPT|课件|大纲|路演)|\b(?:business\s*plan|investor\s*pitch|pitch\s*deck|investor\s*deck|fundraising\s*deck|vc\s*pitch)\b/i;

const EXPLICIT_TECH_RE =
  /技术方案|架构评审|技术评审|架构设计|系统架构设计|重构方案|性能优化方案|技术分享|故障复盘|事故复盘|线上故障|技术演进|容量规划|\b(?:rfc|tech(?:nical)?\s*(?:review|proposal)|architecture\s*review|design\s*doc|postmortem|post-mortem|incident\s*review)\b/i;

const EXPLICIT_WORK_REVIEW_RE =
  /工作汇报|工作总结|经营复盘|业务复盘|季度复盘|月度复盘|年度复盘|项目复盘|季度汇报|月度汇报|年中总结|年终总结|年终汇报|述职汇报|周报|月报|季报|\bOKR\s*(?:复盘|汇报|总结|对账|回顾)|\b(?:qbr|mbr|wbr|(?:weekly|monthly|quarterly|annual)\s*(?:business\s*)?review|(?:weekly|monthly|quarterly|annual|status)\s*report|work\s*review|business\s*review|okr\s*review)\b/i;

const EXPLICIT_RESEARCH_RE =
  /行业研究|行研|研报|调研报告|市场调研|行业调研|用户调研|竞品分析|竞品研究|竞品调研|行业报告|行业分析|市场分析报告|市场洞察|赛道分析|产业研究|咨询报告|\b(?:industry\s*research|market\s*research|research\s*report|competitive\s*analysis|competitor\s*analysis|market\s*analysis)\b/i;

const EXPLICIT_KEYNOTE_RE =
  /主题演讲|大会演讲|大会主旨|主旨演讲|峰会演讲|行业峰会|年度演讲|开幕演讲|\bTED\s*(?:演讲|风格)|大屏演讲|愿景宣讲|舞台演讲|\b(?:keynote|keynote\s*speech|conference\s*talk|ted\s*talk|plenary\s*talk)\b/i;

const EXPLICIT_SOLUTION_RE =
  /解决方案|售前方案|政企方案|投标方案|汇报方案|立项汇报|立项答辩|项目答辩|建设方案|实施方案|专项汇报|\b(?:solution (?:pitch|proposal|presentation)|sales proposal|implementation plan|project defense|project proposal|bid proposal)\b/i;

const HANDOUT_MODE_RE =
  /外发阅读|外发传阅|自学手册|自学阅读|静态阅读|静态手册|无需讲稿|不用讲演|不演讲|发给客户看|发给投资人看|外发给投资人|阅读版\s*BP|打印传阅|\b(?:handouts?|self[- ]study|for offline reading|printable guide)\b/i;

const TRAINING_MODE_RE = /实操培训|现场带教|带教培训|新员工培训|上手培训|跟做演练|\b(?:hands[- ]on training|new (?:hire|employee) training|training (?:session|workshop)|instructor[- ]led training)\b/i;

const LIVE_TALK_MODE_RE =
  /现场汇报|现场演讲|现场主讲|上台汇报|上台演讲|口头汇报|口播汇报|大会发言|路演演讲|用来现场讲|用于现场讲|\blive[\s-]*(?:talk|presentation|pitch|speech)\b/i;

const MANUAL_SIGNAL_RE =
  /步骤\s*[1一①]|第\s*[1一]\s*步|快捷键|常见报错|故障排查|点击【|菜单路径|前置条件|安装与配置/g;

const PRODUCT_SIGNAL_RE =
  /核心卖点|核心亮点|重磅发布|全新一代|版本对比|功能矩阵|产品体验|实机演示|开箱即用/g;

const BP_SIGNAL_RE =
  /融资规划|融资金额|资金用途|出让股份|投前估值|投后估值|天使轮|Pre-?A|单位经济|Unit\s*Economics|\bLTV\b|\bCAC\b|\bTAM\b[\s/·]+\bSAM\b|\bSOM\b|\bARR\b|回本周期|竞争壁垒|盈利模式|股权结构|退出机制/gi;

const TECH_SIGNAL_RE =
  /\bNon-?Goals\b|\bTrade-?offs?\b|压测|\bP99\b|\bP95\b|\bQPS\b|\bTPS\b|灰度发布|回滚预案|架构演进|根因分析|故障时间线|\b5-?Why\b|\bAction\s*Items\b|\bSLA\b|\bSLO\b|吞吐量|连接池|缓存击穿/gi;

const WORK_REVIEW_SIGNAL_RE =
  /达成率|目标值|实际完成|\bKPI\s*达成|\bOKR\b|偏差归因|未达标|纠偏动作|下季(?:度)?计划|下月计划|需支持事项|经营复盘|核心战绩/gi;

const RESEARCH_SIGNAL_RE =
  /样本量|问卷调研|受访者|渗透率|市占率|市场份额|\bCR3\b|\bCR5\b|\bCAGR\b|年复合增长率|产业链|竞品矩阵|数据来源|统计口径|行业趋势|研究结论/gi;

const KEYNOTE_SIGNAL_RE =
  /开场故事|核心金句|主旨演讲|大会主题|反常识|时代拐点|听众共鸣|大屏画面|行动号召|愿景宣言/g;

function countRegexMatches(text: string, re: RegExp): number {
  if (!text) return 0;
  re.lastIndex = 0;
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

function inferDeliveryMode(
  combinedPromptAndNotes: string,
  playbookId: DeckPlaybookId,
  existingMode?: unknown,
): DeckDeliveryMode {
  if (HANDOUT_MODE_RE.test(combinedPromptAndNotes)) return 'handout';
  if (TRAINING_MODE_RE.test(combinedPromptAndNotes)) return 'training';
  if (LIVE_TALK_MODE_RE.test(combinedPromptAndNotes)) return 'live-talk';
  if (
    typeof existingMode === 'string' &&
    (existingMode === 'live-talk' || existingMode === 'training' || existingMode === 'handout')
  ) {
    return existingMode;
  }
  return getDeckPlaybook(playbookId).defaultDeliveryMode;
}

function findMatchingCustomPlaybook(text: string): { playbook: LoadedDeckPlaybook; matchedToken: string } | null {
  const lower = (text || '').trim().toLowerCase();
  if (!lower) return null;
  const customs = listDeckPlaybooks().filter((pb) => pb.source === 'custom');
  for (const pb of customs) {
    if (pb.id.length >= 4 && lower.includes(pb.id.toLowerCase())) {
      return { playbook: pb, matchedToken: pb.id };
    }
    const cleanName = pb.name.trim().toLowerCase();
    if (cleanName.length >= 2 && lower.includes(cleanName)) {
      return { playbook: pb, matchedToken: pb.name };
    }
    for (const kw of pb.triggerKeywords ?? []) {
      const token = kw.trim().toLowerCase();
      if (token.length >= 2 && lower.includes(token)) {
        return { playbook: pb, matchedToken: kw.trim() };
      }
    }
  }
  return null;
}

/**
 * 0ms deterministic Playbook intent router.
 * - A manual chat selection takes precedence over prompt keywords, attachments and template defaults.
 * - Otherwise explicit genre keywords in the user's current prompt win (including installed custom Playbooks!).
 * - If the outline already locked a valid `existingPlaybookId`, preserve it cleanly.
 * - If the chosen visual template (`preferredStyleId`) is paired with a custom Playbook, honor that pairing.
 * - Otherwise inspect brief filenames, notes, and uploaded media density to recommend the best Playbook.
 */
export function recommendDeckPlaybook(input: PlaybookRouteInput): PlaybookRouteRecommendation {
  const prompt = (input.userPrompt || '').trim();
  const briefMeta = [
    input.brief?.background || '',
    input.brief?.notes || '',
    ...(input.brief?.files ?? []).map((f) => f.name || ''),
  ].join('\n');
  const briefBodySample = (input.brief?.files ?? [])
    .map((f) => (f.text || '').slice(0, 4000))
    .join('\n');
  const modeProbeText = `${prompt}\n${input.brief?.background || ''}\n${input.brief?.notes || ''}`;
  const existingPlaybook = resolveValidPlaybookId(input.existingPlaybookId);
  const existingModeFor = (targetId: DeckPlaybookId): unknown =>
    existingPlaybook === targetId ? input.existingDeliveryMode : undefined;

  const pinned = input.playbookPinned && existingPlaybook;
  if (pinned) {
    return {
      playbookId: pinned,
      deliveryMode: inferDeliveryMode(modeProbeText, pinned, input.existingDeliveryMode),
      confidence: 'pinned',
      reason: '用户通过斜杠命令指定了文稿体裁，请保持该体裁',
    };
  }

  // 1a. Explicit custom Playbook match in user prompt (highest priority for user-defined genres!)
  const customPromptHit = findMatchingCustomPlaybook(prompt);
  if (customPromptHit) {
    return {
      playbookId: customPromptHit.playbook.id,
      deliveryMode: inferDeliveryMode(modeProbeText, customPromptHit.playbook.id, existingModeFor(customPromptHit.playbook.id)),
      confidence: 'explicit',
      reason: `用户指令命中自定义体裁「${customPromptHit.playbook.name}」（关键词：${customPromptHit.matchedToken}）`,
    };
  }

  // 1b. Explicit built-in user prompt override (disambiguated across all 8 built-ins)
  const promptManual = EXPLICIT_MANUAL_RE.test(prompt);
  const promptBp = EXPLICIT_BP_RE.test(prompt);
  const promptTech = EXPLICIT_TECH_RE.test(prompt);
  const promptWorkReview = EXPLICIT_WORK_REVIEW_RE.test(prompt);
  const promptResearch = EXPLICIT_RESEARCH_RE.test(prompt);
  const promptKeynote = EXPLICIT_KEYNOTE_RE.test(prompt);
  const promptProduct = EXPLICIT_PRODUCT_RE.test(prompt);
  const promptSolution = EXPLICIT_SOLUTION_RE.test(prompt);

  if (promptManual && !promptSolution && !promptBp) {
    return {
      playbookId: 'user-manual',
      deliveryMode: inferDeliveryMode(modeProbeText, 'user-manual', existingModeFor('user-manual')),
      confidence: 'explicit',
      reason: '用户指令明确要求制作操作手册/上手指南/实操培训文稿',
    };
  }
  if (promptBp && !promptManual) {
    return {
      playbookId: 'business-plan',
      deliveryMode: inferDeliveryMode(modeProbeText, 'business-plan', existingModeFor('business-plan')),
      confidence: 'explicit',
      reason: '用户指令明确要求制作商业计划书（BP）/融资路演文稿',
    };
  }
  if (promptTech && !promptManual && !promptSolution && !promptBp) {
    return {
      playbookId: 'tech-review',
      deliveryMode: inferDeliveryMode(modeProbeText, 'tech-review', existingModeFor('tech-review')),
      confidence: 'explicit',
      reason: '用户指令明确要求制作技术方案评审（RFC）/架构设计/故障复盘文稿',
    };
  }
  if (promptWorkReview && !promptManual && !promptSolution && !promptBp && !promptTech) {
    return {
      playbookId: 'work-review',
      deliveryMode: inferDeliveryMode(modeProbeText, 'work-review', existingModeFor('work-review')),
      confidence: 'explicit',
      reason: '用户指令明确要求制作工作汇报/经营复盘/OKR总结文稿',
    };
  }
  if (promptResearch && !promptManual && !promptSolution && !promptBp && !promptWorkReview && !promptTech) {
    return {
      playbookId: 'industry-research',
      deliveryMode: inferDeliveryMode(modeProbeText, 'industry-research', existingModeFor('industry-research')),
      confidence: 'explicit',
      reason: '用户指令明确要求制作行业研究/市场调研/竞品分析报告',
    };
  }
  if (promptKeynote && !promptManual && !promptSolution && !promptBp && !promptProduct) {
    return {
      playbookId: 'keynote-speech',
      deliveryMode: inferDeliveryMode(modeProbeText, 'keynote-speech', existingModeFor('keynote-speech')),
      confidence: 'explicit',
      reason: '用户指令明确要求制作主题演讲/大会 Keynote 文稿',
    };
  }
  if (promptProduct && !promptSolution && !promptManual) {
    return {
      playbookId: 'product-showcase',
      deliveryMode: inferDeliveryMode(modeProbeText, 'product-showcase', existingModeFor('product-showcase')),
      confidence: 'explicit',
      reason: '用户指令明确要求制作产品介绍/特性发布/功能推介文稿',
    };
  }
  if (promptSolution && !promptManual) {
    return {
      playbookId: 'solution-pitch',
      deliveryMode: inferDeliveryMode(modeProbeText, 'solution-pitch', existingModeFor('solution-pitch')),
      confidence: 'explicit',
      reason: '用户指令明确指向解决方案汇报或项目答辩',
    };
  }

  // 2. Preserve already-selected outline Playbook when no explicit switch was requested
  if (existingPlaybook) {
    return {
      playbookId: existingPlaybook,
      deliveryMode: inferDeliveryMode(modeProbeText, existingPlaybook, input.existingDeliveryMode),
      confidence: 'locked',
      reason: `沿用当前大纲已锁定的体裁（${existingPlaybook}）`,
    };
  }

  // 2b. Custom Playbook match in brief metadata/filenames or paired visual template (`defaultPlaybookId` / `pairedStyleId`)
  const customBriefHit = findMatchingCustomPlaybook(briefMeta);
  if (customBriefHit) {
    return {
      playbookId: customBriefHit.playbook.id,
      deliveryMode: inferDeliveryMode(modeProbeText, customBriefHit.playbook.id),
      confidence: 'inferred',
      reason: `参考材料命中自定义体裁「${customBriefHit.playbook.name}」（关键词：${customBriefHit.matchedToken}）`,
    };
  }

  if (input.preferredStyleId) {
    let pairedId: string | null = null;
    try {
      const preset = getStylePreset(input.preferredStyleId);
      pairedId = resolveValidPlaybookId(preset.defaultPlaybookId);
    } catch {
      pairedId = null;
    }
    if (!pairedId) {
      const reverseHit = listDeckPlaybooks().find(
        (pb) => pb.source === 'custom' && pb.pairedStyleId === input.preferredStyleId,
      );
      if (reverseHit) pairedId = reverseHit.id;
    }
    if (pairedId) {
      const pb = getDeckPlaybook(pairedId);
      return {
        playbookId: pb.id,
        deliveryMode: inferDeliveryMode(modeProbeText, pb.id, input.existingDeliveryMode),
        confidence: 'inferred',
        reason: `当前选用的视觉模板绑定了配套体裁「${pb.name}」`,
      };
    }
  }

  // 3. Infer from brief titles, notes, and content signals
  const metaManual = EXPLICIT_MANUAL_RE.test(briefMeta);
  const metaBp = EXPLICIT_BP_RE.test(briefMeta);
  const metaTech = EXPLICIT_TECH_RE.test(briefMeta);
  const metaWorkReview = EXPLICIT_WORK_REVIEW_RE.test(briefMeta);
  const metaResearch = EXPLICIT_RESEARCH_RE.test(briefMeta);
  const metaKeynote = EXPLICIT_KEYNOTE_RE.test(briefMeta);
  const metaProduct = EXPLICIT_PRODUCT_RE.test(briefMeta);
  const metaSolution = EXPLICIT_SOLUTION_RE.test(briefMeta);

  if (metaManual && !metaSolution && !metaBp) {
    return {
      playbookId: 'user-manual',
      deliveryMode: inferDeliveryMode(modeProbeText, 'user-manual'),
      confidence: 'inferred',
      reason: '参考资料文件名或背景说明指向操作手册/使用指南',
    };
  }
  if (metaBp && !metaManual) {
    return {
      playbookId: 'business-plan',
      deliveryMode: inferDeliveryMode(modeProbeText, 'business-plan'),
      confidence: 'inferred',
      reason: '参考资料文件名或背景说明指向商业计划书（BP）/融资路演',
    };
  }
  if (metaTech && !metaManual && !metaSolution && !metaBp) {
    return {
      playbookId: 'tech-review',
      deliveryMode: inferDeliveryMode(modeProbeText, 'tech-review'),
      confidence: 'inferred',
      reason: '参考资料文件名或背景说明指向技术方案评审/架构设计/故障复盘',
    };
  }
  if (metaWorkReview && !metaManual && !metaSolution && !metaBp && !metaTech) {
    return {
      playbookId: 'work-review',
      deliveryMode: inferDeliveryMode(modeProbeText, 'work-review'),
      confidence: 'inferred',
      reason: '参考资料文件名或背景说明指向工作汇报/经营复盘/OKR总结',
    };
  }
  if (metaResearch && !metaManual && !metaSolution && !metaBp && !metaWorkReview && !metaTech) {
    return {
      playbookId: 'industry-research',
      deliveryMode: inferDeliveryMode(modeProbeText, 'industry-research'),
      confidence: 'inferred',
      reason: '参考资料文件名或背景说明指向行业研究/市场调研/竞品分析',
    };
  }
  if (metaKeynote && !metaManual && !metaSolution && !metaBp && !metaProduct) {
    return {
      playbookId: 'keynote-speech',
      deliveryMode: inferDeliveryMode(modeProbeText, 'keynote-speech'),
      confidence: 'inferred',
      reason: '参考资料文件名或背景说明指向主题演讲/大会 Keynote',
    };
  }
  if (metaProduct && !metaSolution && !metaManual) {
    return {
      playbookId: 'product-showcase',
      deliveryMode: inferDeliveryMode(modeProbeText, 'product-showcase'),
      confidence: 'inferred',
      reason: '参考资料文件名或背景说明指向产品介绍/特性发布',
    };
  }

  const mediaCount = (input.uploadedImagesCount ?? 0) + (input.uploadedVideosCount ?? 0);
  const fullSignalCorpus = `${briefMeta}\n${briefBodySample}`;
  const manualSignals = countRegexMatches(fullSignalCorpus, MANUAL_SIGNAL_RE);
  const bpSignals = countRegexMatches(fullSignalCorpus, BP_SIGNAL_RE);
  const techSignals = countRegexMatches(fullSignalCorpus, TECH_SIGNAL_RE);
  const workReviewSignals = countRegexMatches(fullSignalCorpus, WORK_REVIEW_SIGNAL_RE);
  const researchSignals = countRegexMatches(fullSignalCorpus, RESEARCH_SIGNAL_RE);
  const keynoteSignals = countRegexMatches(fullSignalCorpus, KEYNOTE_SIGNAL_RE);
  const productSignals = countRegexMatches(fullSignalCorpus, PRODUCT_SIGNAL_RE);

  if (!metaSolution && (manualSignals >= 4 || (manualSignals >= 2 && mediaCount >= 3))) {
    return {
      playbookId: 'user-manual',
      deliveryMode: inferDeliveryMode(modeProbeText, 'user-manual'),
      confidence: 'inferred',
      reason: '参考材料包含密集操作步骤/快捷键/排错特征及界面素材',
    };
  }
  if (!metaSolution && !metaManual && bpSignals >= 3) {
    return {
      playbookId: 'business-plan',
      deliveryMode: inferDeliveryMode(modeProbeText, 'business-plan'),
      confidence: 'inferred',
      reason: '参考材料聚焦市场测算（TAM/SAM）、商业模式、单位经济模型与融资规划',
    };
  }
  if (!metaSolution && !metaManual && !metaBp && techSignals >= 3) {
    return {
      playbookId: 'tech-review',
      deliveryMode: inferDeliveryMode(modeProbeText, 'tech-review'),
      confidence: 'inferred',
      reason: '参考材料聚焦系统约束、压测指标、方案 Trade-off 或故障根因分析',
    };
  }
  if (!metaSolution && !metaManual && !metaBp && workReviewSignals >= 3) {
    return {
      playbookId: 'work-review',
      deliveryMode: inferDeliveryMode(modeProbeText, 'work-review'),
      confidence: 'inferred',
      reason: '参考材料聚焦目标达成率、OKR/KPI 归因与下阶段计划',
    };
  }
  if (!metaSolution && !metaManual && !metaBp && researchSignals >= 3) {
    return {
      playbookId: 'industry-research',
      deliveryMode: inferDeliveryMode(modeProbeText, 'industry-research'),
      confidence: 'inferred',
      reason: '参考材料聚焦市场份额、样本调研、产业链结构与行业趋势',
    };
  }
  if (!metaSolution && !metaManual && !metaBp && keynoteSignals >= 3) {
    return {
      playbookId: 'keynote-speech',
      deliveryMode: inferDeliveryMode(modeProbeText, 'keynote-speech'),
      confidence: 'inferred',
      reason: '参考材料聚焦主题演讲故事线、核心金句与听众共鸣',
    };
  }
  if (!metaSolution && (productSignals >= 4 || (productSignals >= 2 && mediaCount >= 2))) {
    return {
      playbookId: 'product-showcase',
      deliveryMode: inferDeliveryMode(modeProbeText, 'product-showcase'),
      confidence: 'inferred',
      reason: '参考材料聚焦产品核心亮点、版本特性与实机画面展示',
    };
  }

  // 4. Safe default fallback
  return {
    playbookId: DEFAULT_PLAYBOOK_ID,
    deliveryMode: inferDeliveryMode(modeProbeText, DEFAULT_PLAYBOOK_ID, input.existingDeliveryMode),
    confidence: 'default',
    reason: '未命中特定体裁信号，默认采用商业与政企解决方案体裁',
  };
}
