import { createHash } from 'crypto';
import { existsSync } from 'fs';
import * as path from 'path';
import { isMainThread, Worker } from 'worker_threads';
import { uiLocale, type UiLocale } from './i18n';
import { indexPassages, topPassagesScored, type Passage } from './recall';
import type {
  DeckClaim,
  DeckClaimCategory,
  DeckClaimSurface,
  DeckFactCheckItem,
  DeckFactCheckReport,
  DeckFactCheckSummary,
  FactCheckConflictDetail,
  FactCheckEvidence,
  FactCheckRedlineDetail,
  FactCheckStatus,
  QuantityDimension,
  RawDocumentInput,
  WikiConflictItem,
  WikiDetail,
  WikiPageSlug,
} from './types';
import { isWikiPagePlaceholder } from './wiki-locale';
import {
  computeTopicRelevance,
  detectLineLocator,
  extractChartDataPoints,
  extractFactEntriesFromMarkdown,
  extractHeaderUnitHint,
  extractLocatorAndSource,
  extractQuantities,
  extractScriptSegments,
  extractSlidePlainText,
  extractTopicTerms,
  formatNormalizedQuantity,
  isMarkdownTableSeparator,
  parseNormalizedQuantity,
  quantitiesCompatible,
  quantitiesEqual,
  splitMarkdownTableRow,
  type DeckLike,
  type NormalizedQuantity,
  type StudioProjectLike,
  type WikiFactEntry,
} from './wiki-fact-ledger';

// ── Public Types (re-exported from ./types) ───────────────────────────────────

export type {
  DeckClaim,
  DeckClaimCategory,
  DeckClaimSurface,
  DeckFactCheckItem,
  DeckFactCheckReport,
  DeckFactCheckSummary,
  FactCheckConflictDetail,
  FactCheckEvidence,
  FactCheckRedlineDetail,
  FactCheckStatus,
  RawDocumentInput,
};

export interface FactCheckLlmRefinement {
  claimId: string;
  status: FactCheckStatus;
  reason: string;
  expectedValue?: string;
  redlineClause?: string;
  confidence?: number;
}

export type DeckFactLlmVerifier = (input: {
  wiki: Pick<WikiDetail, 'id' | 'name'>;
  stanceMarkdown: string;
  items: DeckFactCheckItem[];
}) => Promise<FactCheckLlmRefinement[]>;

export type ExtractDeckClaimsInput =
  | { kind: 'studio'; project: StudioProjectLike }
  | { kind: 'deck'; deck: DeckLike }
  | StudioProjectLike
  | DeckLike;

export interface RunDeckFactCheckInput {
  claims?: DeckClaim[];
  studioProject?: StudioProjectLike;
  deck?: DeckLike;
  wiki: WikiDetail;
  rawDocuments?: RawDocumentInput[];
  llmVerifier?: DeckFactLlmVerifier;
  minContextScore?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type FactCheckSyncInput = Omit<RunDeckFactCheckInput, 'llmVerifier' | 'signal' | 'timeoutMs'>;

// ── Locale Helper ─────────────────────────────────────────────────────────────

function msg(zh: string, en: string, locale: UiLocale = uiLocale()): string {
  return locale === 'en' ? en : zh;
}

// ── Claim Extraction ──────────────────────────────────────────────────────────

const NOISE_LINE_RE =
  /^(?:©|copyright|\(c\)|版权所有|all rights reserved|confidential|内部资料|机密|page\s*\d+|slide\s*\d+|p\d{1,3}(?:\s*[/／]\s*\d{1,3})?|\d{1,3}\s*[/／]\s*\d{1,3}|第\s*\d+\s*页|0?\d{1,2}[.)）、]?|step\s*\d+|phase\s*\d+|part\s*\d+|chapter\s*\d+|目录|议程|contents|agenda|thank\s*you|thanks|q\s*&\s*a|谢谢观看|敬请指正)$/i;

const CSS_RESIDUE_RE =
  /^(?:[\w-]+\s*:\s*[^;]+;?\s*)+$|^(?:#[0-9a-f]{3,8}|rgba?\([^)]+\)|\d+(?:\.\d+)?(?:px|rem|em|vh|vw|pt))$/i;

const COMMITMENT_PATTERNS: ReadonlyArray<RegExp> = [
  /私有化|本地部署|纯内网|物理隔离|不出院|不出内网|不上传公有云|公有云|云端存储|云端推理|SaaS/i,
  /等保三级|三级等保|等保二级|二级等保|ISO\s*27001|SOC\s*2|HIPAA|GDPR|信创|国产化|脱敏审计/i,
  /认证|资质|NMPA|FDA|密评|国密|专利|软著|注册证|Class\s*(?:I{1,3}|[123])\b/i,
  /免费定制|免费赠送|免费|不收费|零费用|折扣|优惠|口头承诺|源码交付|买断|开源/i,
  /零改造|无侵入|免改造|交付周期|上线周期|快速上线|按期上线|承诺|保证|包过|终身维护/i,
  /\bSLA\b|可用性|7\s*[×xX*]\s*24|24\s*小时响应|on-?premise|air-?gapped|zero[- ]downtime|open[- ]?source|public\s+cloud|free\s+custom/i,
];

const BENCHMARK_PATTERNS: ReadonlyArray<RegExp> = [
  /行业领先|行业第一|业内唯一|唯一实现|优于|超越|对比竞品|相比传统|相较传统|对比传统|高于行业|低于行业|缩短|降低|提升|节省|提效/i,
  /\b(?:vs\.?|versus|outperforms?|benchmark|industry[- ]leading|#1|faster than|lower than)\b/i,
];

function isNoiseLine(line: string): boolean {
  const s = line.trim();
  if (!s || s.length < 2) return true;
  if (NOISE_LINE_RE.test(s)) return true;
  if (CSS_RESIDUE_RE.test(s)) return true;
  if (/^(?:©|copyright)\s*\d{4}/i.test(s)) return true;
  return false;
}

function isPureValueCallout(line: string): boolean {
  const s = line.trim();
  if (!s || s.length > 22) return false;
  const qtys = extractQuantities(s);
  if (qtys.length !== 1) return false;
  const remainder = (s.slice(0, qtys[0].startIndex) + s.slice(qtys[0].endIndex))
    .replace(/[<>≤≥=≈~～+\-—–约左右以内以上以下不低于不超过至少最多\s()（）]/g, '')
    .trim();
  return remainder.length <= 2;
}

function isShortCaptionLine(line: string): boolean {
  const s = line.trim();
  if (!s || s.length < 2 || s.length > 28) return false;
  if (isNoiseLine(s)) return false;
  if (/[。！？；!?;]/.test(s)) return false;
  if (extractQuantities(s).length > 0) return false;
  return true;
}

/**
 * Stitch KPI cards from HTML where label and metric number appear in sibling DOM nodes
 * (e.g. "<div>专病质控准确率</div><div>96.4%</div>" or value-first "<div>96.4%</div><div>专病质控准确率</div>").
 */
function stitchHtmlKpiLines(rawPlainText: string): string[] {
  const rawLines = rawPlainText
    .split(/\n+/)
    .map((l) => l.replace(/\t+/g, ' ').replace(/\s{2,}/g, ' ').trim())
    .filter((l) => l && !isNoiseLine(l));

  const stitched: string[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const curr = rawLines[i];
    const next = i + 1 < rawLines.length ? rawLines[i + 1] : '';

    if (isShortCaptionLine(curr) && next && isPureValueCallout(next)) {
      stitched.push(`${curr}：${next}`);
      i += 2;
      continue;
    }
    if (isPureValueCallout(curr) && next && isShortCaptionLine(next)) {
      stitched.push(`${next}：${curr}`);
      i += 2;
      continue;
    }
    stitched.push(curr);
    i += 1;
  }
  return stitched;
}

function splitCandidateClauses(text: string): string[] {
  const cleaned = text
    .replace(/\*\*/g, '')
    .replace(/\s*\/\s*/g, '，')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!cleaned) return [];

  const out: string[] = [];
  for (const line of cleaned.split(/\n+/)) {
    const t = line.trim();
    if (!t || isNoiseLine(t)) continue;
    // Split on Chinese sentence punctuation or English ". " (never splitting decimal numbers like 96.4% or v2.0)
    const pieces = t
      .split(/(?<=[。！？；!?])|(?<!\d)\.(?:\s+)(?=[A-Z\p{Script=Han}])/u)
      .map((p) => p.replace(/^[-*•\d.)）、]+\s*/, '').trim())
      .filter((p) => p && !isNoiseLine(p));
    out.push(...pieces);
  }
  return out;
}

function makeClaimId(slideIndex: number, surface: DeckClaimSurface, text: string, metricValue?: string): string {
  const norm = `${slideIndex}::${surface}::${metricValue ?? ''}::${text.toLowerCase().replace(/\s+/g, '')}`;
  return `clm-${createHash('sha1').update(norm).digest('hex').slice(0, 12)}`;
}

function extractClaimKeywords(text: string, slideTitle: string): string[] {
  const fromText = extractTopicTerms(text);
  const fromTitle = extractTopicTerms(slideTitle);
  const merged = new Set<string>([...fromText, ...fromTitle.slice(0, 6)]);
  return [...merged].slice(0, 16);
}

function classifyClause(text: string): {
  category: DeckClaimCategory;
  quantity?: NormalizedQuantity;
  metricValue?: string;
} | null {
  const qtys = extractQuantities(text);
  const hasCommitment = COMMITMENT_PATTERNS.some((re) => re.test(text));
  const hasBenchmark = BENCHMARK_PATTERNS.some((re) => re.test(text));

  if (qtys.length > 0) {
    // Pick the most informative quantity (prefer non-bare with explicit unit)
    const primary = qtys.find((q) => q.dimension !== 'bare') ?? qtys[0];
    // Skip bare numbers with zero domain context (e.g., lone numbers without words)
    if (primary.dimension === 'bare' && extractTopicTerms(text).length === 0) {
      return null;
    }
    const category: DeckClaimCategory = hasBenchmark ? 'benchmark' : 'metric';
    return {
      category,
      quantity: primary,
      metricValue: formatNormalizedQuantity(primary),
    };
  }

  if (hasCommitment) {
    return { category: 'commitment' };
  }

  if (hasBenchmark && text.length >= 8) {
    return { category: 'benchmark' };
  }

  return null;
}

