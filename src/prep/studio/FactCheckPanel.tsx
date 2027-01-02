import {
  RiArrowDownSLine,
  RiArrowRightUpLine,
  RiArrowUpSLine,
  RiBookMarkedLine,
  RiCheckDoubleLine,
  RiCheckLine,
  RiErrorWarningLine,
  RiFileTextLine,
  RiLoader4Line,
  RiMagicLine,
  RiQuestionLine,
  RiRefreshLine,
  RiShieldCheckLine,
} from '@remixicon/react';
import { App as AntApp, Button, Modal, Tooltip } from 'antd';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { uiLocale } from '../../../electron/i18n';
import type {
  DeckClaimSurface,
  DeckFactCheckItem,
  DeckFactCheckReport,
  FactCheckStatus,
} from '../../../electron/types';
import { api } from '../../api';
import { useUiLocale } from '../../shared/useUiLocale';
import { cleanRpcError } from '../shared/cleanRpcError';
import type { StudioThemeState } from './studioTheme';

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

type FilterKey = 'attention' | 'all' | FactCheckStatus;

const STATUS_SEVERITY: Record<FactCheckStatus, number> = {
  redline_risk: 0,
  conflict: 1,
  mismatch: 2,
  unverified: 3,
  verified: 4,
};

export function countUrgentFactIssues(report: DeckFactCheckReport | null): number {
  if (!report) return 0;
  return (
    report.summary.conflict +
    report.summary.mismatch +
    report.summary.redlineRisk
  );
}

export function countAttentionFactIssues(report: DeckFactCheckReport | null): number {
  if (!report) return 0;
  return (
    report.summary.conflict +
    report.summary.mismatch +
    report.summary.redlineRisk +
    report.summary.unverified
  );
}

export function surfaceLabel(surface: DeckClaimSurface): string {
  switch (surface) {
    case 'chart':
      return t('图表', 'Chart');
    case 'script':
      return t('讲稿', 'Script');
    default:
      return t('幻灯片', 'Slide');
  }
}

export function buildFactCheckFixPrompt(item: DeckFactCheckItem): string {
  const slideNum = item.claim.slideIndex;
  const surface = surfaceLabel(item.claim.surface);
  const claimText = item.claim.text;

  if (item.status === 'mismatch') {
    const sourceLabel = item.evidence
      ? [item.evidence.sourceName || item.evidence.label, item.evidence.locator]
          .filter(Boolean)
          .join(' · ')
      : t('项目知识库', 'project knowledge base');
    const expected = item.expectedValue || item.evidence?.excerpt || '';
    return t(
      `请修正第 ${slideNum} 页${surface}中的数据口径：当前表述为「${claimText}」，但项目知识库（${sourceLabel}）中的准确口径为「${expected}」。请按知识库口径更新本页内容并保持版式整洁。`,
      `Please fix the metric on Slide ${slideNum} (${surface}): current copy states "${claimText}", whereas the project knowledge base (${sourceLabel}) records "${expected}". Update this slide to match the knowledge base while keeping the layout clean.`,
    );
  }

  if (item.status === 'redline_risk') {
    const clause = item.redline?.clause || item.reason;
    return t(
      `请修正第 ${slideNum} 页${surface}触发底线红线的表述：「${claimText}」。红线条款：${clause}。请改写为合规口径，避免越界承诺。`,
      `Please revise Slide ${slideNum} (${surface}) to resolve a redline risk: "${claimText}". Redline clause: ${clause}. Rewrite it to remain compliant without overpromising.`,
    );
  }

  return t(
    `请核对并修正第 ${slideNum} 页${surface}的表述：「${claimText}」（${item.reason}）。`,
    `Please review and fix Slide ${slideNum} (${surface}): "${claimText}" (${item.reason}).`,
  );
}

// ── Raw Source Passage Locator (matches [P12], [Sheet: ...], headings & excerpts) ──

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface LocatedRawPassage {
  lines: string[];
  matchLineIndex: number;
  highlightTerm: string;
}

