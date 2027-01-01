import { displayLayoutIssue } from '../../../electron/studio-locale';
// Right workbench Tab 2 ("版式·历史"): current slide layout switcher, live overflow check,
// and unified revision history (powered by shared LayoutSwitcherGrid & RevisionTimeline).
import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiErrorWarningLine,
  RiImage2Line,
  RiMagicLine,
  RiShieldCheckLine,
} from '@remixicon/react';
import { memo, useCallback, useMemo, useState } from 'react';
import type {
  SlideRevisionMeta,
  SlideRevisionSource,
  StudioSlide,
  StyleCatalog,
} from '../../../electron/types';
import { layoutName } from './layoutNames';
import { LayoutSwitcherGrid } from './LayoutSwitcher';
import type { LiveIssue } from './protocol';
import { RevisionTimeline, type RevisionTimelineItem } from './RevisionTimeline';

function slideSourceLabel(source: SlideRevisionSource): string {
  if (source === 'restore') return tr('快照');
  if (source === 'agent' || source === 'ai') return 'AI';
  return tr('手动');
}

const SlideRevisionPreview = memo(function SlideRevisionPreview({
  projectId,
  slideId,
  revId,
  summary,
}: {
  projectId: string;
  slideId: string;
  revId: string;
  summary?: string;
}) {
  useUiLocale();
  const [loaded, setLoaded] = useState(false);
  const src = useMemo(
    () =>
      `studio://project/${encodeURIComponent(projectId)}/deck/revision.html?slideId=${encodeURIComponent(slideId)}&revId=${encodeURIComponent(revId)}`,
    [projectId, slideId, revId],
  );

  return (
    <div className="studio-rev-slide-preview">
      <div className="studio-rev-slide-thumb">
        {!loaded && <div className="studio-rev-slide-thumb__placeholder">{tr('正在渲染历史画面…')}</div>}
        <iframe
          src={src}
          title={tr('历史版本 16:9 画面预览')}
          className={`studio-rev-slide-thumb__iframe ${loaded ? 'is-loaded' : ''}`}
          sandbox="allow-scripts allow-same-origin"
          loading="lazy"
          tabIndex={-1}
          onLoad={() => setLoaded(true)}
        />
      </div>
      {summary && <div className="studio-rev-slide-summary">{summary}</div>}
    </div>
  );
});