function normalizeClaimDedupeKey(slideIndex: number, surface: DeckClaimSurface, text: string, metricValue?: string): string {
  const stripped = text
    .toLowerCase()
    .replace(/[\s,，;；。.!！?？:：()（）【】[\]「」'"]+/g, '');
  return `${slideIndex}|${surface}|${metricValue ?? ''}|${stripped}`;
}

function isStudioInput(input: ExtractDeckClaimsInput): input is { kind: 'studio'; project: StudioProjectLike } | StudioProjectLike {
  if ('kind' in input) return input.kind === 'studio';
  return 'title' in input && !('name' in input);
}

export function extractDeckClaims(input: ExtractDeckClaimsInput): DeckClaim[] {
  const claims: DeckClaim[] = [];
  const seenKeys = new Set<string>();

  const pushClaim = (
    slideIndex: number,
    slideId: string | undefined,
    slideTitle: string,
    surface: DeckClaimSurface,
    rawClause: string,
    override?: {
      category?: DeckClaimCategory;
      quantity?: NormalizedQuantity;
      metricValue?: string;
      declaredSource?: string;
    },
  ) => {
    const citeMeta = extractLocatorAndSource(rawClause);
    const cleaned = citeMeta.cleanedText.trim();
    if (!cleaned || isNoiseLine(cleaned)) return;

    const declaredSource = override?.declaredSource || citeMeta.sourceName;
    const classified = override?.category
      ? {
          category: override.category,
          quantity: override.quantity,
          metricValue: override.metricValue,
        }
      : classifyClause(cleaned);
    if (!classified) return;

    // If a single clause contains multiple distinct checkable claims separated by non-numeric commas
    // (e.g., "专病质控准确率 96.4%，单院交付周期 4 周" or "支持私有化部署，并免费定制接口"), split so each is verified independently!
    if (!override?.category) {
      const subParts = cleaned.split(/(?<!\d),(?!\d)|，/).map((p) => p.trim()).filter(Boolean);
      if (subParts.length >= 2) {
        const subCheckable = subParts.filter((p) => {
          const c = classifyClause(p);
          return c !== null && (c.quantity !== undefined || c.category === 'commitment');
        });
        if (subCheckable.length >= 2) {
          for (const sub of subCheckable) {
            pushClaim(slideIndex, slideId, slideTitle, surface, sub, {
              ...(declaredSource ? { declaredSource } : {}),
            });
          }
          return;
        }
      }
    }

    const dedupeKey = normalizeClaimDedupeKey(slideIndex, surface, cleaned, classified.metricValue);
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);

    const conciseText = cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
    claims.push({
      id: makeClaimId(slideIndex, surface, conciseText, classified.metricValue),
      slideIndex,
      ...(slideId ? { slideId } : {}),
      slideTitle,
      surface,
      category: classified.category,
      text: conciseText,
      ...(classified.metricValue ? { metricValue: classified.metricValue } : {}),
      ...(classified.quantity ? { quantity: classified.quantity } : {}),
      keywords: extractClaimKeywords(conciseText, slideTitle),
      ...(declaredSource ? { declaredSource } : {}),
    });
  };

  if (isStudioInput(input)) {
    const project = 'kind' in input ? input.project : input;
    const outlineById = new Map((project.outline?.slides ?? []).map((s) => [s.id, s]));

    project.slides.forEach((slide, idx) => {
      const slideIndex = idx + 1;
      const slideTitle = slide.title?.trim() || `P${slideIndex}`;
      const outlineSlide = outlineById.get(slide.id);

      // 1. Slide surface: title, conclusion, HTML plain text (with KPI card stitching)
      for (const clause of splitCandidateClauses(slide.title || '')) {
        pushClaim(slideIndex, slide.id, slideTitle, 'slide', clause);
      }
      for (const clause of splitCandidateClauses(slide.conclusion || '')) {
        pushClaim(slideIndex, slide.id, slideTitle, 'slide', clause);
      }
      const rawHtml = slide.sectionHtml || slide.html || '';
      const plainHtml = extractSlidePlainText(rawHtml);
      if (plainHtml) {
        const kpiStitched = stitchHtmlKpiLines(plainHtml);
        for (const line of kpiStitched) {
          for (const clause of splitCandidateClauses(line)) {
            pushClaim(slideIndex, slide.id, slideTitle, 'slide', clause);
          }
        }
      } else if (outlineSlide?.pointsMarkdown) {
        for (const clause of splitCandidateClauses(outlineSlide.pointsMarkdown)) {
          pushClaim(slideIndex, slide.id, slideTitle, 'slide', clause);
        }
      }

      // 2. Chart surface: studio-charts Dataset datapoints + SplitSpec insight headline
      const chartSpec = slide.composition?.spec ?? slide.chartSpec;
      if (chartSpec) {
        const chartPoints = extractChartDataPoints(chartSpec);
        for (const pt of chartPoints) {
          pushClaim(slideIndex, slide.id, slideTitle, 'chart', pt.text, {
            category: 'chart_datapoint',
            quantity: pt.quantity,
            metricValue: formatNormalizedQuantity(pt.quantity),
            declaredSource: pt.declaredSource,
          });
        }
        if (chartSpec.layout === 'split-4-8' && chartSpec.blocks?.[0]?.headline) {
          const datasetSource = chartSpec.datasets?.[0]?.source?.name;
          for (const clause of splitCandidateClauses(chartSpec.blocks[0].headline)) {
            pushClaim(slideIndex, slide.id, slideTitle, 'chart', clause, {
              ...(datasetSource ? { declaredSource: datasetSource } : {}),
            });
          }
        }
      }

      // 3. Script surface: SlideCards (guidance + verbatim) or flexible card/script
      const scriptSegments = extractScriptSegments(slide.cards, {
        script: slide.script,
        card: slide.card,
        speakerIntent: outlineSlide?.speakerIntent,
      });
      for (const seg of scriptSegments) {
        for (const clause of splitCandidateClauses(seg)) {
          pushClaim(slideIndex, slide.id, slideTitle, 'script', clause);
        }
      }
    });
  } else {
    const deck = 'kind' in input ? input.deck : input;
    deck.slides.forEach((slide, idx) => {
      const slideIndex = slide.index || idx + 1;
      const slideTitle = slide.title?.trim() || `P${slideIndex}`;

      // 1. Slide surface: title, text, notes
      for (const clause of splitCandidateClauses(slide.title || '')) {
        pushClaim(slideIndex, slide.id, slideTitle, 'slide', clause);
      }
      for (const clause of splitCandidateClauses(slide.text || '')) {
        pushClaim(slideIndex, slide.id, slideTitle, 'slide', clause);
      }
      for (const clause of splitCandidateClauses(slide.notes || '')) {
        pushClaim(slideIndex, slide.id, slideTitle, 'slide', clause);
      }

      // 2. Script surface: SlideCards + trim.brief + flexible card/script
      const scriptSegments = extractScriptSegments(slide.cards, {
        script: slide.script,
        card: slide.card,
        trimBrief: slide.trim?.brief,
      });
      for (const seg of scriptSegments) {
        for (const clause of splitCandidateClauses(seg)) {
          pushClaim(slideIndex, slide.id, slideTitle, 'script', clause);
        }
      }
    });
  }

  return claims;
}

// ── Redline Rule Parser & Evaluator (`stance-and-redlines`) ───────────────────

interface RedlineNumericBound {
  forbidDirection: 'lt' | 'gt';
  threshold: NormalizedQuantity;
  topicContext: string;
}

interface ParsedProhibitedPhrase {
  phrase: string;
  lower: string;
  terms: string[];
}

interface ParsedRedlineRule {
  clause: string;
  sourceName?: string;
  locator?: string;
  prohibitedPhrases: ParsedProhibitedPhrase[];
  numericBounds: RedlineNumericBound[];
  forbidsPublicCloud: boolean;
  fullContext: string;
}

const REDLINE_TRIGGER_RE =
  /(?:绝不|严禁|禁止|不得|不可|不能|不承诺|不支持|不提供|不允许|不接受|不开源|不上传|不出院|不出内网|底线|红线|never|must\s+not|do\s+not|prohibited|forbidden|cannot\s+promise|no\s+free)/i;

const CLAIM_NEGATION_RE =
  /(?:绝不|严禁|禁止|不得|不可|不能|暂不|不提供|不支持|不承诺|不含|不包含|不上传|不出院|不出内网|不采用|不接受|不允许|不涉及|无需|未提供|并非)|\b(?:never|not|no|without|don'?t|doesn'?t|cannot|won'?t)\b/i;

const LOCAL_NEGATION_BEFORE_TERM_RE =
  /(?:(?:绝不|严禁|禁止|不得|不可|不能|暂不|不提供|不支持|不承诺|不含|不包含|不上传|不出院|不出内网|不采用|不接受|不允许|不涉及|无需|未提供|并非|非|无|免|不)[\u4e00-\u9fff]{0,4}|\b(?:never|not|no|without|don'?t|doesn'?t|cannot|won'?t|non-)\b[a-z\s]{0,12})$/i;

function isClaimNegatingTerm(claimText: string, term: string): boolean {
  const lowerClaim = claimText.toLowerCase();
  const lowerTerm = term.toLowerCase();
  const idx = lowerClaim.indexOf(lowerTerm);
  if (idx === -1) return CLAIM_NEGATION_RE.test(lowerClaim);
  const rawBefore = lowerClaim.slice(Math.max(0, idx - 16), idx);
  // Respect clause boundaries so negation in an unrelated earlier clause doesn't mask a violation after a comma
  const clauseBoundary = Math.max(
    rawBefore.lastIndexOf('，'),
    rawBefore.lastIndexOf(','),
    rawBefore.lastIndexOf('；'),
    rawBefore.lastIndexOf(';'),
    rawBefore.lastIndexOf('。'),
  );
  const windowBefore = clauseBoundary >= 0 ? rawBefore.slice(clauseBoundary + 1) : rawBefore;
  return LOCAL_NEGATION_BEFORE_TERM_RE.test(windowBefore.trim());
}

const PROHIBITION_SPAN_RE =
  /(?:绝不承诺|现场不承诺|不承诺|绝不支持|不支持|严禁|禁止|不得|不可|不能|不提供|不允许|不接受|不开源|不上传|cannot\s+promise|must\s+not|do\s+not\s+(?:support|promise|offer|allow)|no\s+)(.+)/i;

// Neutral domain nouns that should NEVER become standalone prohibited phrases when stripped of their cloud/commercial modifier.
const NEUTRAL_OBJECT_NOUN_RE =
  /^(?:任何|所有|全部|相关)?(?:患者|病历|医疗|临床|医院|用户|客户|敏感|核心|隐私|业务|原始|个人|院内)?(?:病历|患者|医疗|临床|敏感|核心|隐私|个人)?(?:数据|信息|资料|记录|病历|系统|平台|接口|服务|方案|产品|模型)$/i;

const QUANT_FACET_NOUN_RE =
  /(?:周期|工期|时长|数量|家数|准确率|精度|召回率|耗时|延迟|时延|并发|吞吐|单价|报价|价格|费用|成本|比例|占比|可用性|sla|人数|样本量|cycle|duration|count|accuracy|latency|price|cost|sla)/i;

function parseRedlineRules(stanceMarkdown: string): ParsedRedlineRule[] {
  if (isWikiPagePlaceholder(stanceMarkdown)) return [];
  const rules: ParsedRedlineRule[] = [];

  for (const rawLine of stanceMarkdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || isMarkdownTableSeparator(trimmed)) continue;

    // Handle markdown table rows as well as bullets/sentences
    const lineBody = trimmed.includes('|')
      ? splitMarkdownTableRow(trimmed).join(' ')
      : trimmed.replace(/^[-*•\d.)）、]+\s*/, '');

    const { sourceName, locator, cleanedText } = extractLocatorAndSource(lineBody);
    const plain = cleanedText.replace(/\*\*/g, '').trim();
    if (!plain || !REDLINE_TRIGGER_RE.test(plain)) continue;

    const numericBounds: RedlineNumericBound[] = [];
    const prohibitedPhrases: ParsedProhibitedPhrase[] = [];

    // 1. Numeric boundary redlines (e.g. "绝不承诺低于4周交付", "不低于8折", "不超过200ms", "不承诺超过99.9%SLA")
    const headingPrefix = (plain.match(/^([^:：]{2,16})[:：]/)?.[1] ?? '').replace(/(?:红线|底线|原则|要求|规范)/g, '').trim();
    const qtys = extractQuantities(plain);
    for (const q of qtys) {
      const before = plain.slice(Math.max(0, q.startIndex - 16), q.startIndex);
      const after = plain.slice(q.endIndex, Math.min(plain.length, q.endIndex + 10));
      // Scope topicContext to the local sub-clause containing `q` so multi-item redline bullets don't dilute relevance
      const leftSep = Math.max(
        plain.lastIndexOf('、', q.startIndex),
        plain.lastIndexOf('，', q.startIndex),
        plain.lastIndexOf('；', q.startIndex),
        plain.lastIndexOf('。', q.startIndex),
        plain.lastIndexOf('或', q.startIndex),
      );
      const rightMatch = plain.slice(q.endIndex).search(/[、，；;。]|或/);
      const rightSep = rightMatch >= 0 ? q.endIndex + rightMatch : plain.length;
      const subClause = plain.slice(leftSep >= 0 ? leftSep + 1 : 0, rightSep).trim();
      const localClause = subClause.length >= 6 ? subClause : `${headingPrefix} ${subClause}`.trim();

      if (/(?:低于|不低于|少于|不少于|小于|至少|最低|at\s+least|below|less\s+than|under)\s*$/i.test(before) || /^以下/.test(after)) {
        // Redline prohibits going BELOW threshold (e.g. "不低于4周", "绝不承诺低于4周交付", "折扣不低于8折")
        numericBounds.push({ forbidDirection: 'lt', threshold: q, topicContext: localClause });
      } else if (/(?:高于|不高于|超过|不超过|大于|最多|至多|最高|above|more\s+than|over|exceed)\s*$/i.test(before) || /^以上/.test(after)) {
        // Redline prohibits going ABOVE threshold (e.g. "不承诺超过99.9%可用性", "响应时间不超过200ms")
        numericBounds.push({ forbidDirection: 'gt', threshold: q, topicContext: localClause });
      }
    }

    // 2. Extract explicitly prohibited actions/items after negation trigger (stop at commas so subsequent clauses don't bleed in)
    const spanMatch = plain.match(PROHIBITION_SPAN_RE);
    if (spanMatch?.[1]) {
      const tail = spanMatch[1].split(/[。；;！!，,]/)[0] ?? '';
      const tailIsCloudQualified = PUBLIC_CLOUD_AFFIRM_RE.test(tail);
      const segments = tail
        .split(/[、]|或|以及|及|\band\b|\bor\b/i)
        .map((s) => s.replace(/^(?:现场|任何|对外|口头|承诺|提供|支持|使用|存储|处理|进行)+/, '').trim())
        .filter((s) => s.length >= 2 && s.length <= 28);
      for (const seg of segments) {
        // Skip pure numeric clauses handled by numericBounds
        if (extractQuantities(seg).length > 0 && /^(?:低于|高于|超过|少于|不低于|不超过)/.test(seg)) {
          continue;
        }
        // Never turn bare neutral data/entity nouns (e.g. "患者病历数据") stripped of a cloud/prohibitive modifier into standalone forbidden phrases
        if (NEUTRAL_OBJECT_NOUN_RE.test(seg)) {
          continue;
        }
        if (tailIsCloudQualified && !PUBLIC_CLOUD_AFFIRM_RE.test(seg) && !SPECIFIC_PROHIBITION_TOKENS.some((t) => seg.toLowerCase().includes(t))) {
          continue;
        }
        prohibitedPhrases.push({
          phrase: seg,
          lower: seg.toLowerCase(),
          terms: extractTopicTerms(seg),
        });
      }
    }

    const forbidsPublicCloud =
      /(?:不出院|不出内网|不上传公有云|不支持公有云|禁止公有云|严禁.*公有云|纯内网|物理隔离|no\s+public\s+cloud|air-?gapped)/i.test(plain);

    if (numericBounds.length > 0 || prohibitedPhrases.length > 0 || forbidsPublicCloud) {
      rules.push({
        clause: plain,
        ...(sourceName ? { sourceName } : {}),
        ...(locator ? { locator } : {}),
        prohibitedPhrases,
        numericBounds,
        forbidsPublicCloud,
        fullContext: plain,
      });
    }
  }

  return rules;
}

const PUBLIC_CLOUD_AFFIRM_RE = /(?:公有云|云端存储|云端推理|上传云端|上传至云|云端处理|公网SaaS|public\s+cloud)/i;
const SPECIFIC_PROHIBITION_TOKENS = [
  '免费定制',
  '免费开发',
  '免费接口',
  '免费赠送',
  '免费',
  '源码交付',
  '完全开源',
  '开源',
  '口头折扣',
  '具体折扣',
  '折扣',
  '包过',
  '终身免费',
  '无限期免费',
  '公有云',
  'free custom',
  'open source',
  'source code',
];

function evaluateRedlines(claim: DeckClaim, rules: ParsedRedlineRule[]): FactCheckRedlineDetail | null {
  if (rules.length === 0) return null;
  const claimContext = `${claim.slideTitle} ${claim.text}`;

  for (const rule of rules) {
    // 1. Numeric boundary check
    if (claim.quantity && rule.numericBounds.length > 0) {
      for (const bound of rule.numericBounds) {
        if (!quantitiesCompatible(claim.quantity, bound.threshold)) continue;
        // Require topic relevance so e.g. "2 天培训" doesn't collide with "4 周交付" (self-describing units like "折" match directly)
        const rel = Math.max(
          computeTopicRelevance(bound.topicContext, claimContext),
          computeTopicRelevance(claim.text, bound.topicContext),
        );
        if (bound.threshold.unit !== '折' && rel < 0.18) continue;
        // Ignore if the claim itself is negating the forbidden promise (e.g. "不承诺 2 周上线")
        if (CLAIM_NEGATION_RE.test(claim.text)) continue;

        const claimVal = claim.quantity.canonicalValue;
        const limitVal = bound.threshold.canonicalValue;
        const eps = Math.max(Math.abs(limitVal), 1e-9) * 1e-6;

        if (bound.forbidDirection === 'lt' && claimVal < limitVal - eps) {
          return {
            clause: rule.clause,
            reason: msg(
              `宣称「${claim.metricValue ?? claim.quantity.raw}」低于红线底线「${formatNormalizedQuantity(bound.threshold)}」`,
              `Claim "${claim.metricValue ?? claim.quantity.raw}" is below redline floor "${formatNormalizedQuantity(bound.threshold)}"`,
            ),
            pageSlug: 'stance-and-redlines',
            ...(rule.sourceName ? { sourceName: rule.sourceName } : {}),
            ...(rule.locator ? { locator: rule.locator } : {}),
          };
        }
        if (bound.forbidDirection === 'gt' && claimVal > limitVal + eps) {
          return {
            clause: rule.clause,
            reason: msg(
              `宣称「${claim.metricValue ?? claim.quantity.raw}」超出红线上限「${formatNormalizedQuantity(bound.threshold)}」`,
              `Claim "${claim.metricValue ?? claim.quantity.raw}" exceeds redline ceiling "${formatNormalizedQuantity(bound.threshold)}"`,
            ),
            pageSlug: 'stance-and-redlines',
            ...(rule.sourceName ? { sourceName: rule.sourceName } : {}),
            ...(rule.locator ? { locator: rule.locator } : {}),
          };
        }
      }
    }

    // 2. Public-cloud / data-residency redline check
    if (rule.forbidsPublicCloud) {
      const pubMatch = claim.text.match(PUBLIC_CLOUD_AFFIRM_RE);
      if (pubMatch && !isClaimNegatingTerm(claim.text, pubMatch[0])) {
        return {
          clause: rule.clause,
          reason: msg(
            `内容提及「${pubMatch[0]}」，与数据不出院/私有化红线存在冲突风险`,
            `Claim references "${pubMatch[0]}", conflicting with on-premise / data-residency redline`,
          ),
          pageSlug: 'stance-and-redlines',
          ...(rule.sourceName ? { sourceName: rule.sourceName } : {}),
          ...(rule.locator ? { locator: rule.locator } : {}),
        };
      }
    }

    // 3. Explicit prohibited phrase / commercial commitment check
    const lowerClaim = claim.text.toLowerCase();
    for (const entry of rule.prohibitedPhrases) {
      const { phrase, lower: lowerPhrase, terms: phraseTerms } = entry;

      // Check direct substring match OR specific high-signal commercial/compliance tokens present in both phrase and claim
      let matchedToken: string | null = null;
      if (lowerPhrase.length >= 2 && lowerClaim.includes(lowerPhrase)) {
        matchedToken = phrase;
      } else {
        for (const tok of SPECIFIC_PROHIBITION_TOKENS) {
          if (lowerPhrase.includes(tok) && lowerClaim.includes(tok)) {
            matchedToken = tok;
            break;
          }
        }
      }

      if (!matchedToken && phraseTerms.length >= 2) {
        // Fallback: strong term overlap with the prohibited phrase (e.g. "免费定制接口" vs "免费定制医院HIS接口")
        const hits = phraseTerms.filter((t) => lowerClaim.includes(t));
        if (hits.length >= 2 && hits.length / phraseTerms.length >= 0.6) {
          matchedToken = hits[0];
        }
      }

      if (matchedToken && !isClaimNegatingTerm(claim.text, matchedToken)) {
        return {
          clause: rule.clause,
          reason: msg(
            `可能触及红线约束（涉及「${matchedToken}」）`,
            `Potential redline violation involving "${matchedToken}"`,
          ),
          pageSlug: 'stance-and-redlines',
          ...(rule.sourceName ? { sourceName: rule.sourceName } : {}),
          ...(rule.locator ? { locator: rule.locator } : {}),
        };
      }
    }
  }

  return null;
}

// ── Unresolved Conflict Matcher ───────────────────────────────────────────────

interface PreparedConflict {
  conflict: WikiConflictItem;
  allQtys: NormalizedQuantity[];
  fullText: string;
  topicFacet?: string;
}

function prepareConflicts(conflicts: WikiConflictItem[]): PreparedConflict[] {
  return conflicts.map((c) => ({
    conflict: c,
    allQtys: [...extractQuantities(c.existingClaim), ...extractQuantities(c.incomingClaim)],
    fullText: `${c.topic} ${c.existingClaim} ${c.incomingClaim}`,
    topicFacet: c.topic.match(QUANT_FACET_NOUN_RE)?.[0]?.toLowerCase(),
  }));
}

function matchUnresolvedConflict(claim: DeckClaim, conflicts: PreparedConflict[]): FactCheckConflictDetail | null {
  if (!conflicts.length) return null;
  const claimContext = `${claim.slideTitle} ${claim.text}`;
  const claimLower = claim.text.toLowerCase();

  let best: { detail: FactCheckConflictDetail; score: number } | null = null;

  for (const prep of conflicts) {
    const { conflict: c, allQtys: allConflictQtys, fullText: fullConflictText, topicFacet } = prep;

    // Cheap quantitative pre-check before computing topic relevance
    let hasExactQtyHit = false;
    if (allConflictQtys.length > 0) {
      if (claim.quantity) {
        let compatible = false;
        for (let k = 0; k < allConflictQtys.length; k++) {
          const q = allConflictQtys[k];
          if (quantitiesCompatible(claim.quantity, q)) {
            compatible = true;
            if (quantitiesEqual(claim.quantity, q)) {
              hasExactQtyHit = true;
            }
          }
        }
        if (!compatible) {
          // Completely different physical/semantic dimension (e.g. weeks vs hospital counts) -> not this conflict
          continue;
        }
      } else {
        // Non-quantitative claim (e.g. "全院内私有化部署") must NOT falsely match a numeric conflict (e.g. "单院私有化交付周期: 6周 vs 4周")
        if (!topicFacet || !claimLower.includes(topicFacet)) {
          continue;
        }
      }
    }

    const topicRel = computeTopicRelevance(c.topic, claimContext);
    const fullRel = computeTopicRelevance(fullConflictText, claimContext);
    const maxRel = Math.max(topicRel, fullRel);

    if (maxRel < 0.24) continue;

    let score = maxRel;
    if (allConflictQtys.length > 0) {
      if (claim.quantity) {
        if (hasExactQtyHit && maxRel >= 0.24) {
          score += 0.5;
        } else if (topicRel >= 0.32) {
          score += 0.3;
        } else {
          continue;
        }
      } else if (topicRel < 0.65) {
        continue;
      }
    } else if (topicRel < 0.45) {
      continue;
    }

    if (!best || score > best.score) {
      best = {
        score,
        detail: {
          conflictId: c.id,
          conflictTopic: c.topic,
          pageSlug: c.pageSlug,
          existingClaim: c.existingClaim,
          existingSource: c.existingSource,
          incomingClaim: c.incomingClaim,
          incomingSource: c.incomingSource,
        },
      };
    }
  }

  return best && best.score >= 0.42 ? best.detail : null;
}

// ── Evidence Corpus Builder (Wiki Pages + QA Bank + Raw Documents) ────────────

interface EvidenceChunk {
  id: string;
  kind: 'page' | 'raw' | 'qa';
  refId: string;
  label: string;
  locator?: string;
  sourceName?: string;
  text: string;
  excerpt: string;
  factEntry?: WikiFactEntry;
  /** Lazily populated caches to avoid re-running regexes when the same chunk matches multiple claims. */
  quantities?: NormalizedQuantity[];
  lowerText?: string;
  compactLowerText?: string;
  isNegative?: boolean;
}

const RAW_PROSE_CHUNK_MAX_CHARS = 420;
const BULLET_LINE_RE = /^(?:[-*•]|\d+[.)）、])\s+/;
const KV_LINE_RE = /^[^:：。！？!?;；]{1,28}[:：]\s*\S/;
const HAS_DIGIT_RE = /\d/;

function splitDocumentIntoEvidenceChunks(
  kind: 'page' | 'raw',
  refId: string,
  label: string,
  markdown: string,
): EvidenceChunk[] {
  const chunks: EvidenceChunk[] = [];
  const lines = markdown.split(/\r?\n/);
  let activeLocator: string | undefined;
  let activeSectionHeading: string | undefined;
  let seq = 0;

  // For raw documents, coalesce dense narrative prose lines into paragraph chunks while keeping
  // markdown table rows, bullet items, key-value lines, inline-cited lines, and locator boundaries atomic.
  let proseLines: string[] = [];
  let proseLen = 0;
  let proseHasDigit = false;
  let proseLocator: string | undefined;
  let proseHeading: string | undefined;

  const flushProse = () => {
    if (proseLines.length === 0) return;
    const body = proseLines.join('\n');
    chunks.push({
      id: `${kind}:${refId}:${seq++}`,
      kind,
      refId,
      label,
      ...(proseLocator ? { locator: proseLocator } : {}),
      text: `${proseHeading ? `${proseHeading} ` : ''}${body}`,
      excerpt: body.slice(0, 160),
    });
    proseLines = [];
    proseLen = 0;
    proseHasDigit = false;
    proseLocator = undefined;
    proseHeading = undefined;
  };

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || /^<!--[\s\S]*-->$/.test(trimmed)) {
      flushProse();
      i += 1;
      continue;
    }

    const loc = detectLineLocator(trimmed);
    if (loc) {
      flushProse();
      if (loc.kind === 'page' || loc.kind === 'sheet') {
        activeLocator = loc.locator;
        if (loc.strippedLine) {
          chunks.push({
            id: `${kind}:${refId}:${seq++}`,
            kind,
            refId,
            label,
            locator: activeLocator,
            text: loc.strippedLine,
            excerpt: loc.strippedLine.slice(0, 160),
          });
        }
      } else {
        activeSectionHeading = loc.locator;
      }
      i += 1;
      continue;
    }

    // Markdown table: keep header context attached to every data row (great for XLSX sheets & DOCX tables!)
    if (trimmed.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
      flushProse();
      const headers = splitMarkdownTableRow(trimmed).map((h) => h.replace(/\*\*|`/g, '').trim());
      const unitColIdx = headers.findIndex((h) => /^(?:单位|unit)$/i.test(h));
      i += 2;

      while (i < lines.length) {
        const rowRaw = lines[i].trim();
        if (!rowRaw || !rowRaw.includes('|') || rowRaw.startsWith('#')) break;
        const cells = splitMarkdownTableRow(rowRaw);
        const rowCite = extractLocatorAndSource(rowRaw);
        const unitSuffix = unitColIdx >= 0 ? (cells[unitColIdx] ?? '').trim() : '';

        const pairedParts: string[] = [];
        for (let c = 0; c < cells.length; c++) {
          if (c === unitColIdx) continue;
          const cellVal = cells[c]?.replace(/\*\*|`/g, '').trim();
          if (!cellVal || cellVal === '—' || cellVal === '-') continue;
          const hdr = headers[c] ?? '';
          const hdrUnit = extractHeaderUnitHint(hdr);
          const effectiveUnit = unitSuffix || hdrUnit || '';
          // Attach trailing unit column or parenthetical column-header unit (e.g. "单价（万元）") to bare numbers
          const valWithUnit =
            effectiveUnit && /^\d+(?:,\d{3})*(?:\.\d+)?$/.test(cellVal)
              ? `${cellVal} ${effectiveUnit}`
              : cellVal;
          pairedParts.push(hdr ? `${hdr}: ${valWithUnit}` : valWithUnit);
        }

        const combinedText = pairedParts.join(' | ');
        if (combinedText) {
          const locator = rowCite.locator || activeLocator || (kind === 'raw' ? activeSectionHeading : undefined);
          chunks.push({
            id: `${kind}:${refId}:${seq++}`,
            kind,
            refId,
            label,
            ...(locator ? { locator } : {}),
            ...(rowCite.sourceName ? { sourceName: rowCite.sourceName } : {}),
            text: `${activeSectionHeading ? `${activeSectionHeading} ` : ''}${combinedText}`,
            excerpt: combinedText.slice(0, 160),
          });
        }
        i += 1;
      }
      continue;
    }

    // Bullet or prose line
    const cite = extractLocatorAndSource(trimmed);
    const isBullet = BULLET_LINE_RE.test(cite.cleanedText);
    const cleaned = cite.cleanedText.replace(/^[-*•]\s*/, '').replace(/\*\*/g, '').trim();
    if (cleaned) {
      const locator = cite.locator || activeLocator || (kind === 'raw' ? activeSectionHeading : undefined);
      const isAtomicLine =
        kind === 'page' ||
        isBullet ||
        Boolean(cite.sourceName || cite.locator) ||
        KV_LINE_RE.test(cleaned);

      if (isAtomicLine) {
        flushProse();
        chunks.push({
          id: `${kind}:${refId}:${seq++}`,
          kind,
          refId,
          label,
          ...(locator ? { locator } : {}),
          ...(cite.sourceName ? { sourceName: cite.sourceName } : {}),
          text: `${activeSectionHeading ? `${activeSectionHeading} ` : ''}${cleaned}`,
          excerpt: cleaned.slice(0, 160),
        });
      } else {
        const lineHasDigit = HAS_DIGIT_RE.test(cleaned);
        if (
          proseLines.length > 0 &&
          (proseLocator !== locator ||
            proseHeading !== activeSectionHeading ||
            proseLen + cleaned.length + 1 > RAW_PROSE_CHUNK_MAX_CHARS ||
            (proseHasDigit && lineHasDigit))
        ) {
          flushProse();
        }
        if (proseLines.length === 0) {
          proseLocator = locator;
          proseHeading = activeSectionHeading;
        }
        proseLines.push(cleaned);
        proseLen += cleaned.length + 1;
        if (lineHasDigit) proseHasDigit = true;
      }
    }
    i += 1;
  }

  flushProse();
  return chunks;
}