export function locateRawPassage(
  content: string,
  locator?: string,
  excerpt?: string,
  metricValue?: string,
): LocatedRawPassage {
  const lines = content.split(/\r?\n/);
  if (lines.length === 0) {
    return { lines: [], matchLineIndex: -1, highlightTerm: '' };
  }

  let sectionStart = 0;
  let sectionEnd = lines.length;
  let locatorLineIndex = -1;

  if (locator?.trim()) {
    const loc = locator.trim();
    const pageMatch = loc.match(/^P(\d+)$/i);
    const sheetMatch = loc.match(/^Sheet\s*[:：]\s*(.+)$/i);

    if (pageMatch) {
      const targetRe = new RegExp(`^\\[\\s*P${escapeRegExp(pageMatch[1])}\\s*\\]`, 'i');
      const nextRe = /^\[\s*P\d+\s*\]/i;
      const idx = lines.findIndex((l) => targetRe.test(l.trim()));
      if (idx >= 0) {
        locatorLineIndex = idx;
        sectionStart = idx;
        const nextIdx = lines.findIndex((l, i) => i > idx && nextRe.test(l.trim()));
        sectionEnd = nextIdx >= 0 ? nextIdx : lines.length;
      }
    } else if (sheetMatch) {
      const name = escapeRegExp(sheetMatch[1].trim());
      const targetRe = new RegExp(`^(?:#{1,6}\\s*)?\\[\\s*Sheet\\s*[:：]\\s*${name}\\s*\\]`, 'i');
      const nextRe = /^(?:#{1,6}\s*)?\[\s*Sheet\s*[:：]/i;
      const idx = lines.findIndex((l) => targetRe.test(l.trim()));
      if (idx >= 0) {
        locatorLineIndex = idx;
        sectionStart = idx;
        const nextIdx = lines.findIndex((l, i) => i > idx && nextRe.test(l.trim()));
        sectionEnd = nextIdx >= 0 ? nextIdx : lines.length;
      }
    } else {
      const lowerLoc = loc.toLowerCase();
      const idx = lines.findIndex((l) => l.toLowerCase().includes(lowerLoc));
      if (idx >= 0) {
        locatorLineIndex = idx;
        sectionStart = idx;
      }
    }
  }

  // Extract clean search needles from excerpt + metricValue (strip citation brackets)
  const cleanExcerpt = (excerpt || '')
    .replace(/\[(?:来源|Source)\s*[:：][^\]]*\]/gi, '')
    .replace(/\*\*/g, '')
    .trim();

  const candidateTerms: string[] = [];
  if (metricValue?.trim()) {
    candidateTerms.push(metricValue.trim());
    const bareNum = metricValue.trim().replace(/\s+/g, '');
    if (bareNum !== metricValue.trim()) candidateTerms.push(bareNum);
  }
  if (cleanExcerpt.length >= 6) {
    // Split on pipes or colons to isolate table cell / key phrase fragments
    const parts = cleanExcerpt
      .split(/[|｜；;。\n]+/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 4);
    if (cleanExcerpt.length <= 42) candidateTerms.push(cleanExcerpt);
    else candidateTerms.push(cleanExcerpt.slice(0, 28));
    for (const p of parts.slice(0, 4)) {
      if (p.length <= 36) candidateTerms.push(p);
      else candidateTerms.push(p.slice(0, 24));
    }
  }

  const dedupedTerms = Array.from(new Set(candidateTerms.filter(Boolean)));

  const searchRange = (start: number, end: number): { lineIdx: number; term: string } => {
    let bestIdx = -1;
    let bestScore = 0;
    let bestTerm = '';

    for (let i = start; i < end; i++) {
      const lowerLine = lines[i].toLowerCase();
      if (!lowerLine.trim()) continue;
      let score = 0;
      let hitTerm = '';
      for (const term of dedupedTerms) {
        if (lowerLine.includes(term.toLowerCase())) {
          const weight = term === metricValue?.trim() ? 4 : Math.min(3, Math.max(1, term.length / 8));
          score += weight;
          if (!hitTerm || term.length > hitTerm.length) hitTerm = term;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
        bestTerm = hitTerm;
      }
    }
    return { lineIdx: bestIdx, term: bestTerm };
  };

  let hit = searchRange(sectionStart, sectionEnd);
  if (hit.lineIdx < 0 && (sectionStart > 0 || sectionEnd < lines.length)) {
    hit = searchRange(0, lines.length);
  }

  if (hit.lineIdx >= 0) {
    return { lines, matchLineIndex: hit.lineIdx, highlightTerm: hit.term };
  }
  if (locatorLineIndex >= 0) {
    return { lines, matchLineIndex: locatorLineIndex, highlightTerm: locator?.trim() ?? '' };
  }
  return { lines, matchLineIndex: -1, highlightTerm: '' };
}

function renderHighlightedLine(line: string, term: string): ReactNode {
  if (!term) return line || '\u00a0';
  const idx = line.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) return line || '\u00a0';
  const before = line.slice(0, idx);
  const matched = line.slice(idx, idx + term.length);
  const after = line.slice(idx + term.length);
  return (
    <>
      {before}
      <mark className="fc-raw-mark">{matched}</mark>
      {after}
    </>
  );
}

function formatCheckedTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString(uiLocale() === 'en' ? 'en-US' : 'zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function statusMeta(status: FactCheckStatus): { label: string; cls: string } {
  switch (status) {
    case 'verified':
      return { label: t('已核验', 'Verified'), cls: 'is-verified' };
    case 'conflict':
      return { label: t('口径冲突', 'Conflict'), cls: 'is-conflict' };
    case 'mismatch':
      return { label: t('数值不符', 'Mismatch'), cls: 'is-mismatch' };
    case 'redline_risk':
      return { label: t('红线风险', 'Redline Risk'), cls: 'is-redline' };
    case 'unverified':
      return { label: t('未找到出处', 'Unverified'), cls: 'is-unverified' };
  }
}

