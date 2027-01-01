// Shared unified RevisionTimeline used across:
// 1. "页面 · 版式·历史" (SlideInspectorPanel)
// 2. "讲稿 · 讲稿历史" (ScriptHistoryPanel)
// 3. "讲稿卡片 · 历史弹窗" (ScriptStoryboardView)
import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import { RiLoader4Line } from '@remixicon/react';
import { memo, useCallback, useEffect, useState, type ReactNode } from 'react';
import type { SlideRevisionSource } from '../../../electron/types';

export interface RevisionTimelineItem {
  id: string;
  reason: string;
  source?: SlideRevisionSource;
  sourceLabel?: string;
  createdAt: string;
  metaText: string;
  deltaText?: string;
  previewText?: string;
  expandLabel?: string;
  collapseLabel?: string;
}

const DEFAULT_SOURCE_LABELS: Record<SlideRevisionSource, string> = {
  get manual() { return tr('手动'); },
  ai: 'AI',
  agent: 'AI',
  get restore() { return tr('快照'); },
};

export function formatRevisionTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const now = new Date();
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) {
    return dt.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' });
  }
  return dt.toLocaleString(uiLocale(), {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const RevisionTimeline = memo(function RevisionTimeline({
  resetKey,
  currentMeta,
  items,
  emptyTitle,
  emptyHint,
  scopeFooter,
  compact = false,
  running,
  onRestore,
  renderExpanded,
}: {
  /** Reset expanded item when switching slides or projects. */
  resetKey: string;
  currentMeta?: string;
  items: RevisionTimelineItem[];
  emptyTitle: string;
  emptyHint: string;
  scopeFooter?: string;
  compact?: boolean;
  running: boolean;
  onRestore(id: string): Promise<boolean | void> | void;
  renderExpanded?: (item: RevisionTimelineItem) => ReactNode;
}) {
  useUiLocale();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  useEffect(() => {
    setExpandedId(null);
  }, [resetKey]);

  const handleRestore = useCallback(
    async (id: string) => {
      if (running || restoringId) return;
      setRestoringId(id);
      try {
        await onRestore(id);
        setExpandedId(null);
      } finally {
        setRestoringId((cur) => (cur === id ? null : cur));
      }
    },
    [onRestore, restoringId, running],
  );

  if (items.length === 0) {
    return (
      <div className="studio-rev-timeline-wrap">
        <div className="studio-rev-empty">
          <strong>{emptyTitle}</strong>
          <p>{emptyHint}</p>
        </div>
        {scopeFooter && <div className="studio-rev-scope-foot">{scopeFooter}</div>}
      </div>
    );
  }

  return (
    <div className="studio-rev-timeline-wrap">
      <div className={`studio-rev-timeline ${compact ? 'is-compact' : ''}`}>
        {/* Quiet Current Active Indicator */}
        <div className="studio-rev-current">
          <span className="studio-rev-current__dot" aria-hidden="true" />
          <span className="studio-rev-current__label">{tr('当前生效')}</span>
          {currentMeta && (
            <>
              <span className="studio-rev-current__sep" aria-hidden="true">
                ·
              </span>
              <span className="studio-rev-current__meta">{currentMeta}</span>
            </>
          )}
        </div>

        {/* Flat 2-Line Revision Rows */}
        <div className="studio-rev-rows">
          {items.map((item) => {
            const isExpanded = expandedId === item.id;
            const isRestoring = restoringId === item.id;
            const source = item.source ?? 'manual';
            const sourceLabel = item.sourceLabel ?? DEFAULT_SOURCE_LABELS[source];
            const timeLabel = formatRevisionTime(item.createdAt);
            const rowTitle = renderExpanded
              ? isExpanded
                ? tr('{0} · 点击{1}', item.reason, item.collapseLabel ?? tr('收起'))
                : tr('{0} · 点击{1}', item.reason, item.expandLabel ?? tr('查看详情'))
              : item.reason;

            return (
              <div
                key={item.id}
                className={`studio-rev-row ${isExpanded ? 'is-expanded' : ''} ${
                  renderExpanded ? 'is-interactive' : ''
                }`}
              >
                <div className="studio-rev-row__main">
                  {renderExpanded && (
                    <button
                      type="button"
                      className="studio-rev-row__hit"
                      aria-expanded={isExpanded}
                      aria-label={rowTitle}
                      title={rowTitle}
                      onClick={() => setExpandedId((cur) => (cur === item.id ? null : item.id))}
                    />
                  )}
                  <div className="studio-rev-row__line1">
                    <span className="studio-rev-row__title-group">
                      <span className="studio-rev-row__reason">{item.reason}</span>
                      <span className={`studio-rev-row__tag is-${source}`}>{sourceLabel}</span>
                    </span>
                    <button
                      type="button"
                      className="studio-rev-row__restore"
                      aria-label={tr('恢复「{0}」', item.reason)}
                      disabled={running || isRestoring}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRestore(item.id);
                      }}
                    >
                      {isRestoring && (
                        <RiLoader4Line size={11} className="studio-spin" aria-hidden="true" />
                      )}
                      <span>{tr('恢复')}</span>
                    </button>
                  </div>
                  <div className="studio-rev-row__line2">
                    {timeLabel && <span className="studio-rev-row__time">{timeLabel}</span>}
                    {timeLabel && item.metaText && (
                      <span className="studio-rev-row__sep" aria-hidden="true">
                        ·
                      </span>
                    )}
                    {item.metaText && <span className="studio-rev-row__meta">{item.metaText}</span>}
                    {item.deltaText && (
                      <>
                        <span className="studio-rev-row__sep" aria-hidden="true">
                          ·
                        </span>
                        <span className="studio-rev-row__delta">{item.deltaText}</span>
                      </>
                    )}
                  </div>
                </div>

                {isExpanded && renderExpanded && (
                  <div className="studio-rev-row__expanded">{renderExpanded(item)}</div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {scopeFooter && <div className="studio-rev-scope-foot">{scopeFooter}</div>}
    </div>
  );
});