interface PreparedFactEntry {
  entry: WikiFactEntry;
  pageLabel: string;
  text: string;
  topicText: string;
  excerpt: string;
  quantities: NormalizedQuantity[];
  dimensions: Set<QuantityDimension>;
  lowerText: string;
  compactLowerText: string;
  isNegative: boolean;
}

const FACT_COUNT_DIMENSIONS: ReadonlyArray<QuantityDimension> = [
  'bare',
  'count_org',
  'count_people',
  'count_generic',
];
const FACT_COUNT_DIMENSION_SET = new Set<QuantityDimension>(FACT_COUNT_DIMENSIONS);

interface IndexedEvidenceCorpus {
  chunksById: Map<string, EvidenceChunk>;
  passagesIndex: ReturnType<typeof indexPassages>;
  preparedFacts: PreparedFactEntry[];
  factsByDimension: Map<QuantityDimension, PreparedFactEntry[]>;
  pageTitleBySlug: Map<WikiPageSlug, string>;
}

function buildEvidenceCorpus(wiki: WikiDetail, rawDocuments: RawDocumentInput[] = []): IndexedEvidenceCorpus {
  const chunksById = new Map<string, EvidenceChunk>();
  const passages: Passage[] = [];
  const rawFactEntries: WikiFactEntry[] = [];
  const pageTitleBySlug = new Map<WikiPageSlug, string>();

  const registerChunk = (chunk: EvidenceChunk) => {
    chunksById.set(chunk.id, chunk);
    passages.push({ source: chunk.id, text: chunk.text });
  };

  // 1. Compiled Wiki Pages
  for (const page of wiki.pages) {
    pageTitleBySlug.set(page.slug, page.title);
    if (isWikiPagePlaceholder(page.markdown)) continue;

    const entries = extractFactEntriesFromMarkdown(page.markdown, page.slug, wiki.rawSources, {
      updatedAt: page.updatedAt || wiki.updatedAt,
    });
    rawFactEntries.push(...entries);

    for (const chunk of splitDocumentIntoEvidenceChunks('page', page.slug, page.title, page.markdown)) {
      registerChunk(chunk);
    }
  }

  // Precompute normalized quantities, text views, and dimension buckets once per fact entry.
  const preparedFacts: PreparedFactEntry[] = [];
  const factsByDimension = new Map<QuantityDimension, PreparedFactEntry[]>();
  for (const entry of rawFactEntries) {
    const pageLabel = pageTitleBySlug.get(entry.pageSlug) ?? entry.pageSlug;
    const text = `${entry.label}${entry.scope ? `（${entry.scope}）` : ''}：${entry.value}`;
    const topicText = `${entry.label} ${entry.scope ?? ''} ${entry.value}`;
    const excerpt = `${entry.label}：${entry.value}${entry.sourceName ? ` [来源: ${entry.sourceName}${entry.locator ? ` ${entry.locator}` : ''}]` : ''}`.slice(0, 160);
    const quantities = extractQuantities(text);
    const dimensions = new Set<QuantityDimension>();
    for (let k = 0; k < quantities.length; k++) {
      dimensions.add(quantities[k].dimension);
    }
    const lowerText = text.toLowerCase();
    const prepared: PreparedFactEntry = {
      entry,
      pageLabel,
      text,
      topicText,
      excerpt,
      quantities,
      dimensions,
      lowerText,
      compactLowerText: lowerText.replace(/\s+/g, ''),
      isNegative: CLAIM_NEGATION_RE.test(text),
    };
    preparedFacts.push(prepared);
    for (const dim of dimensions) {
      let bucket = factsByDimension.get(dim);
      if (!bucket) {
        bucket = [];
        factsByDimension.set(dim, bucket);
      }
      bucket.push(prepared);
    }
  }

  // 2. Q&A Bank
  for (const qa of wiki.qaItems) {
    const body = [qa.question, ...qa.variants, qa.lead, ...qa.items, qa.note ?? '']
      .map((s) => s.trim())
      .filter(Boolean)
      .join('；');
    if (!body) continue;
    registerChunk({
      id: `qa:${qa.id}`,
      kind: 'qa',
      refId: qa.id,
      label: qa.question,
      text: body,
      excerpt: (qa.lead || qa.items[0] || qa.question).slice(0, 160),
    });
  }

  // 3. Raw Documents
  for (const doc of rawDocuments) {
    if (!doc.text?.trim()) continue;
    for (const chunk of splitDocumentIntoEvidenceChunks('raw', doc.sourceId, doc.name, doc.text)) {
      registerChunk(chunk);
    }
  }

  return {
    chunksById,
    passagesIndex: indexPassages(passages),
    preparedFacts,
    factsByDimension,
    pageTitleBySlug,
  };
}

