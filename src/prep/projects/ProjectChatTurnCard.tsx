import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowDownSLine,
  RiArrowRightSLine,
  RiArrowRightUpLine,
  RiBrainLine,
  RiErrorWarningLine,
  RiFileTextLine,
  RiHammerLine,
  RiLoader4Line,
  RiRefreshLine,
  RiSearchLine,
  RiStopCircleLine,
} from '@remixicon/react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  WikiChatCitation,
  WikiChatMessage,
  WikiChatStep,
  WikiPageContent,
  WikiPageSlug,
  WikiRawSource,
  WikiRetrievalHit,
} from '../../../electron/types';
import { TokenUsageBar } from '../shared/FlowNumber';
import {
  formatDuration,
  formatDurationSpaced,
  formatShortClockTime,
  formatTokenUsage,
} from '../studio/agentTimeline';
import {
  ChatText,
  stripWikiCitationTokens,
  stripWikiCitationTokensIncremental,
  type ChatCitationToken,
  type StreamingStripCitationCache,
} from '../studio/ChatText';
import { ElapsedClock } from '../studio/ElapsedClock';

const MAX_COLLAPSED_HITS = 4;
const EMPTY_HITS: WikiRetrievalHit[] = [];

type RuntimeDisclosure = 'collapsed' | 'summary' | 'detail';

const PAGE_SLUG_SET = new Set<string>([
  'stance-and-redlines',
  'facts-and-metrics',
  'product-and-tech',
  'objections-and-comp',
]);

const PAGE_TITLE_TO_SLUG: Record<string, WikiPageSlug> = {
  立场与底线红线: 'stance-and-redlines',
  核心数据与事实: 'facts-and-metrics',
  产品与技术架构: 'product-and-tech',
  竞品与异议拆解: 'objections-and-comp',
};

const BOILERPLATE_THOUGHT_RE =
  /^(?:output exceeds limits|tool output exceeded|the tool (?:output|result) (?:exceeds|was too large)|requires local file|truncated output|note:\s*output|system reminder|<system)/i;

