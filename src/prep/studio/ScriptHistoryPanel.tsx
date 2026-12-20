// Unified ScriptRevisionList + Right workbench "讲稿历史" panel (powered by shared RevisionTimeline).
import { RiLoader4Line } from '@remixicon/react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  SlideScriptRevision,
  SlideScriptRevisionMeta,
  SlideScriptRevisionSource,
  StudioSlide,
} from '../../../electron/types';
import { clock, normalizeScriptText, scriptLength } from '../../../electron/pace';
import { api } from '../../api';
import { RevisionTimeline, type RevisionTimelineItem } from './RevisionTimeline';
import { diffText } from './textDiff';

const SCRIPT_SOURCE_LABELS: Record<SlideScriptRevisionSource, string> = {
  manual: '手动',
  ai: 'AI',
  agent: 'AI',
  restore: '快照',
};

export type ScriptRevisionDetailLoader = (
  slideId: string,
  revisionId: string,
) => Promise<SlideScriptRevision | null>;

const ScriptRevisionDetail = memo(function ScriptRevisionDetail({
  slideId,
  revId,
  fallbackPreview,
  currentScript,
  loadRevisionDetail,
}: {
  slideId: string;
  revId: string;
  fallbackPreview: string;
  currentScript: string;
  loadRevisionDetail?: ScriptRevisionDetailLoader;
}) {
  const [detail, setDetail] = useState<SlideScriptRevision | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<'full' | 'diff'>('full');
  const loaderRef = useRef<ScriptRevisionDetailLoader | undefined>(loadRevisionDetail);
  loaderRef.current = loadRevisionDetail;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    setDetail(null);
    const loader =
      loaderRef.current ??
      (typeof api.studioGetScriptRevision === 'function' ? api.studioGetScriptRevision : null);
    if (!loader) {
      setLoading(false);
      return;
    }
    void loader(slideId, revId)
      .then((res) => {
        if (active) setDetail(res);
      })
      .catch((err) => {
        if (active) {
          const raw = err instanceof Error ? err.message : String(err ?? '加载失败');
          setLoadError(raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [slideId, revId]);

  const fullScript = detail ? normalizeScriptText(detail.cards.verbatim?.script || '') : '';
  const normalizedCurrent = useMemo(() => normalizeScriptText(currentScript || ''), [currentScript]);
  const diffSegments = useMemo(
    () => (mode === 'diff' && !loading ? diffText(fullScript, normalizedCurrent) : []),
    [mode, loading, fullScript, normalizedCurrent],
  );

  if (loading) {
    return (
      <div className="studio-rev-detail-box">
        <span className="studio-rev-loading">
          <RiLoader4Line size={12} className="studio-spin" />
          正在加载完整内容…
        </span>
      </div>
    );
  }

  return (
    <div className="studio-rev-script-detail">
      {normalizedCurrent && fullScript && (
        <div className="studio-rev-mode-switch" role="tablist" aria-label="讲稿查看方式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'full'}
            className={mode === 'full' ? 'is-on' : ''}
            onClick={() => setMode('full')}
          >
            完整原文
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'diff'}
            className={mode === 'diff' ? 'is-on' : ''}
            onClick={() => setMode('diff')}
          >
            对比当前
          </button>
        </div>
      )}

      <div className="studio-rev-detail-box">
        {mode === 'diff' && normalizedCurrent && fullScript ? (
          fullScript === normalizedCurrent ? (
            <div className="studio-rev-diff-note">与当前生效讲稿内容一致。</div>
          ) : (
            <>
              <div className="studio-rev-diff-note">
                红字删除线为该历史版内容，绿字为当前生效版新增：
              </div>
              <div className="studio-rev-detail-body studio-rev-diff-body">
                {diffSegments.map((seg, i) =>
                  seg.op === 'delete' ? (
                    <del key={i} className="studio-rev-diff-del">
                      {seg.text}
                    </del>
                  ) : seg.op === 'insert' ? (
                    <ins key={i} className="studio-rev-diff-ins">
                      {seg.text}
                    </ins>
                  ) : (
                    <span key={i}>{seg.text}</span>
                  ),
                )}
              </div>
            </>
          )
        ) : (
          <>
            {detail?.cards.guidance?.headline && (
              <div className="studio-rev-detail-meta">
                <span>定调：</span>
                <strong>{detail.cards.guidance.headline}</strong>
              </div>
            )}
            {loadError && (
              <div className="studio-rev-diff-note" role="alert">
                完整内容加载失败：{loadError}
              </div>
            )}
            <div className="studio-rev-detail-body">
              {fullScript || fallbackPreview || '（空白讲稿）'}
            </div>
            {detail?.cards.guidance?.transition && (
              <div className="studio-rev-detail-transition">
                <span>翻页过渡：</span>
                {detail.cards.guidance.transition}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});

export const ScriptRevisionList = memo(function ScriptRevisionList({
  slideId,
  revisions,
  currentScript = '',
  speechRate = 220,
  running,
  compact = false,
  scopeFooter,
  loadRevisionDetail,
  onRestore,
}: {
  slideId: string;
  revisions: SlideScriptRevisionMeta[];
  currentScript?: string;
  speechRate?: number;
  running: boolean;
  compact?: boolean;
  scopeFooter?: string;
  loadRevisionDetail?: ScriptRevisionDetailLoader;
  onRestore(revId: string): Promise<boolean> | void;
}) {
  void speechRate;
  const currentChars = useMemo(() => scriptLength(currentScript), [currentScript]);

  const items = useMemo<RevisionTimelineItem[]>(() => {
    return [...revisions].reverse().map((rev) => {
      const delta = currentChars > 0 ? rev.scriptChars - currentChars : 0;
      const deltaText = delta !== 0 ? `${delta > 0 ? '+' : ''}${delta} 字` : undefined;
      return {
        id: rev.revId,
        reason: rev.reason,
        source: rev.source ?? 'manual',
        sourceLabel: SCRIPT_SOURCE_LABELS[rev.source ?? 'manual'],
        createdAt: rev.createdAt,
        metaText: `${rev.scriptChars} 字`,
        deltaText,
        previewText: rev.scriptPreview,
        expandLabel: '查看原文 / 对比',
        collapseLabel: '收起',
      };
    });
  }, [revisions, currentChars]);

  const revById = useMemo(
    () => new Map(revisions.map((r) => [r.revId, r] as const)),
    [revisions],
  );

  const renderExpanded = useCallback(
    (item: RevisionTimelineItem) => {
      const meta = revById.get(item.id);
      return (
        <ScriptRevisionDetail
          slideId={slideId}
          revId={item.id}
          fallbackPreview={meta?.scriptPreview ?? ''}
          currentScript={currentScript}
          loadRevisionDetail={loadRevisionDetail}
        />
      );
    },
    [slideId, revById, currentScript, loadRevisionDetail],
  );

  return (
    <RevisionTimeline
      resetKey={`script:${slideId}`}
      currentMeta={currentChars > 0 ? `${currentChars} 字` : '暂无讲稿'}
      items={items}
      emptyTitle="暂无讲稿修改历史"
      emptyHint="手动修改、AI 改稿或让助手调整讲稿后，旧版本会自动保留在此，点击条目可展开对比并恢复。"
      scopeFooter={scopeFooter}
      compact={compact}
      running={running}
      onRestore={onRestore}
      renderExpanded={renderExpanded}
    />
  );
});

export const ScriptHistoryPanel = memo(function ScriptHistoryPanel({
  slide,
  slideIndex,
  totalSlides,
  speechRate,
  revisions,
  running,
  hasTiming = true,
  loadRevisionDetail,
  onRestoreScriptRevision,
}: {
  slide: StudioSlide | null;
  slideIndex: number;
  totalSlides: number;
  speechRate: number;
  revisions: SlideScriptRevisionMeta[];
  running: boolean;
  hasTiming?: boolean;
  loadRevisionDetail?: ScriptRevisionDetailLoader;
  onRestoreScriptRevision(revId: string): Promise<boolean> | void;
}) {
  if (!slide) {
    return (
      <div className="studio-workbench-empty">
        <p className="hint">生成幻灯片后，可在这里查看并恢复每页讲稿的修改历史。</p>
      </div>
    );
  }

  const rawScript = slide.cards?.verbatim?.script ?? '';
  const chars = scriptLength(rawScript);
  const safeRate = Math.max(100, speechRate || 220);
  const estSec = chars > 0 ? Math.round((chars / safeRate) * 60) : 0;
  const budgetSec = slide.budgetSec || 60;
  const isOverBudget = hasTiming && chars > 0 && estSec > budgetSec;
  const pageCode = `P${String(slideIndex + 1).padStart(2, '0')}`;
  const slideTitle = slide.title || '未命名页面';

  return (
    <div className="studio-inspector">
      {/* Slim 1-Line Borderless Context Header */}
      <div className="studio-insp-header">
        <div className="studio-insp-ctx">
          <div
            className="studio-insp-ctx__main"
            title={`第 ${slideIndex + 1} / ${totalSlides} 页 · ${slideTitle}`}
          >
            <span className="studio-insp-ctx__num">{pageCode}</span>
            <span className="studio-insp-ctx__sep" aria-hidden="true">
              ·
            </span>
            <span className="studio-insp-ctx__title">{slideTitle}</span>
          </div>
          <div className="studio-insp-ctx__aside">
            {slide.cardsStale ? (
              <span
                className="studio-insp-ctx__status is-warn"
                title="PPT 画布已修改，讲稿可能与画面不同步"
              >
                <span className="studio-insp-ctx__dot" aria-hidden="true" />
                画布已改
              </span>
            ) : isOverBudget ? (
              <span
                className="studio-insp-ctx__status is-warn"
                title={`预估 ${clock(estSec)}，超出本页预算 ${clock(budgetSec)}`}
              >
                <span className="studio-insp-ctx__dot" aria-hidden="true" />
                超时
              </span>
            ) : chars === 0 ? (
              <span className="studio-insp-ctx__status is-muted">待生成</span>
            ) : null}
            {chars > 0 && (
              <span
                className="studio-insp-ctx__stat"
                title={hasTiming ? `本页预算 ${clock(budgetSec)}` : `约 ${clock(estSec)}`}
              >
                {chars} 字 · {clock(estSec)}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Flat Revision History Section */}
      <section className="studio-insp-section" aria-label="修改历史">
        <div className="studio-insp-section__head">
          <span className="studio-insp-section__title">修改历史</span>
          {revisions.length > 0 && (
            <span className="studio-insp-section__meta">{revisions.length}</span>
          )}
        </div>
        <ScriptRevisionList
          slideId={slide.id}
          revisions={revisions}
          currentScript={rawScript}
          speechRate={safeRate}
          running={running}
          scopeFooter="仅恢复本页讲稿，恢复前自动备份快照"
          loadRevisionDetail={loadRevisionDetail}
          onRestore={onRestoreScriptRevision}
        />
      </section>
    </div>
  );
});