function getChunkQuantities(chunk: EvidenceChunk): NormalizedQuantity[] {
  if (!chunk.quantities) {
    chunk.quantities = extractQuantities(chunk.text);
  }
  return chunk.quantities;
}

function getChunkTextMeta(chunk: EvidenceChunk): { lowerText: string; compactLowerText: string; isNegative: boolean } {
  if (chunk.lowerText === undefined) {
    chunk.lowerText = chunk.text.toLowerCase();
    chunk.compactLowerText = chunk.lowerText.replace(/\s+/g, '');
    chunk.isNegative = CLAIM_NEGATION_RE.test(chunk.text);
  }
  return {
    lowerText: chunk.lowerText,
    compactLowerText: chunk.compactLowerText!,
    isNegative: chunk.isNegative!,
  };
}

function getCompatiblePreparedFacts(
  corpus: IndexedEvidenceCorpus,
  claimQty: NormalizedQuantity,
): PreparedFactEntry[] {
  const dim = claimQty.dimension;
  if (dim === 'bare') {
    const seen = new Set<PreparedFactEntry>();
    const out: PreparedFactEntry[] = [];
    for (const d of FACT_COUNT_DIMENSIONS) {
      const bucket = corpus.factsByDimension.get(d);
      if (!bucket) continue;
      for (const f of bucket) {
        if (!seen.has(f)) {
          seen.add(f);
          out.push(f);
        }
      }
    }
    return out;
  }
  if (FACT_COUNT_DIMENSION_SET.has(dim)) {
    const exact = corpus.factsByDimension.get(dim);
    const bare = corpus.factsByDimension.get('bare');
    if (!bare) return exact ?? [];
    if (!exact) return bare;
    const seen = new Set<PreparedFactEntry>(exact);
    const out = [...exact];
    for (const f of bare) {
      if (!seen.has(f)) {
        seen.add(f);
        out.push(f);
      }
    }
    return out;
  }
  return corpus.factsByDimension.get(dim) ?? [];
}