function cleanThoughtLine(line: string): string {
  return line
    .replace(/^#+\s*/, '')
    .replace(/^[-*+•]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractReadableThoughtPreview(text: string, preferLatest: boolean): string {
  if (!text) return '';
  if (preferLatest) {
    let end = text.length;
    while (end > 0) {
      const nl = text.lastIndexOf('\n', end - 1);
      const rawLine = nl === -1 ? text.slice(0, end) : text.slice(nl + 1, end);
      const cleaned = cleanThoughtLine(rawLine);
      if (cleaned.length >= 2 && !BOILERPLATE_THOUGHT_RE.test(cleaned)) {
        return cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
      }
      if (nl === -1) break;
      end = nl;
    }
    return '';
  }

  let start = 0;
  const len = text.length;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    const rawLine = nl === -1 ? text.slice(start) : text.slice(start, nl);
    const cleaned = cleanThoughtLine(rawLine);
    if (cleaned.length >= 2 && !BOILERPLATE_THOUGHT_RE.test(cleaned)) {
      return cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return '';
}

function formatEffortTag(effort?: string): string {
  const e = (effort || '').trim().toLowerCase();
  if (!e) return '';
  if (e === 'minimal') return tr('极简');
  if (e === 'low') return tr('低');
  if (e === 'medium') return tr('中');
  if (e === 'high') return tr('高');
  if (e === 'xhigh' || e === 'max') return tr('极高');
  return effort || '';
}

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

function hitToCitation(hit: WikiRetrievalHit): WikiChatCitation {
  if (hit.kind === 'page') {
    return {
      kind: 'page',
      label: hit.label,
      slug: PAGE_SLUG_SET.has(hit.id) ? (hit.id as WikiPageSlug) : undefined,
      ...(hit.locator ? { locator: hit.locator } : {}),
      snippet: hit.snippet,
    };
  }
  if (hit.kind === 'raw') {
    return {
      kind: 'raw',
      label: hit.label,
      sourceId: hit.id,
      ...(hit.locator ? { locator: hit.locator } : {}),
      snippet: hit.snippet,
    };
  }
  if (hit.kind === 'qa') {
    return {
      kind: 'qa',
      label: hit.label,
      qaId: hit.id,
      ...(hit.locator ? { locator: hit.locator } : {}),
      snippet: hit.snippet,
    };
  }
  return {
    kind: 'conflict',
    label: hit.label,
    conflictId: hit.id,
    ...(hit.locator ? { locator: hit.locator } : {}),
    snippet: hit.snippet,
  };
}

function formatHitCounts(hits: WikiRetrievalHit[]): string {
  let pages = 0;
  let raws = 0;
  let qas = 0;
  let conflicts = 0;
  for (const h of hits) {
    if (h.kind === 'page') pages += 1;
    else if (h.kind === 'raw') raws += 1;
    else if (h.kind === 'qa') qas += 1;
    else if (h.kind === 'conflict') conflicts += 1;
  }
  const parts: string[] = [];
  if (pages > 0) parts.push(tr('{0} 页脉络', pages));
  if (raws > 0) parts.push(tr('{0} 份资料', raws));
  if (qas > 0) parts.push(tr('{0} 条真题', qas));
  if (conflicts > 0) parts.push(tr('{0} 处冲突', conflicts));
  return parts.join(' · ');
}

function hitKindBadge(kind: WikiRetrievalHit['kind']): string {
  if (kind === 'page') return tr('脉络');
  if (kind === 'raw') return tr('资料');
  if (kind === 'qa') return tr('真题');
  return tr('冲突');
}

function parseToolStepLabel(step: Extract<WikiChatStep, { kind: 'tool' }>): {
  verb: string;
  target: string;
} {
  const raw = step.label.trim();
  const sepIdx = raw.search(/[：:·]/);
  if (sepIdx > 0) {
    const rawVerb = raw.slice(0, sepIdx).trim();
    const target = raw.slice(sepIdx + 1).trim();
    const compactVerb =
      rawVerb === '检索知识库' || rawVerb === 'Search knowledge'
        ? tr('检索')
        : rawVerb === '查阅原始资料' || rawVerb === 'Read source'
          ? tr('查阅资料')
          : rawVerb === '精读知识页' || rawVerb === 'Read page'
            ? tr('精读脉络')
            : rawVerb;
    return { verb: compactVerb, target };
  }
  return {
    verb: step.name === 'search_wiki' ? tr('检索') : step.name === 'read_raw_source' ? tr('查阅资料') : tr('精读脉络'),
    target: raw,
  };
}

function resolveToolCitation(
  step: Extract<WikiChatStep, { kind: 'tool' }>,
  target: string,
  allHits: WikiRetrievalHit[],
  pages?: WikiPageContent[],
  rawSources?: WikiRawSource[],
): WikiChatCitation | null {
  if (!target || step.name === 'search_wiki') return null;

  if (step.name === 'read_wiki_page') {
    if (target === 'qa-bank' || target === 'qa' || target.includes('真题') || target === 'Q&A') {
      return { kind: 'qa', label: target };
    }
    if (PAGE_SLUG_SET.has(target)) {
      const matchedPage = pages?.find((p) => p.slug === target);
      return {
        kind: 'page',
        slug: target as WikiPageSlug,
        label: matchedPage?.title || target,
      };
    }
    const mappedSlug = PAGE_TITLE_TO_SLUG[target];
    if (mappedSlug) {
      return { kind: 'page', slug: mappedSlug, label: target };
    }
    const byPage = pages?.find((p) => p.title === target || p.slug === target);
    if (byPage) {
      return { kind: 'page', slug: byPage.slug, label: byPage.title };
    }
    const byHit = allHits.find((h) => h.kind === 'page' && (h.label === target || h.id === target));
    if (byHit) return hitToCitation(byHit);
    return null;
  }

  // read_raw_source
  const byHit = allHits.find((h) => h.kind === 'raw' && (h.label === target || h.id === target));
  const byRaw = rawSources?.find((r) => r.name === target || r.id === target);
  if (byRaw) {
    return {
      kind: 'raw',
      sourceId: byRaw.id,
      label: byRaw.name,
      ...(byHit?.locator ? { locator: byHit.locator } : {}),
    };
  }
  if (byHit) return hitToCitation(byHit);
  return null;
}

function joinChineseParts(parts: string[]): string {
  if (parts.length <= 1) return parts[0] || '';
  if (parts.length === 2) return tr('{0} 和 {1}', parts[0], parts[1]);
  return tr('{0} 和 {1}', parts.slice(0, -1).join(tr('、')), parts[parts.length - 1]);
}

const TraceRetrievalRow = memo(function TraceRetrievalRow({
  hits,
  onNavigateCitation,
}: {
  hits: WikiRetrievalHit[];
  onNavigateCitation: (citation: WikiChatCitation) => void;
}) {
  useUiLocale();
  const [showAll, setShowAll] = useState(false);
  const breakdown = useMemo(() => formatHitCounts(hits), [uiLocale(), hits]);
  const hasOverflow = hits.length > MAX_COLLAPSED_HITS;
  const visibleHits = showAll || !hasOverflow ? hits : hits.slice(0, MAX_COLLAPSED_HITS);
  const hiddenCount = hits.length - visibleHits.length;

  return (
    <div className="studio-rt-item">
      <div className="studio-rt-row">
        <span className="studio-rt-row__ico" aria-hidden="true">
          <RiSearchLine size={13} />
        </span>
        <span className="studio-rt-row__text">
          {hits.length > 0 ? tr('已检索 {0} 处来源', hits.length) : tr('已完成项目检索（未命中特定片段）')}
          {breakdown && <span className="studio-rt-row__sub"> · {breakdown}</span>}
        </span>
      </div>

      {hits.length > 0 && (
        <div className="wk-rt-chips">
          {visibleHits.map((hit, idx) => {
            const labelWithLoc = hit.locator ? `${hit.label} · ${hit.locator}` : hit.label;
            return (
              <button
                key={`${hit.kind}-${hit.id}-${hit.locator ?? ''}-${idx}`}
                type="button"
                className={`wk-rt-chip wk-rt-chip--${hit.kind}`}
                title={hit.snippet ? `${labelWithLoc}\n${hit.snippet}` : tr('点击查看：{0}', labelWithLoc)}
                onClick={() => onNavigateCitation(hitToCitation(hit))}
              >
                <span className="wk-rt-chip__tag">{hitKindBadge(hit.kind)}</span>
                <span className="wk-rt-chip__name">{hit.label}</span>
                {hit.locator && (
                  <span className="wk-rt-chip__locator" title={hit.locator}>
                    {hit.locator}
                  </span>
                )}
                <RiArrowRightUpLine size={10} className="wk-rt-chip__arrow" aria-hidden="true" />
              </button>
            );
          })}
          {hasOverflow && (
            <button
              type="button"
              className="wk-rt-chip wk-rt-chip--more"
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll ? tr('收起') : tr('+{0} 展开', hiddenCount)}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

const TraceToolRow = memo(function TraceToolRow({
  step,
  allHits,
  projectPages,
  projectRawSources,
  onNavigateCitation,
}: {
  step: Extract<WikiChatStep, { kind: 'tool' }>;
  allHits: WikiRetrievalHit[];
  projectPages?: WikiPageContent[];
  projectRawSources?: WikiRawSource[];
  onNavigateCitation: (citation: WikiChatCitation) => void;
}) {
  useUiLocale();
  const isRunning = step.status === 'running';
  const isError = step.status === 'error';
  const { verb, target } = useMemo(() => parseToolStepLabel(step), [uiLocale(), step]);
  const citation = useMemo(
    () => resolveToolCitation(step, target, allHits, projectPages, projectRawSources),
    [step, target, allHits, projectPages, projectRawSources],
  );
  const clickable = Boolean(citation && !isError);

  const hasLiveStart = isRunning && typeof step.startedAt === 'number';
  const finishedMs =
    !isRunning &&
    typeof step.startedAt === 'number' &&
    typeof step.finishedAt === 'number' &&
    step.finishedAt >= step.startedAt
      ? step.finishedAt - step.startedAt
      : null;

  const labelText = target ? `${verb} ${target}` : verb;

  const content = (
    <>
      <span
        className={`studio-rt-row__ico ${
          isError ? 'is-error' : isRunning ? 'is-accent' : ''
        }`}
        aria-hidden="true"
      >
        {isError ? (
          <RiErrorWarningLine size={13} />
        ) : isRunning ? (
          <RiLoader4Line size={13} className="studio-spin" />
        ) : (
          <RiFileTextLine size={13} />
        )}
      </span>

      <span
        className={`studio-rt-row__text ${
          isRunning ? 'studio-run-shimmer' : isError ? 'is-error' : ''
        }`}
      >
        {labelText}
        {step.detail && <span className="studio-rt-row__sub"> · {step.detail}</span>}
      </span>

      {hasLiveStart && (
        <ElapsedClock
          startedAtMs={step.startedAt!}
          active={isRunning}
          as="span"
          className="studio-rt-row__time"
        />
      )}
      {finishedMs !== null && finishedMs >= 1000 && (
        <span className="studio-rt-row__time">{formatDuration(finishedMs)}</span>
      )}

      {clickable && (
        <span className="studio-rt-row__chev" aria-hidden="true">
          <RiArrowRightUpLine size={12} />
        </span>
      )}
    </>
  );

  return (
    <div className={`studio-rt-item ${isRunning ? 'is-live' : ''}`}>
      {clickable && citation ? (
        <button
          type="button"
          className="studio-rt-row is-interactive"
          title={tr('点击跳转到「{0}」{1}', citation.label, step.detail ? tr('（{0}）', step.detail) : '')}
          onClick={() => onNavigateCitation(citation)}
        >
          {content}
        </button>
      ) : (
        <div
          className="studio-rt-row"
          title={step.detail ? `${step.label} · ${step.detail}` : step.label}
        >
          {content}
        </div>
      )}
    </div>
  );
});

const TraceThinkingRow = memo(function TraceThinkingRow({
  text,
  done,
  startedAt,
  finishedAt,
  liveTurn,
}: {
  text: string;
  done?: boolean;
  startedAt?: number;
  finishedAt?: number;
  liveTurn: boolean;
}) {
  useUiLocale();
  const isLive = Boolean(liveTurn && !done);
  const [open, setOpen] = useState(false);
  const hasText = useMemo(() => /\S/.test(text), [text]);

  const preview = useMemo(
    () => (hasText ? extractReadableThoughtPreview(text, isLive) : ''),
    [hasText, text, isLive],
  );

  const trimmedDrawerText = useMemo(() => (open ? text.trim() : ''), [open, text]);

  if (!hasText) return null;

  const hasLiveStart = isLive && typeof startedAt === 'number';
  const finishedMs =
    !isLive &&
    typeof startedAt === 'number' &&
    typeof finishedAt === 'number' &&
    finishedAt >= startedAt
      ? finishedAt - startedAt
      : null;

  return (
    <div className={`studio-rt-item ${isLive ? 'is-live' : ''}`}>
      <button
        type="button"
        className="studio-rt-row is-interactive"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`studio-rt-row__ico ${isLive ? 'is-accent' : ''}`} aria-hidden="true">
          <RiBrainLine size={13} />
        </span>

        <span className={`studio-rt-row__text is-thought ${isLive ? 'studio-run-shimmer' : ''}`}>
          {preview || (isLive ? tr('正在思考…') : tr('思考过程'))}
        </span>

        {hasLiveStart && (
          <ElapsedClock
            startedAtMs={startedAt!}
            active={isLive}
            as="span"
            className="studio-rt-row__time"
          />
        )}
        {finishedMs !== null && finishedMs >= 1000 && (
          <span className="studio-rt-row__time">{formatDuration(finishedMs)}</span>
        )}

        <span className={`studio-rt-row__chev ${open ? 'is-open' : ''}`} aria-hidden="true">
          <RiArrowRightSLine size={13} />
        </span>
      </button>

      {open && (
        <div className="studio-rt-drawer studio-rt-drawer--thought" role="region" aria-label={tr('深度思考内容')}>
          {trimmedDrawerText}
        </div>
      )}
    </div>
  );
});

export interface ProjectChatTurnCardProps {
  message: WikiChatMessage;
  running: boolean;
  projectPages?: WikiPageContent[];
  projectRawSources?: WikiRawSource[];
  onNavigateCitation: (citation: WikiChatCitation) => void;
  onRetry?: () => void;
  onRegenerate?: () => void;
}

export const ProjectChatTurnCard = memo(function ProjectChatTurnCard({
  message,
  running,
  projectPages,
  projectRawSources,
  onNavigateCitation,
  onRetry,
  onRegenerate,
}: ProjectChatTurnCardProps) {
  useUiLocale();
  const live = Boolean(message.streaming || message.runStatus === 'running');
  const isError = !live && message.runStatus === 'error';
  const isStopped = !live && message.runStatus === 'stopped';

  // Normalize steps (synthesize retrieval/thinking steps from flat fields for legacy turns)
  const normalizedSteps = useMemo<WikiChatStep[]>(() => {
    const raw = message.steps ?? [];
    if (raw.length > 0) return raw;
    const out: WikiChatStep[] = [];
    if (message.retrievalHits && message.retrievalHits.length > 0) {
      out.push({
        id: `${message.id}-ret`,
        kind: 'retrieval',
        hits: message.retrievalHits,
      });
    }
    if (message.thinking?.trim()) {
      out.push({
        id: `${message.id}-think`,
        kind: 'thinking',
        text: message.thinking,
        done: !live,
        startedAt: message.startedAt,
        finishedAt: message.finishedAt,
      });
    }
    return out;
  }, [
    live,
    message.finishedAt,
    message.id,
    message.retrievalHits,
    message.startedAt,
    message.steps,
    message.thinking,
  ]);

  const allHits = useMemo<WikiRetrievalHit[]>(() => {
    if (message.retrievalHits && message.retrievalHits.length > 0) return message.retrievalHits;
    let firstHits: WikiRetrievalHit[] | null = null;
    let collected: WikiRetrievalHit[] | null = null;
    for (const s of normalizedSteps) {
      if (s.kind !== 'retrieval' || s.hits.length === 0) continue;
      if (!firstHits) {
        firstHits = s.hits;
      } else {
        if (!collected) collected = [...firstHits];
        collected.push(...s.hits);
      }
    }
    return collected ?? firstHits ?? EMPTY_HITS;
  }, [message.retrievalHits, normalizedSteps]);

  const hasText = useMemo(() => /\S/.test(message.text), [message.text]);

  const stripCacheRef = useRef<StreamingStripCitationCache | null>(null);
  const displayText = useMemo(() => {
    if (!hasText || isError) return '';
    if (live) {
      const next = stripWikiCitationTokensIncremental(stripCacheRef.current, message.text);
      stripCacheRef.current = next;
      return next.output;
    }
    stripCacheRef.current = null;
    return stripWikiCitationTokens(message.text, { trimOuter: true });
  }, [hasText, isError, live, message.text]);

  const hasProcessTrace = normalizedSteps.length > 0 || isError;

  // 3-stage T3 progressive disclosure (1:1 parity with PPT Studio AgentTurnView): collapsed → summary → detail
  const [disclosure, setDisclosure] = useState<RuntimeDisclosure>(() =>
    live || isError ? 'detail' : 'collapsed',
  );
  const [drawHairline] = useState<boolean>(() => live);
  const wasLiveRef = useRef(live);
  const feedScrollRef = useRef<HTMLDivElement>(null);
  const feedStickToBottomRef = useRef(true);
  const feedProgrammaticScrollRef = useRef(false);
  const feedScrollGenRef = useRef(0);
  const feedScrollRafRef = useRef<number | null>(null);
  const feedProgrammaticClearRafRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (feedScrollRafRef.current !== null) cancelAnimationFrame(feedScrollRafRef.current);
      if (feedProgrammaticClearRafRef.current !== null) {
        cancelAnimationFrame(feedProgrammaticClearRafRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (live && !wasLiveRef.current) {
      feedStickToBottomRef.current = true;
      setDisclosure('detail');
    } else if (!live && wasLiveRef.current) {
      setDisclosure(isError ? 'detail' : 'collapsed');
    }
    wasLiveRef.current = live;
  }, [live, isError]);

  const lastStepSig = useMemo(() => {
    const tail = normalizedSteps[normalizedSteps.length - 1];
    if (!tail) return '';
    if (tail.kind === 'thinking') return `${tail.id}:${tail.text.length}:${tail.done ? 1 : 0}`;
    if (tail.kind === 'tool') return `${tail.id}:${tail.status}:${tail.detail ?? ''}`;
    return `${tail.id}:${tail.hits.length}`;
  }, [normalizedSteps]);

  useEffect(() => {
    if (!live || disclosure !== 'detail' || !feedStickToBottomRef.current) return;
    if (feedScrollRafRef.current !== null) cancelAnimationFrame(feedScrollRafRef.current);
    feedScrollRafRef.current = requestAnimationFrame(() => {
      feedScrollRafRef.current = null;
      if (!feedStickToBottomRef.current) return;
      const el = feedScrollRef.current;
      if (!el) return;
      const target = el.scrollHeight - el.clientHeight;
      if (target - el.scrollTop <= 1) return;
      const gen = ++feedScrollGenRef.current;
      feedProgrammaticScrollRef.current = true;
      el.scrollTop = target;
      if (feedProgrammaticClearRafRef.current !== null) {
        cancelAnimationFrame(feedProgrammaticClearRafRef.current);
      }
      feedProgrammaticClearRafRef.current = requestAnimationFrame(() => {
        feedProgrammaticClearRafRef.current = null;
        if (feedScrollGenRef.current === gen) {
          feedProgrammaticScrollRef.current = false;
        }
      });
    });
  }, [live, disclosure, normalizedSteps.length, lastStepSig]);

  const startedAtMs = useMemo(() => {
    if (typeof message.startedAt === 'number') return message.startedAt;
    const parsed = Date.parse(message.createdAt);
    return Number.isFinite(parsed) ? parsed : null;
  }, [message.startedAt, message.createdAt]);

  const totalDurationMs = useMemo(() => {
    if (live) return null;
    if (
      typeof message.startedAt === 'number' &&
      typeof message.finishedAt === 'number' &&
      message.finishedAt >= message.startedAt
    ) {
      return message.finishedAt - message.startedAt;
    }
    return null;
  }, [live, message.startedAt, message.finishedAt]);

  const toolStepsCount = useMemo(
    () => normalizedSteps.filter((s) => s.kind === 'tool').length,
    [normalizedSteps],
  );

  const thinkingStepsCount = useMemo(
    () => normalizedSteps.filter((s) => s.kind === 'thinking' && /\S/.test(s.text)).length,
    [normalizedSteps],
  );

  const liveHeadline = useMemo(() => {
    for (let i = normalizedSteps.length - 1; i >= 0; i -= 1) {
      const s = normalizedSteps[i];
      if (s.kind === 'tool' && s.status === 'running') {
        const { target } = parseToolStepLabel(s);
        if (s.name === 'search_wiki') {
          return target ? tr('正在检索「{0}」…', target) : tr('正在检索项目知识库…');
        }
        if (s.name === 'read_raw_source') {
          return target ? tr('正在查阅《{0}》…', target) : tr('正在查阅原始资料…');
        }
        return target ? tr('正在精读《{0}》…', target) : tr('正在精读项目脉络…');
      }
    }
    for (let i = normalizedSteps.length - 1; i >= 0; i -= 1) {
      const s = normalizedSteps[i];
      if (s.kind === 'thinking' && !s.done) {
        return tr('正在深度思考…');
      }
    }
    if (hasText) {
      return tr('正在组织回答…');
    }
    if (toolStepsCount > 0) {
      return tr('已精读 {0} 处资料 · 推演中…', toolStepsCount);
    }
    if (allHits.length > 0) {
      return tr('已查阅 {0} 处来源 · 思考中…', allHits.length);
    }
    return tr('正在查阅项目资料…');
  }, [uiLocale(), allHits.length, hasText, normalizedSteps, toolStepsCount]);

  // T3-style clean header prefix (1:1 with Studio AgentTurnView)
  const headerPrefix = useMemo(() => {
    if (live) return liveHeadline;
    if (isError) {
      return totalDurationMs !== null
        ? tr('执行中断 · {0}', formatDurationSpaced(totalDurationMs))
        : tr('执行中断');
    }
    if (isStopped) {
      return totalDurationMs !== null
        ? tr('已停止 · {0}', formatDurationSpaced(totalDurationMs))
        : tr('已停止执行');
    }
    return totalDurationMs !== null
      ? tr('工作了 {0}', formatDurationSpaced(totalDurationMs))
      : tr('已完成工作');
  }, [uiLocale(), isError, isStopped, live, liveHeadline, totalDurationMs]);

  // Level-1 concise action summary ("已查阅 9 处来源、深读 8 次资料 和 完成 1 段思考")
  const actionSummary = useMemo(() => {
    const sourceCount = Math.max(allHits.length, message.citations?.length ?? 0);
    const parts: string[] = [];
    if (sourceCount > 0) parts.push(tr('已查阅 {0} 处来源', sourceCount));
    if (toolStepsCount > 0) parts.push(tr('已精读 {0} 次资料', toolStepsCount));
    if (thinkingStepsCount > 0) {
      parts.push(thinkingStepsCount > 1 ? tr('已完成 {0} 段深度推演', thinkingStepsCount) : tr('已完成深度推演'));
    }
    return parts.length > 0 ? joinChineseParts(parts) : tr('查看查阅与推演过程');
  }, [uiLocale(), allHits.length, message.citations?.length, thinkingStepsCount, toolStepsCount]);

  const wallClockLabel = useMemo(
    () => formatShortClockTime(message.finishedAt ?? message.startedAt ?? message.createdAt),
    [message.finishedAt, message.startedAt, message.createdAt],
  );

  const usageText = formatTokenUsage(message.usage);
  const effortTag = formatEffortTag(message.thinkingEffort);
  const modelBase = message.modelLabel?.trim();
  const modelPart = modelBase && effortTag ? `${modelBase} · ${effortTag}` : modelBase;
  const usageTooltip = [modelPart, usageText].filter(Boolean).join(' · ');

  const locatedCitations = useMemo<WikiChatCitation[]>(() => {
    const raw = message.citations;
    if (!raw || raw.length === 0) return [];
    const seen = new Set<string>();
    const out: WikiChatCitation[] = [];
    for (const c of raw) {
      const loc = c.locator?.trim();
      if (!loc) continue;
      const key = `${c.kind}:${c.sourceId ?? c.slug ?? c.qaId ?? c.conflictId ?? c.label}:${loc}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  }, [message.citations]);

  // Keep citations in a ref so `handleInlineCitation` keeps a stable identity across streaming snapshots
  // and never invalidates `ChatText`'s `inlineCtx` / `React.memo(MarkdownChunk)`.
  const citationsRef = useRef(message.citations);
  citationsRef.current = message.citations;

  const handleInlineCitation = useCallback(
    (token: ChatCitationToken) => {
      const matched = citationsRef.current?.find((c) => {
        if (c.kind !== token.kind) return false;
        if (token.kind === 'page') return c.slug === token.id || c.label === token.id;
        if (token.kind === 'raw') return c.sourceId === token.id || c.label === token.id;
        if (token.kind === 'qa') return c.qaId === token.id || c.label === token.id;
        return c.conflictId === token.id || c.label === token.id;
      });
      if (matched) {
        onNavigateCitation(matched);
        return;
      }
      if (token.kind === 'page') {
        const resolvedSlug = PAGE_SLUG_SET.has(token.id)
          ? (token.id as WikiPageSlug)
          : PAGE_TITLE_TO_SLUG[token.id];
        onNavigateCitation({
          kind: 'page',
          label: token.label ?? token.id,
          slug: resolvedSlug,
        });
      } else if (token.kind === 'raw') {
        onNavigateCitation({ kind: 'raw', label: token.label ?? token.id, sourceId: token.id });
      } else if (token.kind === 'qa') {
        onNavigateCitation({ kind: 'qa', label: token.label ?? token.id, qaId: token.id });
      } else {
        onNavigateCitation({ kind: 'conflict', label: token.label ?? token.id, conflictId: token.id });
      }
    },
    [onNavigateCitation],
  );

  // Zero-box boot state before any step or token arrives (1:1 with Studio AgentTurnView)
  if (live && !hasProcessTrace && !hasText) {
    return (
      <div className="studio-run-boot" role="status" aria-live="polite">
        <span className="studio-run-shimmer">{tr('正在查阅项目资料…')}</span>
      </div>
    );
  }

  const errorBannerText = (message.errorText || (isError ? message.text : '') || '').trim();
  const anyToolRunning = normalizedSteps.some((s) => s.kind === 'tool' && s.status === 'running');
  const openThinking = normalizedSteps.some((s) => s.kind === 'thinking' && !s.done);
  const isHeadOpen = disclosure !== 'collapsed';
  const hasExpandableDetail = normalizedSteps.length > 0;

  const handleToggleHeader = () => {
    setDisclosure((cur) => {
      if (cur !== 'collapsed') return 'collapsed';
      return live || !hasExpandableDetail ? 'detail' : 'summary';
    });
  };

  const handleToggleDetail = () => {
    setDisclosure((cur) => (cur === 'detail' ? 'summary' : 'detail'));
  };

  return (
    <div className="studio-assistant-turn">
      {hasProcessTrace && (
        <div
          className={`studio-rt ${live ? 'is-live' : ''} ${isError ? 'is-error' : ''}`}
          data-run-status={live ? 'running' : isError ? 'error' : isStopped ? 'stopped' : 'done'}
        >
          {/* Level 0: Clean borderless header bar ("工作了 1 分 48 秒 › Antigravity   16:33") */}
          <button
            type="button"
            className="studio-rt__head"
            aria-expanded={isHeadOpen}
            onClick={handleToggleHeader}
          >
            {live ? (
              <RiLoader4Line size={13} className="studio-spin studio-rt__spin" />
            ) : isError ? (
              <RiErrorWarningLine size={13} className="studio-rt__err-ico" />
            ) : null}

            <span
              className={`studio-rt__title ${live ? 'studio-run-shimmer' : isError ? 'is-error' : ''}`}
              title={headerPrefix}
            >
              {headerPrefix}
            </span>
            {live && startedAtMs !== null && (
              <span className="studio-rt__head-elapsed">
                <ElapsedClock startedAtMs={startedAtMs} active={live} as="span" />
              </span>
            )}

            <span className="studio-rt__head-chev" aria-hidden="true">
              {isHeadOpen ? <RiArrowDownSLine size={14} /> : <RiArrowRightSLine size={14} />}
            </span>

            {message.engine === 'codex-cli' && (
              <span className="studio-rt__engine" title={tr('由本机 Codex CLI 引擎执行')}>
                Codex
              </span>
            )}
            {message.engine === 'claude-cli' && (
              <span className="studio-rt__engine" title={tr('由本机 Claude Code CLI 引擎执行')}>
                Claude
              </span>
            )}
            {message.engine === 'antigravity-cli' && (
              <span className="studio-rt__engine" title={tr('由本机 Antigravity CLI (ACP) 引擎执行')}>
                Antigravity
              </span>
            )}

            <span className="studio-rt__spacer" />

            {!live && wallClockLabel && (
              <span className="studio-rt__clock" title={usageTooltip || undefined}>
                {wallClockLabel}
              </span>
            )}
          </button>

          {/* Subtle full-width hairline separating header from summary/feed/reply */}
          <div
            className={`studio-run-hairline ${drawHairline ? 'studio-run-hairline-draw' : ''}`}
          />

          {/* Level 1: Usage Bar + Concise Action Summary Row */}
          {isHeadOpen && (
            <div className="studio-rt__body">
              {(usageText || (!live && modelPart)) && <TokenUsageBar usage={usageText} model={modelPart} />}

              {hasExpandableDetail && (
                <button
                  type="button"
                  className={`studio-rt__summary-row ${disclosure === 'detail' ? 'is-open' : ''}`}
                  aria-expanded={disclosure === 'detail'}
                  onClick={handleToggleDetail}
                >
                  <RiHammerLine size={13} className="studio-rt__summary-ico" />
                  <span className="studio-rt__summary-text">{actionSummary}</span>
                  <span
                    className={`studio-rt-row__chev ${disclosure === 'detail' ? 'is-open' : ''}`}
                    aria-hidden="true"
                  >
                    <RiArrowRightSLine size={13} />
                  </span>
                </button>
              )}

              {/* Level 2: Scrollable Flat Chronological Activity Feed */}
              {disclosure === 'detail' &&
                (normalizedSteps.length > 0 || (live && !anyToolRunning && !openThinking && !hasText)) && (
                  <div
                    ref={feedScrollRef}
                    className={`studio-rt__feed ${normalizedSteps.length > 6 ? 'is-scrollable' : ''}`}
                    onWheel={(e) => {
                      if (e.deltaY < 0 && e.currentTarget.scrollHeight - e.currentTarget.clientHeight > 2) {
                        feedStickToBottomRef.current = false;
                        feedScrollGenRef.current += 1;
                        feedProgrammaticScrollRef.current = false;
                        if (feedScrollRafRef.current !== null) {
                          cancelAnimationFrame(feedScrollRafRef.current);
                          feedScrollRafRef.current = null;
                        }
                      }
                    }}
                    onScroll={(e) => {
                      if (feedProgrammaticScrollRef.current) return;
                      const el = e.currentTarget;
                      feedStickToBottomRef.current =
                        el.scrollHeight - el.scrollTop - el.clientHeight < 32;
                    }}
                  >
                    {normalizedSteps.map((step) => {
                      if (step.kind === 'retrieval') {
                        return (
                          <TraceRetrievalRow
                            key={step.id}
                            hits={step.hits}
                            onNavigateCitation={onNavigateCitation}
                          />
                        );
                      }
                      if (step.kind === 'thinking') {
                        return (
                          <TraceThinkingRow
                            key={step.id}
                            text={step.text}
                            done={step.done}
                            startedAt={step.startedAt}
                            finishedAt={step.finishedAt}
                            liveTurn={live}
                          />
                        );
                      }
                      return (
                        <TraceToolRow
                          key={step.id}
                          step={step}
                          allHits={allHits}
                          projectPages={projectPages}
                          projectRawSources={projectRawSources}
                          onNavigateCitation={onNavigateCitation}
                        />
                      );
                    })}

                    {live && !anyToolRunning && !openThinking && !hasText && (
                      <div className="studio-rt-row">
                        <span className="studio-rt-row__ico is-accent" aria-hidden="true">
                          <RiBrainLine size={13} />
                        </span>
                        <span className="studio-rt-row__text studio-run-shimmer">
                          {tr('正在整理要点与出处…')}
                        </span>
                      </div>
                    )}
                  </div>
                )}

              {isError && (
                <div className="studio-run-failure" role="alert">
                  {errorBannerText && (
                    <div className="studio-run-failure__msg">
                      <RiErrorWarningLine size={13} />
                      <span>{errorBannerText}</span>
                    </div>
                  )}
                  {onRetry && !running && (
                    <div className="studio-run-failure__actions">
                      <button
                        type="button"
                        className="studio-run-failure__btn"
                        onClick={onRetry}
                      >
                        <RiRefreshLine size={12} />
                        <span>{tr('重试')}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!hasProcessTrace && isError && (
        <div className="studio-run-failure" role="alert">
          <div className="studio-run-failure__msg">
            <RiErrorWarningLine size={13} />
            <span>{errorBannerText || tr('对话执行遇到异常')}</span>
          </div>
          {onRetry && !running && (
            <div className="studio-run-failure__actions">
              <button type="button" className="studio-run-failure__btn" onClick={onRetry}>
                <RiRefreshLine size={12} />
                <span>{tr('重试')}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Clean borderless final Markdown answer (1:1 with Studio AgentTurnView) */}
      {hasText && !isError && (
        <div className="studio-assistant-answer">
          <ChatText
            text={displayText}
            streaming={live}
            citations={message.citations}
            citationStyle="numeric"
            onClickCitation={handleInlineCitation}
          />
        </div>
      )}

      {/* Compact provenance pills for citations carrying exact page / sheet locators */}
      {!live && !isError && locatedCitations.length > 0 && (
        <div
          className="wk-chat-provenance"
          role="group"
          aria-label={t('定位出处', 'Cited locations')}
        >
          {locatedCitations.map((c, idx) => {
            const loc = c.locator!.trim();
            const fullLabel = `${c.label} · ${loc}`;
            return (
              <button
                key={`${c.kind}-${c.sourceId ?? c.slug ?? c.qaId ?? c.conflictId ?? c.label}-${loc}-${idx}`}
                type="button"
                className={`wk-cite-loc-pill wk-cite-loc-pill--${c.kind}`}
                title={c.snippet ? `${fullLabel}\n${c.snippet}` : fullLabel}
                onClick={() => onNavigateCitation(c)}
              >
                <RiFileTextLine size={11} className="wk-cite-loc-pill__ico" aria-hidden="true" />
                <span className="wk-cite-loc-pill__label">{c.label}</span>
                <span className="wk-cite-loc-pill__sep" aria-hidden="true">·</span>
                <span className="wk-cite-loc-pill__loc">{loc}</span>
              </button>
            );
          })}
        </div>
      )}

      {isStopped && (
        <div className="studio-run-stopped">
          <RiStopCircleLine size={13} />
          <span>{tr('已停止生成')}</span>
          {onRegenerate && !running && (
            <>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                className="studio-run-stopped__regen"
                onClick={onRegenerate}
              >
                {tr('重新生成')}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
});