export const SlideInspectorPanel = memo(function SlideInspectorPanel({
  projectId,
  slide,
  slideIndex,
  totalSlides,
  activeCatalog,
  catalogs,
  revisions,
  liveIssues,
  totalCheckIssues,
  hasCheckReport,
  pendingSlotsCount,
  running,
  onSwitchLayout,
  onRestoreRevision,
  onFixLiveOverflow,
  onOpenCheckModal,
  onOpenImagesDrawer,
}: {
  projectId: string;
  slide: StudioSlide | null;
  slideIndex: number;
  totalSlides: number;
  activeCatalog?: StyleCatalog;
  catalogs: StyleCatalog[];
  revisions: SlideRevisionMeta[];
  liveIssues: LiveIssue[];
  totalCheckIssues: number;
  hasCheckReport: boolean;
  pendingSlotsCount: number;
  running: boolean;
  onSwitchLayout(layoutId: string): void;
  onRestoreRevision(revId: string): Promise<void> | void;
  onFixLiveOverflow(): void;
  onOpenCheckModal(): void;
  onOpenImagesDrawer(): void;
}) {
  useUiLocale();
  const revById = useMemo(
    () => new Map(revisions.map((r) => [r.revId, r] as const)),
    [revisions],
  );

  const timelineItems = useMemo<RevisionTimelineItem[]>(() => {
    const currentLayoutId = slide?.layoutId;
    return [...revisions].reverse().map((rev) => {
      const source: SlideRevisionSource = rev.source ?? 'manual';
      const layoutChanged = Boolean(
        currentLayoutId && rev.layoutId && rev.layoutId !== currentLayoutId,
      );
      return {
        id: rev.revId,
        reason: rev.reason,
        source,
        sourceLabel: slideSourceLabel(source),
        createdAt: rev.createdAt,
        metaText: layoutName(rev.layoutId, activeCatalog, catalogs),
        deltaText: layoutChanged ? tr('不同版式') : undefined,
        previewText: rev.summary,
        expandLabel: tr('预览画面'),
        collapseLabel: tr('收起预览'),
      };
    });
  }, [uiLocale(), revisions, slide?.layoutId, activeCatalog, catalogs]);

  const renderExpanded = useCallback(
    (item: RevisionTimelineItem) => {
      if (!slide) return null;
      const meta = revById.get(item.id);
      return (
        <SlideRevisionPreview
          projectId={projectId}
          slideId={slide.id}
          revId={item.id}
          summary={meta?.summary}
        />
      );
    },
    [projectId, slide, revById],
  );

  if (!slide) {
    return (
      <div className="studio-workbench-empty">
        <p className="hint">{tr('生成幻灯片后，可在这里切换当前页版式或恢复历史版本。')}</p>
      </div>
    );
  }

  const currentLayoutLabel = layoutName(slide.layoutId, activeCatalog, catalogs);
  const pageCode = `P${String(slideIndex + 1).padStart(2, '0')}`;
  const slideTitle = slide.title || tr('未命名页面');

  return (
    <div className="studio-inspector">
      {/* Slim Borderless Context Header & Utility Strip */}
      <div className="studio-insp-header">
        <div className="studio-insp-ctx">
          <div
            className="studio-insp-ctx__main"
            title={tr('第 {0} / {1} 页 · {2}', slideIndex + 1, totalSlides, slideTitle)}
          >
            <span className="studio-insp-ctx__num">{pageCode}</span>
            <span className="studio-insp-ctx__sep" aria-hidden="true">
              ·
            </span>
            <span className="studio-insp-ctx__title">{slideTitle}</span>
          </div>
          <div className="studio-insp-ctx__aside">
            {slide.skip && <span className="studio-insp-ctx__status is-muted">{tr('跳过')}</span>}
            {liveIssues.length > 0 && (
              <span className="studio-insp-ctx__status is-warn">
                <span className="studio-insp-ctx__dot" aria-hidden="true" />
                {tr('{0} 处超限', liveIssues.length)}
              </span>
            )}
          </div>
        </div>

        <div className="studio-insp-actions">
          <button
            type="button"
            className={`studio-insp-action ${hasCheckReport && totalCheckIssues > 0 ? 'is-warn' : ''}`}
            onClick={onOpenCheckModal}
          >
            <RiShieldCheckLine size={13} aria-hidden="true" />
            <span>
              {hasCheckReport
                ? totalCheckIssues > 0
                  ? tr('全篇检查 · {0}', totalCheckIssues)
                  : tr('全篇合格')
                : tr('全篇检查')}
            </span>
          </button>
          <button type="button" className="studio-insp-action" onClick={onOpenImagesDrawer}>
            <RiImage2Line size={13} aria-hidden="true" />
            <span>{tr('配图中心')}</span>
            {pendingSlotsCount > 0 && (
              <span className="studio-insp-action__count">{pendingSlotsCount}</span>
            )}
          </button>
        </div>

        {liveIssues.length > 0 && (
          <div className="studio-inspector__issues">
            <div className="studio-inspector__issues-head">
              <span>
                <RiErrorWarningLine size={13} aria-hidden="true" />
                {tr('本页 {0} 处排版超限', liveIssues.length)}
              </span>
              <button
                type="button"
                className="studio-inspector__issues-fix"
                disabled={running}
                onClick={onFixLiveOverflow}
              >
                <RiMagicLine size={12} aria-hidden="true" />
                {tr('AI 收口')}
              </button>
            </div>
            <ul>
              {liveIssues.map((iss, i) => (
                <li key={i}>
                  {displayLayoutIssue(iss.why)}
                  {iss.text ? tr('：“{0}”', iss.text) : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* Compact Flat Layout Switcher Section */}
      <section className="studio-insp-section" aria-label={tr('版式')}>
        <div className="studio-insp-section__head">
          <span className="studio-insp-section__title">{tr('版式')}</span>
          <span className="studio-insp-section__meta" title={currentLayoutLabel}>
            {currentLayoutLabel}
          </span>
        </div>
        <LayoutSwitcherGrid
          catalog={activeCatalog}
          currentLayoutId={slide.layoutId}
          busy={running}
          includeAuto
          showCaption
          onPick={onSwitchLayout}
        />
      </section>

      {/* Unified Flat Per-Slide Revision History Section */}
      <section className="studio-insp-section" aria-label={tr('修改历史')}>
        <div className="studio-insp-section__head">
          <span className="studio-insp-section__title">{tr('修改历史')}</span>
          {revisions.length > 0 && (
            <span className="studio-insp-section__meta">{revisions.length}</span>
          )}
        </div>
        <RevisionTimeline
          resetKey={`slide:${projectId}:${slide.id}`}
          currentMeta={currentLayoutLabel}
          items={timelineItems}
          emptyTitle={tr('暂无页面修改历史')}
          emptyHint={tr('画布改字、切换版式或经助手微调后，旧版本会自动保留在此，点击条目可预览画面并恢复。')}
          scopeFooter={tr('恢复时自动备份当前快照')}
          running={running}
          onRestore={onRestoreRevision}
          renderExpanded={renderExpanded}
        />
      </section>
    </div>
  );
});