// ── Evidence Verification Against Wiki & Raw Corpus ───────────────────────────

interface CandidateMatch {
  evidence: FactCheckEvidence;
  score: number;
  expectedValue?: string;
}

function sourceMatchesDeclared(declaredSource: string | undefined, evidenceLabel: string, evidenceSourceName?: string): boolean {
  if (!declaredSource) return false;
  const d = declaredSource.toLowerCase().trim();
  const l = evidenceLabel.toLowerCase().trim();
  const s = (evidenceSourceName ?? '').toLowerCase().trim();
  return (d.length >= 2 && (l.includes(d) || d.includes(l) || (Boolean(s) && (s.includes(d) || d.includes(s)))));
}

function verifyAgainstCorpus(
  claim: DeckClaim,
  corpus: IndexedEvidenceCorpus,
  minContextScore: number,
): { status: 'verified' | 'mismatch' | 'unverified'; reason: string; expectedValue?: string; evidence?: FactCheckEvidence } {
  const claimContext = `${claim.slideTitle} ${claim.text}`;
  const claimQuery = `${claim.text} ${claim.keywords.join(' ')} ${claim.slideTitle}`.trim();
  const bm25Hits = topPassagesScored(corpus.passagesIndex, claimQuery, 14);
  const maxBm25 = bm25Hits[0]?.score || 1;

  // Merge BM25-recalled chunks with structured fact entries that match topic terms
  const candidates: Array<{
    kind: 'page' | 'raw' | 'qa';
    refId: string;
    label: string;
    locator?: string;
    sourceName?: string;
    text: string;
    excerpt: string;
    bm25Norm: number;
    factEntry?: WikiFactEntry;
    precomputedRel?: number;
    quantities?: NormalizedQuantity[];
    chunk?: EvidenceChunk;
    lowerText?: string;
    compactLowerText?: string;
    isNegative?: boolean;
  }> = [];

  const seenCandidateKeys = new Set<string>();

  // For quantitative claims, only scan dimension-compatible fact entries (mathematically identical,
  // since incompatible entries are unconditionally rejected during quantity matching below).
  const factPool = claim.quantity ? getCompatiblePreparedFacts(corpus, claim.quantity) : corpus.preparedFacts;

  // For non-quantitative claims, extract explicit standard/certification/acronym identifiers upfront
  // so generic "认证/安全" on another standard can never falsely verify a fabricated certification,
  // and so we can skip non-matching fact entries before running computeTopicRelevance.
  const requiredIdentifiers: Array<string[]> = [];
  if (!claim.quantity) {
    for (const acr of claim.text.match(/\b(?:FDA|NMPA|HIPAA|GDPR|SOC\s*2|ISO\s*\d{4,5}|CE|GMP|CMMI\s*\d?|PCI[- ]?DSS|Class\s*(?:I{1,3}|[123]))\b/gi) ?? []) {
      const norm = acr.toLowerCase().replace(/\s+/g, '');
      requiredIdentifiers.push([norm, acr.toLowerCase()]);
    }
    if (/等保三级|三级等保/.test(claim.text)) requiredIdentifiers.push(['等保三级', '三级等保']);
    if (/等保二级|二级等保/.test(claim.text)) requiredIdentifiers.push(['等保二级', '二级等保']);
    if (/密评/.test(claim.text)) requiredIdentifiers.push(['密评', '商用密码应用安全性评估']);
    if (/国密/.test(claim.text)) requiredIdentifiers.push(['国密', 'sm2', 'sm3', 'sm4']);
  }

  for (let fi = 0; fi < factPool.length; fi++) {
    const pf = factPool[fi];
    if (claim.quantity) {
      if (!pf.quantities.some((q) => quantitiesCompatible(claim.quantity!, q))) continue;
    } else if (
      requiredIdentifiers.length > 0 &&
      !requiredIdentifiers.every((aliases) =>
        aliases.some((a) => pf.lowerText.includes(a) || pf.compactLowerText.includes(a)),
      )
    ) {
      continue;
    }
    const { entry } = pf;
    const rel = computeTopicRelevance(entry.label, claimContext);
    const revRel = computeTopicRelevance(claim.text, pf.topicText);
    const bestRel = Math.max(rel, revRel);
    if (bestRel < 0.2) continue;
    const key = `fact:${entry.id}`;
    seenCandidateKeys.add(key);
    candidates.push({
      kind: 'page',
      refId: entry.pageSlug,
      label: pf.pageLabel,
      locator: entry.locator,
      sourceName: entry.sourceName || undefined,
      text: pf.text,
      excerpt: pf.excerpt,
      bm25Norm: bestRel,
      factEntry: entry,
      precomputedRel: rel,
      quantities: pf.quantities,
      lowerText: pf.lowerText,
      compactLowerText: pf.compactLowerText,
      isNegative: pf.isNegative,
    });
  }

  for (const hit of bm25Hits) {
    const chunk = corpus.chunksById.get(hit.passage.source);
    if (!chunk) continue;
    const key = `chunk:${chunk.id}`;
    if (seenCandidateKeys.has(key)) continue;
    seenCandidateKeys.add(key);
    candidates.push({
      kind: chunk.kind,
      refId: chunk.refId,
      label: chunk.label,
      locator: chunk.locator,
      sourceName: chunk.sourceName,
      text: chunk.text,
      excerpt: chunk.excerpt,
      bm25Norm: Math.min(1, hit.score / Math.max(maxBm25, 2)),
      chunk,
    });
  }

  // Case A: Quantitative claim
  if (claim.quantity) {
    let bestVerified: CandidateMatch | null = null;
    let bestMismatch: CandidateMatch | null = null;

    for (const cand of candidates) {
      const candQtys = cand.quantities ?? (cand.chunk ? getChunkQuantities(cand.chunk) : extractQuantities(cand.text));
      if (candQtys.length === 0) continue;

      const compatibleQtys = candQtys.filter((q) => quantitiesCompatible(claim.quantity!, q));
      if (compatibleQtys.length === 0) continue;

      // Measure topical alignment between the claim and this specific evidence line/entry
      const forwardRel = computeTopicRelevance(claim.text, cand.text);
      const reverseRel =
        cand.precomputedRel !== undefined
          ? cand.precomputedRel
          : cand.factEntry
            ? computeTopicRelevance(cand.factEntry.label, claimContext)
            : computeTopicRelevance(cand.text, claimContext);
      const topicScore = Math.max(forwardRel, reverseRel);
      const sourceBonus = sourceMatchesDeclared(claim.declaredSource, cand.label, cand.sourceName) ? 0.12 : 0;
      const combinedContext = topicScore * 0.72 + cand.bm25Norm * 0.28 + sourceBonus;

      if (topicScore < minContextScore && combinedContext < minContextScore + 0.12) continue;

      const matchedQty = compatibleQtys.find((q) => quantitiesEqual(claim.quantity!, q));
      if (matchedQty) {
        const confidence = Math.min(0.99, Number((0.55 + Math.min(0.4, combinedContext * 0.45)).toFixed(2)));
        const score = combinedContext + 0.35 + (cand.factEntry ? 0.08 : 0) + (cand.locator ? 0.04 : 0);
        if (!bestVerified || score > bestVerified.score) {
          bestVerified = {
            score,
            evidence: {
              kind: cand.kind,
              id: cand.refId,
              label: cand.label,
              ...(cand.locator ? { locator: cand.locator } : {}),
              ...(cand.sourceName ? { sourceName: cand.sourceName } : {}),
              excerpt: cand.excerpt,
              confidence,
            },
          };
        }
      } else {
        // Different numeric value on the same metric topic -> require stricter topic alignment before flagging mismatch!
        const mismatchMinTopic = Math.max(0.32, minContextScore + 0.08);
        if (topicScore < mismatchMinTopic) continue;

        const expectedQty = compatibleQtys[0];
        const expectedDisplay = cand.factEntry?.value || formatNormalizedQuantity(expectedQty);
        const confidence = Math.min(0.95, Number((0.48 + Math.min(0.42, combinedContext * 0.45)).toFixed(2)));
        const score = combinedContext + (cand.factEntry ? 0.12 : 0) + (cand.locator ? 0.04 : 0);
        if (!bestMismatch || score > bestMismatch.score) {
          bestMismatch = {
            score,
            expectedValue: expectedDisplay,
            evidence: {
              kind: cand.kind,
              id: cand.refId,
              label: cand.label,
              ...(cand.locator ? { locator: cand.locator } : {}),
              ...(cand.sourceName ? { sourceName: cand.sourceName } : {}),
              excerpt: cand.excerpt,
              confidence,
            },
          };
        }
      }
    }

    if (bestVerified) {
      return {
        status: 'verified',
        reason: msg(
          `与知识库口径一致（${bestVerified.evidence.label}${bestVerified.evidence.locator ? ` · ${bestVerified.evidence.locator}` : ''}）`,
          `Verified against knowledge base (${bestVerified.evidence.label}${bestVerified.evidence.locator ? ` · ${bestVerified.evidence.locator}` : ''})`,
        ),
        evidence: bestVerified.evidence,
      };
    }

    if (bestMismatch) {
      return {
        status: 'mismatch',
        reason: msg(
          `数值与知识库口径不一致：演示文稿为「${claim.metricValue ?? claim.quantity.raw}」，知识库记录为「${bestMismatch.expectedValue}」`,
          `Value mismatch: deck states "${claim.metricValue ?? claim.quantity.raw}", knowledge base states "${bestMismatch.expectedValue}"`,
        ),
        expectedValue: bestMismatch.expectedValue,
        evidence: bestMismatch.evidence,
      };
    }

    return {
      status: 'unverified',
      reason: msg(
        '知识库与原始资料中未找到该指标的直接依据，建议补充来源或核实口径',
        'No supporting evidence found in the knowledge base or raw documents',
      ),
    };
  }

  // Case B: Qualitative / commitment claim (no primary numeric value)
  let bestQualVerified: CandidateMatch | null = null;
  let bestQualMismatch: CandidateMatch | null = null;

  const claimIsNegative = CLAIM_NEGATION_RE.test(claim.text);
  const claimHasPolarityCue =
    /(?:公有云|免费|开源|源码|定制|改造|外网|出院|cloud|free|open[- ]?source)/i.test(claim.text);

  for (const cand of candidates) {
    let candLower: string;
    let candCompact: string;
    let candIsNegative: boolean;
    if (cand.lowerText !== undefined) {
      candLower = cand.lowerText;
      candCompact = cand.compactLowerText!;
      candIsNegative = cand.isNegative!;
    } else if (cand.chunk) {
      const meta = getChunkTextMeta(cand.chunk);
      candLower = meta.lowerText;
      candCompact = meta.compactLowerText;
      candIsNegative = meta.isNegative;
    } else {
      candLower = cand.text.toLowerCase();
      candCompact = candLower.replace(/\s+/g, '');
      candIsNegative = CLAIM_NEGATION_RE.test(cand.text);
    }

    if (
      requiredIdentifiers.length > 0 &&
      !requiredIdentifiers.every((aliases) => aliases.some((a) => candLower.includes(a) || candCompact.includes(a)))
    ) {
      continue;
    }

    const forwardRel = computeTopicRelevance(claim.text, cand.text);
    const reverseRel = computeTopicRelevance(cand.text, claimContext);
    // Require meaningful forward coverage of the claim itself so slideTitle alone cannot falsely verify an unrelated claim
    if (forwardRel < Math.max(0.28, minContextScore)) continue;
    const topicScore = Math.max(forwardRel, (forwardRel + reverseRel) / 2);
    const combinedContext = topicScore * 0.7 + cand.bm25Norm * 0.3;
    if (topicScore < Math.max(0.32, minContextScore + 0.08)) continue;

    const polarityOpposed =
      claimIsNegative !== candIsNegative &&
      claimHasPolarityCue &&
      /(?:公有云|免费|开源|源码|定制|改造|外网|出院|cloud|free|open[- ]?source)/i.test(cand.text);

    const confidence = Math.min(0.94, Number((0.45 + Math.min(0.45, combinedContext * 0.5)).toFixed(2)));
    const evidence: FactCheckEvidence = {
      kind: cand.kind,
      id: cand.refId,
      label: cand.label,
      ...(cand.locator ? { locator: cand.locator } : {}),
      ...(cand.sourceName ? { sourceName: cand.sourceName } : {}),
      excerpt: cand.excerpt,
      confidence,
    };

    if (polarityOpposed) {
      if (!bestQualMismatch || combinedContext > bestQualMismatch.score) {
        bestQualMismatch = { score: combinedContext, expectedValue: cand.excerpt, evidence };
      }
    } else {
      if (!bestQualVerified || combinedContext > bestQualVerified.score) {
        bestQualVerified = { score: combinedContext, evidence };
      }
    }
  }

  if (bestQualVerified && (!bestQualMismatch || bestQualVerified.score >= bestQualMismatch.score)) {
    return {
      status: 'verified',
      reason: msg(
        `承诺/表述与知识库一致（${bestQualVerified.evidence.label}${bestQualVerified.evidence.locator ? ` · ${bestQualVerified.evidence.locator}` : ''}）`,
        `Statement aligns with knowledge base (${bestQualVerified.evidence.label}${bestQualVerified.evidence.locator ? ` · ${bestQualVerified.evidence.locator}` : ''})`,
      ),
      evidence: bestQualVerified.evidence,
    };
  }

  if (bestQualMismatch) {
    return {
      status: 'mismatch',
      reason: msg(
        `表述可能与知识库口径相悖（${bestQualMismatch.evidence.label}）`,
        `Statement may contradict knowledge base (${bestQualMismatch.evidence.label})`,
      ),
      expectedValue: bestQualMismatch.expectedValue,
      evidence: bestQualMismatch.evidence,
    };
  }

  return {
    status: 'unverified',
    reason: msg(
      '知识库中未检索到该项承诺或表述的依据，建议确认口径',
      'No direct evidence found in the knowledge base for this statement',
    ),
  };
}

