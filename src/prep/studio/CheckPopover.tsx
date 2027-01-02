import { displayLayoutIssue } from '../../../electron/studio-locale';
// Studio "/check" popover: 2-tab inspector combining 1920×1080 layout check
// ("版式体检") and Knowledge Base provenance & redline verification ("口径核验").
import { tr, uiLocale } from '../../../electron/i18n';
import {
  RiCheckLine,
  RiDownload2Line,
  RiLayoutMasonryLine,
  RiRefreshLine,
  RiShieldCheckLine,
  RiSlideshowLine,
} from '@remixicon/react';
import { Alert, Button, Space } from 'antd';
import { useState } from 'react';
import type {
  DeckCheckIssue,
  DeckFactCheckItem,
  DeckFactCheckReport,
  StudioState,
} from '../../../electron/types';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  countAttentionFactIssues,
  countUrgentFactIssues,
  FactCheckPanel,
} from './FactCheckPanel';
import type { StudioThemeState } from './studioTheme';

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

export type CheckPopoverTab = 'layout' | 'fact';

export function CheckPopover({
  project,
  busy,
  activeTab,
  onTabChange,
  wikiLinked = false,
  wikiName,
  factReport = null,
  factLoading = false,
  studioTheme,
  onRunCheck,
  onJump,
  onFixSlide,
  onRunFactCheck,
  onJumpFactSlide,
  onResolveConflict,
  onAskFixFactSlide,
  onExportPptx,
  onExportPdf,
}: {
  project: NonNullable<StudioState['project']>;
  busy: boolean;
  activeTab?: CheckPopoverTab;
  onTabChange?: (tab: CheckPopoverTab) => void;
  wikiLinked?: boolean;
  wikiName?: string;
  factReport?: DeckFactCheckReport | null;
  factLoading?: boolean;
  studioTheme?: StudioThemeState;
  onRunCheck(): void;
  onJump(visibleSlideNum: number): void;
  onFixSlide(visibleSlideNum: number, issue: DeckCheckIssue): void;
  onRunFactCheck?: () => void;
  onJumpFactSlide?: (slideIndex: number) => void;
  onResolveConflict?: (
    wikiId: string,
    conflictId: string,
    choice: 'keep' | 'adopt',
  ) => Promise<void>;
  onAskFixFactSlide?: (item: DeckFactCheckItem) => void;
  onExportPptx?: () => void;
  onExportPdf?: () => void;
}) {
  useUiLocale();
  const [internalTab, setInternalTab] = useState<CheckPopoverTab>('layout');
  const currentTab = activeTab ?? internalTab;
  const setTab = onTabChange ?? setInternalTab;

  const report = project.checkReport;
  const allIssues: { kind: 'problem' | 'warning'; item: DeckCheckIssue }[] = [
    ...(report?.problems ?? []).map((item) => ({ kind: 'problem' as const, item })),
    ...(report?.residue ?? []).map((item) => ({ kind: 'problem' as const, item })),
    ...(report?.warnings ?? []).map((item) => ({ kind: 'warning' as const, item })),
  ];

  const urgentFactCount = countUrgentFactIssues(factReport);
  const attentionFactCount = countAttentionFactIssues(factReport);
  const factClean = Boolean(factReport && factReport.summary.total > 0 && attentionFactCount === 0);
  const isTemplate = project.kind === 'template';
  const hasSlides = project.slides.length > 0;

  return (
    <div className="studio-popover studio-popover--wide studio-check-popover">
      {/* 2-Tab Segmented Header (Templates keep layout-only) */}
      {!isTemplate ? (
        <div className="studio-check-tabs-bar">
          <div
            className="studio-check-tabs"
            role="tablist"
            aria-label={t('全篇检查模式', 'Check mode')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === 'layout'}
              className={`studio-check-tab${currentTab === 'layout' ? ' is-active' : ''}`}
              onClick={() => setTab('layout')}
            >
              <RiLayoutMasonryLine size={13} aria-hidden="true" />
              <span>{t('版式体检', 'Layout Check')}</span>
              {allIssues.length > 0 && (
                <span className="studio-check-tab__badge is-warn">{allIssues.length}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === 'fact'}
              className={`studio-check-tab${currentTab === 'fact' ? ' is-active' : ''}`}
              onClick={() => setTab('fact')}
            >
              <RiShieldCheckLine size={13} aria-hidden="true" />
              <span>{t('口径核验', 'Fact Check')}</span>
              {urgentFactCount > 0 ? (
                <span className="studio-check-tab__badge is-warn">{urgentFactCount}</span>
              ) : factClean ? (
                <span className="studio-check-tab__dot is-ok" aria-hidden="true" />
              ) : null}
            </button>
          </div>
        </div>
      ) : null}

      {currentTab === 'layout' || isTemplate ? (
        <>
          <div className="studio-popover__head">
            <strong>{tr('1920×1080 真实版面质检')}</strong>
            <Button
              size="small"
              icon={<RiRefreshLine size={13} />}
              loading={busy}
              disabled={busy}
              onClick={onRunCheck}
            >
              {tr('重新质检')}
            </Button>
          </div>

          {!report ? (
            <p className="hint">
              {tr('点击「重新质检」在隐藏的 1920×1080 浏览器中实测文字溢出、单字孤行与样本文案残留。')}
            </p>
          ) : allIssues.length === 0 ? (
            <Alert
              type="success"
              showIcon
              icon={<RiCheckLine size={15} />}
              title={tr('全篇版面无溢出、无短标题单字孤行、无样本文案残留！')}
            />
          ) : (
            <div className="studio-check-list">
              {allIssues.map(({ kind, item }, i) => (
                <div
                  key={`${item.slide}-${i}`}
                  className={`studio-check-item ${kind === 'problem' ? 'studio-check-item--problem' : ''}`}
                >
                  <div className="studio-check-item__top">
                    <span>
                      {item.slide > 0 ? tr('第 {0} 页', item.slide) : tr('全局')} · {item.label}
                    </span>
                    {item.slide > 0 && (
                      <Space size={4}>
                        <Button size="small" type="link" onClick={() => onJump(item.slide)}>
                          {tr('定位')}
                        </Button>
                        {kind === 'problem' && (
                          <Button
                            size="small"
                            type="primary"
                            ghost
                            disabled={busy}
                            onClick={() => onFixSlide(item.slide, item)}
                          >
                            {tr('AI 收口修复')}
                          </Button>
                        )}
                      </Space>
                    )}
                  </div>
                  <span className="studio-check-item__why">{displayLayoutIssue(item.why)}</span>
                  {item.text && <span className="studio-check-item__text">“{item.text}”</span>}
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <FactCheckPanel
          report={factReport}
          loading={factLoading}
          wikiLinked={wikiLinked}
          wikiName={wikiName}
          disabled={busy}
          studioTheme={studioTheme}
          onRunCheck={() => onRunFactCheck?.()}
          onJumpSlide={onJumpFactSlide}
          onResolveConflict={onResolveConflict}
          onAskFixSlide={onAskFixFactSlide}
        />
      )}

      {/* Calm non-blocking pre-export footer strip */}
      {!isTemplate && hasSlides && (onExportPptx || onExportPdf) && (
        <div className="studio-check-foot">
          <span className="studio-check-foot__hint">
            {currentTab === 'fact' && urgentFactCount > 0
              ? t('核验仅作提醒，不阻塞导出', 'Advisory check — export stays available')
              : t('核对无误后可直接导出', 'Ready to export anytime')}
          </span>
          <div className="studio-check-foot__actions">
            {onExportPptx && (
              <button
                type="button"
                className="studio-check-foot__btn"
                disabled={busy}
                onClick={onExportPptx}
              >
                <RiSlideshowLine size={12} aria-hidden="true" />
                <span>{t('导出 PPTX', 'Export PPTX')}</span>
              </button>
            )}
            {onExportPdf && (
              <button
                type="button"
                className="studio-check-foot__btn"
                disabled={busy}
                onClick={onExportPdf}
              >
                <RiDownload2Line size={12} aria-hidden="true" />
                <span>{t('导出 PDF', 'Export PDF')}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