function formatSourcePillLabel(item: DeckFactCheckItem): string {
  const ev = item.evidence;
  if (!ev) return '';
  const base = ev.sourceName?.trim() || ev.label?.trim() || '';
  const loc = ev.locator?.trim() || '';
  if (base && loc && !base.includes(loc)) {
    return `${base} · ${loc}`;
  }
  return base || loc;
}

export interface FactCheckPanelProps {
  report: DeckFactCheckReport | null;
  loading: boolean;
  wikiLinked: boolean;
  wikiName?: string;
  disabled?: boolean;
  studioTheme?: StudioThemeState;
  unlinkedAction?: ReactNode;
  onRunCheck: () => void;
  onJumpSlide?: (slideIndex: number) => void;
  onInspectRawSource?: (
    wikiId: string,
    sourceId: string,
    label: string,
    locator?: string,
    excerpt?: string,
  ) => void;
  onResolveConflict?: (
    wikiId: string,
    conflictId: string,
    choice: 'keep' | 'adopt',
  ) => Promise<void>;
  onAskFixSlide?: (item: DeckFactCheckItem) => void;
  canAskFixItem?: (item: DeckFactCheckItem) => boolean;
}

interface RawPreviewModalState {
  wikiId: string;
  sourceId: string;
  name: string;
  locator?: string;
  excerpt?: string;
  metricValue?: string;
  content: string;
}