// ── Summary & Orchestrator (`runDeckFactCheckSync` / `runDeckFactCheck`) ──────

function computeSummary(items: DeckFactCheckItem[]): DeckFactCheckSummary {
  const summary: DeckFactCheckSummary = {
    total: items.length,
    verified: 0,
    conflict: 0,
    mismatch: 0,
    redlineRisk: 0,
    unverified: 0,
  };
  for (const item of items) {
    switch (item.status) {
      case 'verified':
        summary.verified += 1;
        break;
      case 'conflict':
        summary.conflict += 1;
        break;
      case 'mismatch':
        summary.mismatch += 1;
        break;
      case 'redline_risk':
        summary.redlineRisk += 1;
        break;
      case 'unverified':
        summary.unverified += 1;
        break;
    }
  }
  return summary;
}

const VALID_STATUSES = new Set<FactCheckStatus>(['verified', 'conflict', 'mismatch', 'redline_risk', 'unverified']);

export function runDeckFactCheckSync(input: FactCheckSyncInput): DeckFactCheckReport {
  const { wiki, rawDocuments = [] } = input;
  const minContextScore = input.minContextScore ?? 0.22;

  let claims: DeckClaim[];
  let targetKind: DeckFactCheckReport['targetKind'];
  let targetId: string | undefined;
  let targetTitle: string | undefined;

  if (input.claims) {
    claims = input.claims;
    targetKind = 'claims';
  } else if (input.studioProject) {
    claims = extractDeckClaims({ kind: 'studio', project: input.studioProject });
    targetKind = 'studio';
    targetId = input.studioProject.id;
    targetTitle = input.studioProject.title;
  } else if (input.deck) {
    claims = extractDeckClaims({ kind: 'deck', deck: input.deck });
    targetKind = 'deck';
    targetId = input.deck.id;
    targetTitle = input.deck.name;
  } else {
    claims = [];
    targetKind = 'claims';
  }

  const stancePage = wiki.pages.find((p) => p.slug === 'stance-and-redlines');
  const stanceMarkdown = stancePage?.markdown ?? '';
  const redlineRules = parseRedlineRules(stanceMarkdown);
  const preparedConflicts = prepareConflicts(wiki.conflicts ?? []);
  const corpus = buildEvidenceCorpus(wiki, rawDocuments);

  const items: DeckFactCheckItem[] = claims.map((claim) => {
    // 1. Unresolved wiki.conflicts
    const conflict = matchUnresolvedConflict(claim, preparedConflicts);
    if (conflict) {
      return {
        claim,
        status: 'conflict',
        reason: msg(
          `涉及待裁决口径冲突「${conflict.conflictTopic}」：原口径「${conflict.existingClaim}」vs 新口径「${conflict.incomingClaim}」`,
          `Touches unresolved conflict "${conflict.conflictTopic}": "${conflict.existingClaim}" vs "${conflict.incomingClaim}"`,
        ),
        conflict,
        evidence: {
          kind: 'conflict',
          id: conflict.conflictId,
          label: conflict.conflictTopic,
          excerpt: `${conflict.existingSource}: ${conflict.existingClaim} ⇄ ${conflict.incomingSource}: ${conflict.incomingClaim}`,
          confidence: 0.9,
        },
      };
    }

    // 2. Redlines (`stance-and-redlines`)
    const redline = evaluateRedlines(claim, redlineRules);
    if (redline) {
      return {
        claim,
        status: 'redline_risk',
        reason: redline.reason,
        redline,
        evidence: {
          kind: 'page',
          id: 'stance-and-redlines',
          label: stancePage?.title || msg('立场与底线红线', 'Stance & Redlines'),
          ...(redline.locator ? { locator: redline.locator } : {}),
          ...(redline.sourceName ? { sourceName: redline.sourceName } : {}),
          excerpt: redline.clause.slice(0, 160),
          confidence: 0.88,
        },
      };
    }

    // 3. Compiled Wiki Pages + Q&A Bank + Raw Documents
    const res = verifyAgainstCorpus(claim, corpus, minContextScore);
    return {
      claim,
      status: res.status,
      reason: res.reason,
      ...(res.expectedValue ? { expectedValue: res.expectedValue } : {}),
      ...(res.evidence ? { evidence: res.evidence } : {}),
    };
  });

  return {
    checkedAt: new Date().toISOString(),
    wikiId: wiki.id,
    wikiName: wiki.name,
    targetKind,
    ...(targetId ? { targetId } : {}),
    ...(targetTitle ? { targetTitle } : {}),
    summary: computeSummary(items),
    items,
  };
}

export const DEFAULT_FACT_CHECK_TIMEOUT_MS = 30_000;
export const FACT_CHECK_WORKER_IDLE_TTL_MS = 30_000;

export interface FactCheckWorkerStats {
  workerExecutions: number;
  workerSpawns: number;
  fallbackExecutions: number;
  activeWorker: boolean;
  queuedJobs: number;
}

interface ElectronQuitAppLike {
  once: (event: string, listener: () => void) => unknown;
}

interface FactCheckWorkerQueuedJob {
  syncInput: FactCheckSyncInput;
  locale: UiLocale;
  signal?: AbortSignal;
  timeoutMs: number;
  resolve: (report: DeckFactCheckReport) => void;
  reject: (err: Error) => void;
  onQueuedAbort?: () => void;
}

interface ActiveFactCheckJob {
  id: number;
  worker: Worker;
  job: FactCheckWorkerQueuedJob;
  timer: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
}

interface FactCheckWorkerMessage {
  type?: string;
  id?: number;
  ok?: boolean;
  kind?: 'runtime' | string;
  report?: DeckFactCheckReport;
  error?: string;
}

let factCheckWorker: Worker | null = null;
let factCheckWorkerBooted = false;
let factCheckIdleTimer: ReturnType<typeof setTimeout> | null = null;
let factCheckJobSeq = 0;
let activeFactCheckJob: ActiveFactCheckJob | null = null;
const factCheckQueue: FactCheckWorkerQueuedJob[] = [];
let factCheckQuitting = false;
let factCheckProcessExitHookRegistered = false;
const registeredQuitApps = new WeakSet<object>();

const factCheckWorkerStats = {
  workerExecutions: 0,
  workerSpawns: 0,
  fallbackExecutions: 0,
};

let testWorkerPathOverride: string | null | undefined = undefined;
let testIdleTtlOverrideMs: number | undefined = undefined;
let testElectronAppOverride: ElectronQuitAppLike | null | undefined = undefined;

function makeFactCheckAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

function resolveElectronQuitApp(): ElectronQuitAppLike | null {
  if (testElectronAppOverride !== undefined) return testElectronAppOverride;
  if (!isMainThread || !process.versions?.electron) return null;
  try {
    // Dynamically look up Electron's `app` ONLY on Electron's main thread so
    // `build/wiki-fact-check-worker.js` has zero `electron` imports.
    const electronPkg = 'electron';
    const mod = (require as NodeJS.Require)(electronPkg) as { app?: Partial<ElectronQuitAppLike> };
    return mod?.app && typeof mod.app.once === 'function' ? (mod.app as ElectronQuitAppLike) : null;
  } catch {
    return null;
  }
}

function clearFactCheckIdleTimer(): void {
  if (factCheckIdleTimer) {
    clearTimeout(factCheckIdleTimer);
    factCheckIdleTimer = null;
  }
}

function scheduleFactCheckWorkerIdleTerminate(): void {
  clearFactCheckIdleTimer();
  if (!factCheckWorker || activeFactCheckJob || factCheckQueue.length > 0) return;
  factCheckWorker.unref();
  const ttlMs = testIdleTtlOverrideMs ?? FACT_CHECK_WORKER_IDLE_TTL_MS;
  factCheckIdleTimer = setTimeout(() => {
    factCheckIdleTimer = null;
    if (factCheckWorker && !activeFactCheckJob && factCheckQueue.length === 0) {
      const w = factCheckWorker;
      factCheckWorker = null;
      factCheckWorkerBooted = false;
      void w.terminate().catch(() => {});
    }
  }, ttlMs);
  factCheckIdleTimer.unref?.();
}

function disposeFactCheckWorkerInternal(reason: string, markQuitting: boolean): void {
  if (markQuitting) factCheckQuitting = true;
  clearFactCheckIdleTimer();
  const active = activeFactCheckJob;
  activeFactCheckJob = null;
  if (active) {
    clearTimeout(active.timer);
    if (active.onAbort && active.job.signal) {
      active.job.signal.removeEventListener('abort', active.onAbort);
    }
    active.job.reject(Object.assign(new Error(reason), { name: 'AbortError' }));
  }
  while (factCheckQueue.length > 0) {
    const queued = factCheckQueue.shift()!;
    if (queued.onQueuedAbort && queued.signal) {
      queued.signal.removeEventListener('abort', queued.onQueuedAbort);
    }
    queued.reject(Object.assign(new Error(reason), { name: 'AbortError' }));
  }
  const w = factCheckWorker;
  factCheckWorker = null;
  factCheckWorkerBooted = false;
  if (w) {
    void w.terminate().catch(() => {});
  }
}

export function disposeFactCheckWorker(): void {
  disposeFactCheckWorkerInternal('Fact-check worker disposed', false);
  factCheckQuitting = false;
}

export function getFactCheckWorkerStats(): FactCheckWorkerStats {
  return {
    workerExecutions: factCheckWorkerStats.workerExecutions,
    workerSpawns: factCheckWorkerStats.workerSpawns,
    fallbackExecutions: factCheckWorkerStats.fallbackExecutions,
    activeWorker: factCheckWorker !== null,
    queuedJobs: factCheckQueue.length + (activeFactCheckJob ? 1 : 0),
  };
}

export function resetFactCheckWorkerStats(): void {
  factCheckWorkerStats.workerExecutions = 0;
  factCheckWorkerStats.workerSpawns = 0;
  factCheckWorkerStats.fallbackExecutions = 0;
}

export function configureFactCheckWorkerForTest(
  opts: {
    workerPath?: string | null;
    idleTtlMs?: number;
    electronApp?: ElectronQuitAppLike | null;
  } | null,
): void {
  disposeFactCheckWorker();
  if (!opts) {
    testWorkerPathOverride = undefined;
    testIdleTtlOverrideMs = undefined;
    testElectronAppOverride = undefined;
    return;
  }
  if ('workerPath' in opts) testWorkerPathOverride = opts.workerPath;
  if ('idleTtlMs' in opts) testIdleTtlOverrideMs = opts.idleTtlMs;
  if ('electronApp' in opts) testElectronAppOverride = opts.electronApp;
}

function registerFactCheckQuitHooks(): void {
  if (!isMainThread) return;
  if (!factCheckProcessExitHookRegistered) {
    factCheckProcessExitHookRegistered = true;
    process.once('exit', () => {
      disposeFactCheckWorkerInternal('Process exiting', true);
    });
  }
  const electronApp = resolveElectronQuitApp();
  if (electronApp && !registeredQuitApps.has(electronApp)) {
    registeredQuitApps.add(electronApp);
    const onQuit = () => disposeFactCheckWorkerInternal('Application quitting', true);
    electronApp.once('before-quit', onQuit);
    electronApp.once('will-quit', onQuit);
  }
}

function resolveFactCheckWorkerPath(): string | null {
  if (testWorkerPathOverride !== undefined) {
    return testWorkerPathOverride && existsSync(testWorkerPathOverride) ? testWorkerPathOverride : null;
  }
  const candidate = path.join(__dirname, 'wiki-fact-check-worker.js');
  return existsSync(candidate) ? candidate : null;
}