export const FactCheckPanel = memo(function FactCheckPanel({
  report,
  loading,
  wikiLinked,
  wikiName,
  disabled = false,
  studioTheme,
  unlinkedAction,
  onRunCheck,
  onJumpSlide,
  onInspectRawSource,
  onResolveConflict,
  onAskFixSlide,
  canAskFixItem,
}: FactCheckPanelProps) {
  useUiLocale();
  const { message } = AntApp.useApp();

  const attentionCount = countAttentionFactIssues(report);
  const [filter, setFilter] = useState<FilterKey>(() =>
    attentionCount > 0 ? 'attention' : 'all',
  );
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [resolvingKey, setResolvingKey] = useState<string | null>(null);
  const [loadingRawClaimId, setLoadingRawClaimId] = useState<string | null>(null);
  const [rawModal, setRawModal] = useState<RawPreviewModalState | null>(null);
  const [rawShowAll, setRawShowAll] = useState(false);

  const mountedRef = useRef(true);
  const rawReqSeqRef = useRef(0);
  const ledgerSourceMapRef = useRef<{ cacheKey: string; byName: Map<string, string> } | null>(null);
  const matchedLineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      rawReqSeqRef.current += 1;
    };
  }, []);

  // Reset filter & transient raw modal when a new check report lands or wiki changes
  const reportStamp = report ? `${report.wikiId}:${report.checkedAt}` : '';
  useEffect(() => {
    if (!report) return;
    const nextAttention = countAttentionFactIssues(report);
    setFilter(nextAttention > 0 ? 'attention' : 'all');
  }, [reportStamp]);

  useEffect(() => {
    rawReqSeqRef.current += 1;
    setRawModal(null);
    setLoadingRawClaimId(null);
    setExpandedIds(new Set());
  }, [report?.wikiId]);

  // Smoothly scroll highlighted passage into center view when raw preview modal opens
  const locatedRaw = useMemo(() => {
    if (!rawModal) return null;
    return locateRawPassage(
      rawModal.content,
      rawModal.locator,
      rawModal.excerpt,
      rawModal.metricValue,
    );
  }, [rawModal]);

  useEffect(() => {
    if (!rawModal || !locatedRaw || locatedRaw.matchLineIndex < 0) return;
    const timer = setTimeout(() => {
      matchedLineRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
    return () => clearTimeout(timer);
  }, [rawModal, locatedRaw]);

  const toggleExpand = useCallback((claimId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(claimId)) next.delete(claimId);
      else next.add(claimId);
      return next;
    });
  }, []);

  const resolveRawSourceId = useCallback(
    async (wikiId: string, item: DeckFactCheckItem): Promise<string | null> => {
      const ev = item.evidence;
      if (!ev) return null;
      if (ev.kind === 'raw' && ev.id) return ev.id;
      const targetName = ev.sourceName?.trim().toLowerCase();
      if (!targetName) return null;

      const cacheKey = `${wikiId}:${report?.checkedAt ?? ''}`;
      let cache = ledgerSourceMapRef.current;
      if (!cache || cache.cacheKey !== cacheKey) {
        const byName = new Map<string, string>();
        try {
          const ledger = await api.wikiGetFactLedger(wikiId);
          for (const entry of ledger?.entries ?? []) {
            if (entry.sourceId && entry.sourceName) {
              const key = entry.sourceName.trim().toLowerCase();
              if (!byName.has(key)) byName.set(key, entry.sourceId);
            }
          }
        } catch {
          /* ignore ledger lookup failures */
        }
        cache = { cacheKey, byName };
        ledgerSourceMapRef.current = cache;
      }

      const exact = cache.byName.get(targetName);
      if (exact) return exact;
      for (const [name, sid] of cache.byName.entries()) {
        if (name.includes(targetName) || targetName.includes(name)) return sid;
      }
      return null;
    },
    [report?.checkedAt],
  );

  const handleOpenRawSource = useCallback(
    async (item: DeckFactCheckItem) => {
      if (!report?.wikiId || !item.evidence) return;
      const wikiId = report.wikiId;
      const ev = item.evidence;
      const reqSeq = ++rawReqSeqRef.current;
      setLoadingRawClaimId(item.claim.id);

      try {
        const sourceId = await resolveRawSourceId(wikiId, item);
        if (!mountedRef.current || rawReqSeqRef.current !== reqSeq) return;

        if (!sourceId) {
          // Compiled page or QA without an underlying raw source: expand excerpt inline
          setExpandedIds((prev) => new Set(prev).add(item.claim.id));
          message.info(
            t(
              '该条目源自知识库整理页，已展开原文摘录',
              'This entry comes from a compiled knowledge page; excerpt expanded below.',
            ),
          );
          return;
        }

        if (onInspectRawSource) {
          onInspectRawSource(
            wikiId,
            sourceId,
            ev.sourceName || ev.label,
            ev.locator,
            ev.excerpt,
          );
          return;
        }

        const raw = await api.wikiReadRaw(wikiId, sourceId);
        if (!mountedRef.current || rawReqSeqRef.current !== reqSeq) return;
        if (!raw || !raw.content.trim()) {
          message.warning(t('原始文档内容为空或已移除', 'Raw document is empty or no longer available.'));
          return;
        }

        setRawShowAll(false);
        setRawModal({
          wikiId,
          sourceId,
          name: raw.name || ev.sourceName || ev.label,
          locator: ev.locator,
          excerpt: ev.excerpt,
          metricValue: item.claim.metricValue,
          content: raw.content,
        });
      } catch (err) {
        if (mountedRef.current && rawReqSeqRef.current === reqSeq) {
          message.error(cleanRpcError(err));
        }
      } finally {
        if (mountedRef.current && rawReqSeqRef.current === reqSeq) {
          setLoadingRawClaimId(null);
        }
      }
    },
    [report?.wikiId, resolveRawSourceId, onInspectRawSource, message],
  );

  const handleConflictAction = useCallback(
    async (conflictId: string, choice: 'keep' | 'adopt') => {
      if (!report?.wikiId || resolvingKey) return;
      const busyKey = `${conflictId}:${choice}`;
      setResolvingKey(busyKey);
      try {
        if (onResolveConflict) {
          await onResolveConflict(report.wikiId, conflictId, choice);
        } else {
          await api.wikiResolveConflict(report.wikiId, conflictId, choice);
          onRunCheck();
        }
      } catch (err) {
        if (mountedRef.current) message.error(cleanRpcError(err));
      } finally {
        if (mountedRef.current) setResolvingKey(null);
      }
    },
    [report?.wikiId, resolvingKey, onResolveConflict, onRunCheck, message],
  );

  const sortedItems = useMemo(() => {
    if (!report?.items?.length) return [];
    return [...report.items].sort((a, b) => {
      const sevDiff = STATUS_SEVERITY[a.status] - STATUS_SEVERITY[b.status];
      if (sevDiff !== 0) return sevDiff;
      return a.claim.slideIndex - b.claim.slideIndex;
    });
  }, [report?.items]);

  const filteredItems = useMemo(() => {
    if (filter === 'all') return sortedItems;
    if (filter === 'attention') {
      return sortedItems.filter((it) => it.status !== 'verified');
    }
    return sortedItems.filter((it) => it.status === filter);
  }, [sortedItems, filter]);

  const filterPills = useMemo(() => {
    if (!report) return [];
    const s = report.summary;
    const attn = s.conflict + s.mismatch + s.redlineRisk + s.unverified;
    return [
      { key: 'all' as FilterKey, label: t('全部', 'All'), count: s.total, tone: 'neutral' },
      { key: 'attention' as FilterKey, label: t('待关注', 'Needs review'), count: attn, tone: attn > 0 ? 'warn' : 'neutral' },
      { key: 'conflict' as FilterKey, label: t('口径冲突', 'Conflict'), count: s.conflict, tone: s.conflict > 0 ? 'warn' : 'neutral' },
      { key: 'mismatch' as FilterKey, label: t('数值不符', 'Mismatch'), count: s.mismatch, tone: s.mismatch > 0 ? 'error' : 'neutral' },
      { key: 'redline_risk' as FilterKey, label: t('红线风险', 'Redline'), count: s.redlineRisk, tone: s.redlineRisk > 0 ? 'error' : 'neutral' },
      { key: 'unverified' as FilterKey, label: t('未找到出处', 'Unverified'), count: s.unverified, tone: 'neutral' },
      { key: 'verified' as FilterKey, label: t('已核验', 'Verified'), count: s.verified, tone: s.verified > 0 ? 'success' : 'neutral' },
    ];
  }, [report, uiLocale()]);

  // ── 1. Unlinked Project Knowledge Base Empty State ──
  if (!wikiLinked) {
    return (
      <div className="fc-panel">
        <div className="fc-empty">
          <div className="fc-empty__icon" aria-hidden="true">
            <RiBookMarkedLine size={20} />
          </div>
          <h4 className="fc-empty__title">
            {t('绑定项目知识库以启用口径核验', 'Link a Project Knowledge Base')}
          </h4>
          <p className="fc-empty__desc">
            {t(
              '关联项目知识库后，可自动比对幻灯片、图表与讲稿中的数字、口径承诺与底线红线，并点击任意已核验数值一键溯源至原始文档。',
              'Bind a project knowledge base to automatically verify metrics, commitments, and redlines across slides, charts, and speaker scripts—with one-click provenance to raw sources.',
            )}
          </p>
          {unlinkedAction && <div className="fc-empty__actions">{unlinkedAction}</div>}
        </div>
      </div>
    );
  }

  // ── 2. Initial Loading State ──
  if (loading && !report) {
    return (
      <div className="fc-panel">
        <div className="fc-empty">
          <RiLoader4Line size={20} className="studio-spin fc-empty__spin" aria-hidden="true" />
          <p className="fc-empty__desc">
            {t(
              '正在比对幻灯片、图表与讲稿口径…',
              'Verifying slides, charts, and scripts against the knowledge base…',
            )}
          </p>
        </div>
      </div>
    );
  }

  // ── 3. Linked But Not Yet Checked ──
  if (!report) {
    return (
      <div className="fc-panel">
        <div className="fc-empty">
          <div className="fc-empty__icon" aria-hidden="true">
            <RiShieldCheckLine size={20} />
          </div>
          <h4 className="fc-empty__title">
            {wikiName
              ? t(`比对「${wikiName}」知识库口径`, `Fact-check against "${wikiName}"`)
              : t('数字口径与底线红线核验', 'Metrics & Redline Fact-Check')}
          </h4>
          <p className="fc-empty__desc">
            {t(
              '自动扫描全篇幻灯片、图表数据点与讲稿中的关键数字与承诺，标注来源位置、数值偏差、待裁决冲突及红线风险。',
              'Scan slides, chart data points, and scripts for metrics and commitments—surfacing source locators, mismatches, unresolved conflicts, and redline risks.',
            )}
          </p>
          <div className="fc-empty__actions">
            <Button
              size="small"
              type="primary"
              icon={<RiShieldCheckLine size={13} />}
              loading={loading}
              onClick={onRunCheck}
            >
              {t('开始口径核验', 'Run Fact Check')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const checkedTime = formatCheckedTime(report.checkedAt);
  const allVerifiedClean = report.summary.total > 0 && attentionCount === 0;

  return (
    <div className="fc-panel">
      {/* Header Meta + Re-run */}
      <div className="fc-head">
        <div className="fc-head__meta">
          <span className="fc-wiki-chip" title={report.wikiName}>
            <RiBookMarkedLine size={12} aria-hidden="true" />
            <span>{report.wikiName}</span>
          </span>
          {checkedTime && (
            <span className="fc-head__time">
              {t(`核验于 ${checkedTime}`, `Checked ${checkedTime}`)}
            </span>
          )}
        </div>
        <Button
          size="small"
          icon={<RiRefreshLine size={13} />}
          loading={loading}
          disabled={loading}
          onClick={onRunCheck}
        >
          {t('重新核验', 'Re-check')}
        </Button>
      </div>

      {report.llmError && (
        <div className="fc-notice" role="status">
          <RiErrorWarningLine size={13} aria-hidden="true" />
          <span>
            {t(
              '语义复核暂不可用，以下为本地确定性口径核验结果。',
              'Semantic refinement unavailable; showing deterministic verification results.',
            )}
          </span>
        </div>
      )}

      {report.summary.total === 0 ? (
        <div className="fc-empty fc-empty--compact">
          <div className="fc-empty__icon" aria-hidden="true">
            <RiCheckLine size={18} />
          </div>
          <p className="fc-empty__desc">
            {t(
              '当前幻灯片与讲稿中未检测到需要核验的数字指标或口径承诺。',
              'No verifiable metrics or commitment claims were detected in this deck.',
            )}
          </p>
        </div>
      ) : (
        <>
          {/* Summary & Filter Pills */}
          <div className="fc-filters" role="tablist" aria-label={t('按核验状态筛选', 'Filter by status')}>
            {filterPills.map((pill) => {
              const active = filter === pill.key;
              return (
                <button
                  key={pill.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`fc-filter-pill fc-filter-pill--${pill.tone}${active ? ' is-active' : ''}`}
                  onClick={() => setFilter(pill.key)}
                >
                  <span>{pill.label}</span>
                  <span className="fc-filter-pill__count">{pill.count}</span>
                </button>
              );
            })}
          </div>

          {allVerifiedClean && (
            <div className="fc-allclear" role="status">
              <RiCheckDoubleLine size={15} aria-hidden="true" />
              <span>
                {t(
                  `全篇 ${report.summary.verified} 处数据与口径承诺均已核验通过，无冲突或红线风险。`,
                  `All ${report.summary.verified} metrics and commitments are verified with no conflicts or redline risks.`,
                )}
              </span>
            </div>
          )}

          {/* Claim Cards */}
          {filteredItems.length === 0 ? (
            <div className="fc-empty fc-empty--compact">
              <p className="fc-empty__desc">
                {t('当前筛选条件下暂无条目。', 'No claims match this filter.')}
              </p>
            </div>
          ) : (
            <div className="fc-list">
              {filteredItems.map((item) => {
                const sm = statusMeta(item.status);
                const sourceDisplay = formatSourcePillLabel(item);
                const isExpanded = expandedIds.has(item.claim.id);
                const isLoadingRaw = loadingRawClaimId === item.claim.id;
                const canInspectRaw = Boolean(
                  item.evidence &&
                    (item.evidence.kind === 'raw' || item.evidence.sourceName),
                );
                const showFixBtn =
                  Boolean(onAskFixSlide) &&
                  (item.status === 'mismatch' || item.status === 'redline_risk') &&
                  (canAskFixItem ? canAskFixItem(item) : true);

                return (
                  <article key={item.claim.id} className="fc-card">
                    {/* Top Row: Slide badge · Surface pill · Status badge · Metric callout */}
                    <div className="fc-card__top">
                      <div className="fc-card__tags">
                        {onJumpSlide ? (
                          <Tooltip
                            title={
                              item.claim.slideTitle
                                ? t(
                                    `跳转到第 ${item.claim.slideIndex} 页：${item.claim.slideTitle}`,
                                    `Jump to Slide ${item.claim.slideIndex}: ${item.claim.slideTitle}`,
                                  )
                                : t(`跳转到第 ${item.claim.slideIndex} 页`, `Jump to Slide ${item.claim.slideIndex}`)
                            }
                          >
                            <button
                              type="button"
                              className="fc-slide-btn"
                              onClick={() => onJumpSlide(item.claim.slideIndex)}
                            >
                              P{item.claim.slideIndex}
                            </button>
                          </Tooltip>
                        ) : (
                          <span className="fc-slide-btn is-static">P{item.claim.slideIndex}</span>
                        )}

                        <span className="fc-surface-pill">{surfaceLabel(item.claim.surface)}</span>

                        <span className={`fc-status-pill ${sm.cls}`}>
                          <span className="fc-status-pill__dot" aria-hidden="true" />
                          <span>{sm.label}</span>
                        </span>
                      </div>

                      {item.claim.metricValue &&
                        (canInspectRaw && (item.status === 'verified' || item.status === 'mismatch') ? (
                          <Tooltip title={t('点击溯源查看原始文档', 'Click to view original source')}>
                            <button
                              type="button"
                              className="fc-metric-val is-clickable"
                              disabled={isLoadingRaw}
                              onClick={() => void handleOpenRawSource(item)}
                            >
                              {item.claim.metricValue}
                            </button>
                          </Tooltip>
                        ) : (
                          <span className="fc-metric-val" title={item.claim.metricValue}>
                            {item.claim.metricValue}
                          </span>
                        ))}
                    </div>

                    {/* Claim Text */}
                    <p className="fc-claim-text">{item.claim.text}</p>

                    {/* ── Status: Verified ── */}
                    {item.status === 'verified' && item.evidence && (
                      <div className="fc-detail-block">
                        <div className="fc-source-row">
                          <button
                            type="button"
                            className="fc-source-pill"
                            disabled={isLoadingRaw}
                            onClick={() => toggleExpand(item.claim.id)}
                            title={t('点击展开或收起原文摘录', 'Toggle source excerpt')}
                          >
                            <RiFileTextLine size={12} aria-hidden="true" />
                            <span className="fc-source-pill__text">
                              {t('来源：', 'Source: ')}
                              {sourceDisplay || item.evidence.label}
                            </span>
                            {isExpanded ? (
                              <RiArrowUpSLine size={13} aria-hidden="true" />
                            ) : (
                              <RiArrowDownSLine size={13} aria-hidden="true" />
                            )}
                          </button>

                          {canInspectRaw && (
                            <button
                              type="button"
                              className="fc-inline-action"
                              disabled={isLoadingRaw}
                              onClick={() => void handleOpenRawSource(item)}
                            >
                              {isLoadingRaw ? (
                                <RiLoader4Line size={12} className="studio-spin" aria-hidden="true" />
                              ) : (
                                <RiArrowRightUpLine size={12} aria-hidden="true" />
                              )}
                              <span>{t('查看原文', 'View source')}</span>
                            </button>
                          )}
                        </div>

                        {isExpanded && item.evidence.excerpt && (
                          <div className="fc-excerpt">
                            <span className="fc-excerpt__quote">{item.evidence.excerpt}</span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* ── Status: Conflict ── */}
                    {item.status === 'conflict' && item.conflict && (
                      <div className="fc-detail-block fc-detail-block--boxed">
                        <div className="fc-conflict-topic">{item.conflict.conflictTopic}</div>
                        <div className="fc-compare-rows">
                          <div className="fc-compare-row">
                            <span className="fc-compare-k">{t('原口径', 'Existing')}</span>
                            <div className="fc-compare-v">
                              <span>{item.conflict.existingClaim}</span>
                              {item.conflict.existingSource && (
                                <span className="fc-compare-src">{item.conflict.existingSource}</span>
                              )}
                            </div>
                          </div>
                          <div className="fc-compare-row">
                            <span className="fc-compare-k">{t('新口径', 'Incoming')}</span>
                            <div className="fc-compare-v">
                              <span>{item.conflict.incomingClaim}</span>
                              {item.conflict.incomingSource && (
                                <span className="fc-compare-src">{item.conflict.incomingSource}</span>
                              )}
                            </div>
                          </div>
                        </div>

                        {item.conflict.conflictId && (
                          <div className="fc-card-actions">
                            <button
                              type="button"
                              className="fc-action-btn"
                              disabled={disabled || loading || resolvingKey !== null}
                              onClick={() =>
                                void handleConflictAction(item.conflict!.conflictId, 'keep')
                              }
                            >
                              {resolvingKey === `${item.conflict.conflictId}:keep` ? (
                                <RiLoader4Line size={12} className="studio-spin" aria-hidden="true" />
                              ) : (
                                <RiCheckLine size={12} aria-hidden="true" />
                              )}
                              <span>{t('保留原口径', 'Keep existing')}</span>
                            </button>
                            <button
                              type="button"
                              className="fc-action-btn fc-action-btn--primary"
                              disabled={disabled || loading || resolvingKey !== null}
                              onClick={() =>
                                void handleConflictAction(item.conflict!.conflictId, 'adopt')
                              }
                            >
                              {resolvingKey === `${item.conflict.conflictId}:adopt` ? (
                                <RiLoader4Line size={12} className="studio-spin" aria-hidden="true" />
                              ) : (
                                <RiCheckDoubleLine size={12} aria-hidden="true" />
                              )}
                              <span>{t('采纳新口径', 'Adopt incoming')}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* ── Status: Mismatch ── */}
                    {item.status === 'mismatch' && (
                      <div className="fc-detail-block fc-detail-block--boxed">
                        <div className="fc-compare-rows">
                          <div className="fc-compare-row">
                            <span className="fc-compare-k">{t('当前文稿', 'Deck')}</span>
                            <div className="fc-compare-v fc-compare-v--mismatch">
                              {item.claim.metricValue || item.claim.text}
                            </div>
                          </div>
                          {item.expectedValue && (
                            <div className="fc-compare-row">
                              <span className="fc-compare-k">{t('知识库口径', 'KB value')}</span>
                              <div className="fc-compare-v fc-compare-v--expected">
                                {item.expectedValue}
                              </div>
                            </div>
                          )}
                        </div>

                        {item.evidence && (
                          <div className="fc-source-row">
                            <button
                              type="button"
                              className="fc-source-pill"
                              onClick={() => toggleExpand(item.claim.id)}
                            >
                              <RiFileTextLine size={12} aria-hidden="true" />
                              <span className="fc-source-pill__text">
                                {t('依据：', 'Basis: ')}
                                {sourceDisplay || item.evidence.label}
                              </span>
                              {isExpanded ? (
                                <RiArrowUpSLine size={13} aria-hidden="true" />
                              ) : (
                                <RiArrowDownSLine size={13} aria-hidden="true" />
                              )}
                            </button>

                            {canInspectRaw && (
                              <button
                                type="button"
                                className="fc-inline-action"
                                disabled={isLoadingRaw}
                                onClick={() => void handleOpenRawSource(item)}
                              >
                                {isLoadingRaw ? (
                                  <RiLoader4Line size={12} className="studio-spin" aria-hidden="true" />
                                ) : (
                                  <RiArrowRightUpLine size={12} aria-hidden="true" />
                                )}
                                <span>{t('查看原文', 'View source')}</span>
                              </button>
                            )}
                          </div>
                        )}

                        {isExpanded && item.evidence?.excerpt && (
                          <div className="fc-excerpt">
                            <span className="fc-excerpt__quote">{item.evidence.excerpt}</span>
                          </div>
                        )}

                        {showFixBtn && (
                          <div className="fc-card-actions">
                            <button
                              type="button"
                              className="fc-action-btn fc-action-btn--primary"
                              disabled={disabled}
                              onClick={() => onAskFixSlide?.(item)}
                            >
                              <RiMagicLine size={12} aria-hidden="true" />
                              <span>{t('让 Agent 修正本页', 'Fix slide with Agent')}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* ── Status: Redline Risk ── */}
                    {item.status === 'redline_risk' && (
                      <div className="fc-detail-block fc-detail-block--boxed">
                        <div className="fc-redline-label">
                          <RiErrorWarningLine size={12} aria-hidden="true" />
                          <span>
                            {t('底线红线条款', 'Redline policy')}
                            {item.redline?.sourceName ? ` · ${item.redline.sourceName}` : ''}
                            {item.redline?.locator ? ` (${item.redline.locator})` : ''}
                          </span>
                        </div>
                        <div className="fc-redline-clause">
                          {item.redline?.clause || item.reason}
                        </div>
                        {item.redline?.reason && item.redline.reason !== item.redline.clause && (
                          <div className="fc-redline-reason">{item.redline.reason}</div>
                        )}

                        {showFixBtn && (
                          <div className="fc-card-actions">
                            <button
                              type="button"
                              className="fc-action-btn fc-action-btn--primary"
                              disabled={disabled}
                              onClick={() => onAskFixSlide?.(item)}
                            >
                              <RiMagicLine size={12} aria-hidden="true" />
                              <span>{t('让 Agent 修正本页', 'Fix slide with Agent')}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* ── Status: Unverified ── */}
                    {item.status === 'unverified' && (
                      <div className="fc-unverified-hint">
                        <RiQuestionLine size={13} aria-hidden="true" />
                        <span>
                          {t(
                            '知识库中未找到此数字/承诺的依据，请核实是否为新数据或需补充资料',
                            'No evidence found in the knowledge base for this number or commitment. Verify whether this is new data or needs supporting docs.',
                          )}
                        </span>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Built-in Raw Source Evidence Preview Modal */}
      <Modal
        open={Boolean(rawModal)}
        onCancel={() => setRawModal(null)}
        footer={null}
        width={680}
        destroyOnHidden
        zIndex={1040}
      >
        {rawModal && locatedRaw && (
          <div
            className="fc-raw-modal studio-theme-scope studio-theme-portal"
            data-appearance={studioTheme?.appearance}
            data-theme-id={studioTheme?.themeId}
            style={studioTheme?.contrastStyle}
          >
            <div className="fc-raw-modal__head">
              <div className="fc-raw-modal__title-row">
                <RiFileTextLine size={15} aria-hidden="true" />
                <strong className="fc-raw-modal__title" title={rawModal.name}>
                  {rawModal.name}
                </strong>
                {rawModal.locator && (
                  <span className="fc-raw-modal__loc">{rawModal.locator}</span>
                )}
              </div>
              {rawModal.excerpt && (
                <div className="fc-raw-modal__excerpt">
                  <span>{t('定位摘录：', 'Matched excerpt: ')}</span>
                  <span>{rawModal.excerpt}</span>
                </div>
              )}
            </div>

            {(() => {
              const totalLines = locatedRaw.lines.length;
              const isWindowed = !rawShowAll && totalLines > 1200;
              const anchor = locatedRaw.matchLineIndex >= 0 ? locatedRaw.matchLineIndex : 0;
              const startIdx = isWindowed ? Math.max(0, anchor - 200) : 0;
              const endIdx = isWindowed ? Math.min(totalLines, anchor + 300) : totalLines;
              const visibleLines = locatedRaw.lines.slice(startIdx, endIdx);
              return (
                <>
                  {isWindowed && (
                    <div className="fc-raw-window-bar">
                      <span>
                        {t(
                          `已定位至第 ${startIdx + 1}–${endIdx} 行（共 ${totalLines} 行）`,
                          `Showing lines ${startIdx + 1}–${endIdx} of ${totalLines}`,
                        )}
                      </span>
                      <button
                        type="button"
                        className="fc-inline-action"
                        onClick={() => setRawShowAll(true)}
                      >
                        {t('展开全文', 'Show all')}
                      </button>
                    </div>
                  )}
                  <div className="fc-raw-viewer" role="document">
                    {visibleLines.map((line, relIdx) => {
                      const idx = startIdx + relIdx;
                      const isMatch = idx === locatedRaw.matchLineIndex;
                      return (
                        <div
                          key={idx}
                          ref={isMatch ? matchedLineRef : undefined}
                          className={`fc-raw-line${isMatch ? ' is-match' : ''}`}
                        >
                          <span className="fc-raw-line__num">{idx + 1}</span>
                          <span className="fc-raw-line__text">
                            {isMatch
                              ? renderHighlightedLine(line, locatedRaw.highlightTerm)
                              : line || '\u00a0'}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </>
              );
            })()}
          </div>
        )}
      </Modal>
    </div>
  );
});