function runFallbackSync(job: FactCheckWorkerQueuedJob): void {
  if (job.signal?.aborted) {
    job.reject(makeFactCheckAbortError(job.signal));
    return;
  }
  factCheckWorkerStats.fallbackExecutions += 1;
  try {
    job.resolve(runDeckFactCheckSync(job.syncInput));
  } catch (err) {
    job.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

function spawnPooledFactCheckWorker(workerPath: string): Worker | null {
  registerFactCheckQuitHooks();
  let w: Worker;
  try {
    w = new Worker(workerPath);
  } catch (err) {
    console.warn('[wiki-fact-check] Failed to spawn fact-check worker; falling back to main thread:', err);
    return null;
  }

  let thisWorkerBooted = false;
  factCheckWorker = w;
  factCheckWorkerBooted = false;
  factCheckWorkerStats.workerSpawns += 1;

  const handleWorkerFailure = (errOrReason: unknown, isExitEvent: boolean) => {
    const wasBooted = thisWorkerBooted;
    if (factCheckWorker === w) {
      clearFactCheckIdleTimer();
      factCheckWorker = null;
      factCheckWorkerBooted = false;
    }
    const cur = activeFactCheckJob && activeFactCheckJob.worker === w ? activeFactCheckJob : null;
    if (cur) {
      activeFactCheckJob = null;
      clearTimeout(cur.timer);
      if (cur.onAbort && cur.job.signal) {
        cur.job.signal.removeEventListener('abort', cur.onAbort);
      }
      void w.terminate().catch(() => {});
      if (!wasBooted) {
        console.warn('[wiki-fact-check] Fact-check worker bootstrap failed; falling back to main thread:', errOrReason);
        runFallbackSync(cur.job);
      } else {
        const failureErr =
          errOrReason instanceof Error ? errOrReason : new Error(String(errOrReason || 'Fact-check worker crashed'));
        console.error('[wiki-fact-check] Fact-check worker crashed during execution:', failureErr);
        cur.job.reject(failureErr);
      }
      pumpFactCheckQueue();
      return;
    }
    if (!isExitEvent) {
      console.warn('[wiki-fact-check] Idle fact-check worker error:', errOrReason);
    }
  };

  w.on('message', (msg: FactCheckWorkerMessage) => {
    if (msg?.type === 'ready') {
      thisWorkerBooted = true;
      if (factCheckWorker === w) factCheckWorkerBooted = true;
      return;
    }
    const cur = activeFactCheckJob;
    if (!cur || cur.worker !== w || msg?.id !== cur.id) return;
    activeFactCheckJob = null;
    clearTimeout(cur.timer);
    if (cur.onAbort && cur.job.signal) {
      cur.job.signal.removeEventListener('abort', cur.onAbort);
    }
    thisWorkerBooted = true;
    if (factCheckWorker === w) factCheckWorkerBooted = true;

    if (msg.ok && msg.report) {
      factCheckWorkerStats.workerExecutions += 1;
      cur.job.resolve(msg.report);
    } else {
      const runtimeErr = new Error(msg?.error || 'Fact-check worker failed');
      console.error('[wiki-fact-check] Fact-check worker runtime error (not falling back to main thread):', runtimeErr);
      cur.job.reject(runtimeErr);
    }
    pumpFactCheckQueue();
  });

  w.on('error', (err) => {
    handleWorkerFailure(err, false);
  });

  w.on('exit', (code) => {
    handleWorkerFailure(new Error(`Fact-check worker exited with code ${code}`), true);
  });

  return w;
}

function pumpFactCheckQueue(): void {
  if (activeFactCheckJob) return;

  while (factCheckQueue.length > 0) {
    const job = factCheckQueue.shift()!;
    if (job.onQueuedAbort && job.signal) {
      job.signal.removeEventListener('abort', job.onQueuedAbort);
      job.onQueuedAbort = undefined;
    }
    if (job.signal?.aborted) {
      job.reject(makeFactCheckAbortError(job.signal));
      continue;
    }
    if (factCheckQuitting) {
      job.reject(makeFactCheckAbortError());
      continue;
    }

    const workerPath = resolveFactCheckWorkerPath();
    if (!workerPath) {
      runFallbackSync(job);
      continue;
    }

    const w = factCheckWorker ?? spawnPooledFactCheckWorker(workerPath);
    if (!w) {
      runFallbackSync(job);
      continue;
    }

    clearFactCheckIdleTimer();
    w.ref();

    const id = ++factCheckJobSeq;
    const onTimeout = () => {
      if (!activeFactCheckJob || activeFactCheckJob.id !== id) return;
      const cur = activeFactCheckJob;
      activeFactCheckJob = null;
      if (cur.onAbort && cur.job.signal) {
        cur.job.signal.removeEventListener('abort', cur.onAbort);
      }
      if (factCheckWorker === w) {
        clearFactCheckIdleTimer();
        factCheckWorker = null;
        factCheckWorkerBooted = false;
      }
      void w.terminate().catch(() => {});
      const timeoutErr = new Error(`Fact-check worker timed out after ${job.timeoutMs}ms`);
      console.error('[wiki-fact-check]', timeoutErr.message);
      cur.job.reject(timeoutErr);
      pumpFactCheckQueue();
    };

    const timer = setTimeout(onTimeout, job.timeoutMs);
    timer.unref?.();

    const onAbort = job.signal
      ? () => {
          if (!activeFactCheckJob || activeFactCheckJob.id !== id) return;
          const cur = activeFactCheckJob;
          activeFactCheckJob = null;
          clearTimeout(cur.timer);
          if (factCheckWorker === w) {
            clearFactCheckIdleTimer();
            factCheckWorker = null;
            factCheckWorkerBooted = false;
          }
          void w.terminate().catch(() => {});
          cur.job.reject(makeFactCheckAbortError(job.signal));
          pumpFactCheckQueue();
        }
      : undefined;

    if (onAbort && job.signal) {
      job.signal.addEventListener('abort', onAbort, { once: true });
    }

    activeFactCheckJob = { id, worker: w, job, timer, onAbort };

    try {
      w.postMessage({ id, input: job.syncInput, locale: job.locale });
    } catch (err) {
      const cur = activeFactCheckJob;
      activeFactCheckJob = null;
      clearTimeout(cur.timer);
      if (cur.onAbort && cur.job.signal) {
        cur.job.signal.removeEventListener('abort', cur.onAbort);
      }
      const postErr = err instanceof Error ? err : new Error(String(err));
      console.error('[wiki-fact-check] Failed to dispatch job to fact-check worker:', postErr);
      cur.job.reject(postErr);
      continue;
    }

    return;
  }

  if (factCheckWorker && !activeFactCheckJob && factCheckQueue.length === 0) {
    scheduleFactCheckWorkerIdleTerminate();
  }
}

async function runDeckFactCheckCoreOffThread(
  syncInput: FactCheckSyncInput,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<DeckFactCheckReport> {
  const signal = opts?.signal;
  if (signal?.aborted) {
    throw makeFactCheckAbortError(signal);
  }
  if (!isMainThread) {
    return runDeckFactCheckSync(syncInput);
  }
  if (factCheckQuitting) {
    throw makeFactCheckAbortError();
  }
  const workerPath = resolveFactCheckWorkerPath();
  if (!workerPath) {
    factCheckWorkerStats.fallbackExecutions += 1;
    return runDeckFactCheckSync(syncInput);
  }

  const rawTimeout = opts?.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : DEFAULT_FACT_CHECK_TIMEOUT_MS;
  const locale = uiLocale();

  return await new Promise<DeckFactCheckReport>((resolve, reject) => {
    const queuedJob: FactCheckWorkerQueuedJob = {
      syncInput,
      locale,
      signal,
      timeoutMs,
      resolve,
      reject,
    };
    if (signal) {
      const onQueuedAbort = () => {
        const idx = factCheckQueue.indexOf(queuedJob);
        if (idx >= 0) {
          factCheckQueue.splice(idx, 1);
          reject(makeFactCheckAbortError(signal));
        }
      };
      queuedJob.onQueuedAbort = onQueuedAbort;
      signal.addEventListener('abort', onQueuedAbort, { once: true });
    }
    factCheckQueue.push(queuedJob);
    pumpFactCheckQueue();
  });
}

export async function runDeckFactCheck(input: RunDeckFactCheckInput): Promise<DeckFactCheckReport> {
  const { llmVerifier, signal, timeoutMs, ...syncInput } = input;
  if (signal?.aborted) {
    throw makeFactCheckAbortError(signal);
  }
  const report = await runDeckFactCheckCoreOffThread(syncInput, { signal, timeoutMs });
  if (signal?.aborted) {
    throw makeFactCheckAbortError(signal);
  }
  if (!llmVerifier || report.items.length === 0) {
    return report;
  }

  const stancePage = input.wiki.pages.find((p) => p.slug === 'stance-and-redlines');
  const stanceMarkdown = stancePage && !isWikiPagePlaceholder(stancePage.markdown) ? stancePage.markdown : '';

  try {
    const refinements = await llmVerifier({
      wiki: { id: input.wiki.id, name: input.wiki.name },
      stanceMarkdown,
      items: report.items,
    });
    if (!Array.isArray(refinements) || refinements.length === 0) {
      return report;
    }

    const byClaimId = new Map<string, FactCheckLlmRefinement>();
    for (const r of refinements) {
      if (r && typeof r.claimId === 'string' && VALID_STATUSES.has(r.status)) {
        byClaimId.set(r.claimId, r);
      }
    }

    if (byClaimId.size === 0) return report;

    const updatedItems = report.items.map((item) => {
      const ref = byClaimId.get(item.claim.id);
      if (!ref) return item;
      const next: DeckFactCheckItem = {
        ...item,
        status: ref.status,
        reason: ref.reason?.trim() || item.reason,
        refinedByLlm: true,
        ...(ref.expectedValue ? { expectedValue: ref.expectedValue } : {}),
      };
      if (ref.status === 'redline_risk' && ref.redlineClause) {
        next.redline = {
          clause: ref.redlineClause,
          reason: next.reason,
          pageSlug: 'stance-and-redlines',
        };
      }
      if (typeof ref.confidence === 'number' && Number.isFinite(ref.confidence) && next.evidence) {
        next.evidence = {
          ...next.evidence,
          confidence: Math.max(0, Math.min(1, Number(ref.confidence.toFixed(2)))),
        };
      }
      return next;
    });

    return {
      ...report,
      summary: computeSummary(updatedItems),
      items: updatedItems,
    };
  } catch (err) {
    return {
      ...report,
      llmError: err instanceof Error ? err.message : String(err),
    };
  }
}
