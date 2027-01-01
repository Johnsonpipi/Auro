import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import { RiCheckLine, RiFileTextLine } from '@remixicon/react';
import { memo, useEffect, useMemo, useState } from 'react';
import type {
  StudioChatMessage,
  StudioOutline,
  StudioProgress,
  StyleCatalog,
} from '../../../electron/types';
import { FlowNumber } from '../shared/FlowNumber';
import { ElapsedClock } from './ElapsedClock';
import './live-prep-aura.css';

export interface LivePrepAuraStageProps {
  running: boolean;
  isTemplateProject: boolean;
  activeShortStatus: string;
  effectiveRunStartMs?: number | null;
  activeCatalog?: StyleCatalog;
  outlineDraft: StudioOutline | null;
  hasTemplateSpec: boolean;
  designSourcesCount: number;
  isGeneratingSlides: boolean;
  progress: StudioProgress | null;
  activeTurn?: StudioChatMessage | null;
  briefFilesCount: number;
  uploadedImagesCount: number;
  uploadedVideosCount: number;
}

export function computeLivePrepPercent(input: {
  liveStepIdx: number;
  elapsedSec: number;
  progress: StudioProgress | null;
  todosDone: number;
  todosTotal: number;
  stepsCount: number;
  outlineSlidesCount: number;
}): number {
  const { liveStepIdx, elapsedSec, progress, todosDone, todosTotal, stepsCount, outlineSlidesCount } = input;
  const todoRatio = todosTotal > 0 ? Math.min(1, todosDone / todosTotal) : 0;

  if (liveStepIdx >= 2) {
    if (progress && progress.total > 0 && (progress.stage === 'slides' || progress.stage === 'checking' || progress.stage === 'repairing')) {
      const ratio = Math.max(0, Math.min(1, progress.done / progress.total));
      return Math.round(68 + ratio * 29);
    }
    const timeEase = 1 - Math.exp(-Math.max(0, elapsedSec) / 45);
    return Math.min(95, Math.round(70 + todoRatio * 14 + timeEase * 14));
  }

  if (liveStepIdx === 1) {
    const outlineBoost = outlineSlidesCount > 0 ? 10 : 0;
    const timeEase = 1 - Math.exp(-Math.max(0, elapsedSec) / 40);
    return Math.min(65, Math.round(35 + outlineBoost + todoRatio * 12 + timeEase * 12));
  }

  const stepBoost = Math.min(10, stepsCount * 2.5);
  const timeEase = 1 - Math.exp(-Math.max(0, elapsedSec) / 36);
  return Math.min(32, Math.max(6, Math.round(6 + stepBoost + todoRatio * 10 + timeEase * 15)));
}

export const LivePrepAuraStage = memo(function LivePrepAuraStage({
  running,
  isTemplateProject,
  activeShortStatus,
  effectiveRunStartMs,
  activeCatalog,
  outlineDraft,
  hasTemplateSpec,
  designSourcesCount,
  isGeneratingSlides,
  progress,
  activeTurn,
  briefFilesCount,
  uploadedImagesCount,
  uploadedVideosCount,
}: LivePrepAuraStageProps) {
  useUiLocale();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const runKey = effectiveRunStartMs ?? 0;
  const [peakState, setPeakState] = useState<{ key: number; pct: number }>({ key: runKey, pct: 6 });

  useEffect(() => {
    if (!running) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, effectiveRunStartMs]);

  const elapsedSec = effectiveRunStartMs ? Math.max(0, (nowMs - effectiveRunStartMs) / 1000) : 0;

  const prepPalette = useMemo(
    () =>
      (activeCatalog?.palette && activeCatalog.palette.length > 0
        ? activeCatalog.palette
        : activeCatalog
          ? [activeCatalog.accentColor, activeCatalog.pageBg]
          : ['#1A56C2', '#FFFFFF']
      ).slice(0, 4),
    [activeCatalog],
  );

  const hasDraftOutline = Boolean(outlineDraft && outlineDraft.slides.length > 0);
  const liveStepIdx = isTemplateProject
    ? hasTemplateSpec
      ? 2
      : 0
    : isGeneratingSlides
      ? 2
      : hasDraftOutline
        ? 1
        : 0;

  const pipelineSteps = useMemo(
    () =>
      isTemplateProject
        ? [
            { num: '01', title: tr('解析设计源') },
            { num: '02', title: tr('提炼规范') },
            { num: '03', title: tr('生成版式') },
          ]
        : [
            { num: '01', title: tr('解析资料') },
            { num: '02', title: tr('规划大纲') },
            { num: '03', title: tr('渲染页面') },
          ],
    [uiLocale(), isTemplateProject],
  );

  const todos = activeTurn?.todos ?? [];
  const todosDone = todos.filter((t) => t.status === 'completed').length;
  const rawPct = computeLivePrepPercent({
    liveStepIdx,
    elapsedSec,
    progress,
    todosDone,
    todosTotal: todos.length,
    stepsCount: activeTurn?.steps?.length ?? 0,
    outlineSlidesCount: outlineDraft?.slides.length ?? 0,
  });

  const displayPct = peakState.key === runKey ? Math.max(rawPct, peakState.pct) : rawPct;

  useEffect(() => {
    setPeakState((prev) => {
      if (prev.key !== runKey) return { key: runKey, pct: rawPct };
      if (rawPct > prev.pct) return { key: runKey, pct: rawPct };
      return prev;
    });
  }, [runKey, rawPct]);

  const stagePillLabel = `${isTemplateProject ? tr('模板提炼') : tr('正在创作')} · ${pipelineSteps[liveStepIdx]?.num ?? '01'}/${String(pipelineSteps.length).padStart(2, '0')}`;

  const liveDetailCaption =
    progress?.label?.trim() ||
    (isTemplateProject
      ? hasTemplateSpec
        ? tr('设计规范已落盘，正在构建全套可复用模板版式…')
        : tr('正在识别设计源文档的色板、排版层级与视觉基因…')
      : isGeneratingSlides
        ? tr('已确认 {0} 页结构，正在逐页渲染 1920×1080 幻灯片与口播讲稿…', outlineDraft?.slides.length ?? 0)
        : hasDraftOutline
          ? tr('已梳理 {0} 页结构化大纲，正在完善细节后供你审阅…', outlineDraft!.slides.length)
          : briefFilesCount > 0
            ? tr('正在研读 {0} 份参考文档，提炼核心论点与整套汇报骨架…', briefFilesCount)
            : tr('正在结合你的汇报目标与听众场景，推敲核心主线与结构大纲…'));

  const attachedSummary = useMemo(() => {
    if (isTemplateProject) {
      return designSourcesCount > 0 ? tr('已关联 {0} 份设计源文档', designSourcesCount) : tr('基于对话描述提炼视觉规范');
    }
    const parts = [
      briefFilesCount > 0 ? tr('{0} 份文档', briefFilesCount) : '',
      uploadedImagesCount > 0 ? tr('{0} 张图', uploadedImagesCount) : '',
      uploadedVideosCount > 0 ? tr('{0} 个视频', uploadedVideosCount) : '',
    ].filter(Boolean);
    return parts.length > 0 ? tr('已关联 {0}', parts.join(' · ')) : tr('基于当前对话需求规划');
  }, [uiLocale(), isTemplateProject, designSourcesCount, briefFilesCount, uploadedImagesCount, uploadedVideosCount]);

  return (
    <div
      className="studio-aura-stage"
      style={
        {
          '--aura-p': `${displayPct}%`,
          '--aura-p-num': String(displayPct),
          '--aura-accent': activeCatalog?.accentColor || '#2563eb',
        } as React.CSSProperties
      }
      role="status"
      aria-live="polite"
    >
      {/* Expanding breathing mesh gradient aura */}
      <div className="studio-aura-stage__bg" aria-hidden="true">
        <div className="studio-aura-stage__orb" />
        <div className="studio-aura-stage__orb-accent" />
      </div>

      {/* Subtle floating header pills */}
      <div className="studio-aura-stage__top">
        <span className="studio-aura-pill">
          <span className="studio-aura-pill__dot" aria-hidden="true" />
          <span className="studio-aura-pill__text">{stagePillLabel}</span>
          <ElapsedClock
            startedAtMs={effectiveRunStartMs ?? null}
            active={running}
            className="studio-aura-pill__clock studio-tabular-clock"
          />
        </span>

        {activeCatalog && (
          <span className="studio-aura-pill">
            <span className="studio-aura-swatches" aria-hidden="true">
              {prepPalette.map((hex, i) => (
                <i key={`${hex}-${i}`} style={{ background: hex }} />
              ))}
            </span>
            <span>{activeCatalog.name}</span>
          </span>
        )}
      </div>

      {/* Center hero: big tabular percentage + dynamic headline + hairline fluid rail */}
      <div className="studio-aura-stage__center">
        <div className="studio-aura-hero">
          <div className="studio-aura-pct" aria-label={tr('当前进度 {0}%', displayPct)}>
            <b><FlowNumber key={runKey} value={displayPct} /></b>
            <span>%</span>
          </div>

          <h3 className="studio-aura-title">{activeShortStatus}</h3>
          <p className="studio-aura-sub">{liveDetailCaption}</p>

          <div className="studio-aura-rail" aria-label={tr('创作进度')}>
            <div
              className="studio-aura-rail__track"
              role="progressbar"
              aria-valuenow={displayPct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="studio-aura-rail__fill" />
            </div>

            <div className="studio-aura-rail__steps">
              {pipelineSteps.map((st, idx) => {
                const state = idx < liveStepIdx ? 'done' : idx === liveStepIdx ? 'active' : 'pending';
                return (
                  <span key={st.num} className={`studio-aura-rail__step is-${state}`}>
                    {state === 'done' ? (
                      <RiCheckLine size={12} className="studio-aura-rail__check" aria-hidden="true" />
                    ) : (
                      <span className="studio-aura-rail__num">{st.num}</span>
                    )}
                    <span>{st.title}</span>
                  </span>
                );
              })}
            </div>
          </div>

          {hasDraftOutline && outlineDraft && (
            <div className="studio-aura-outline-chips" aria-label={tr('已规划页面概览')}>
              {outlineDraft.slides.slice(0, 5).map((s, idx) => (
                <span key={s.id || idx} className="studio-aura-outline-chip" title={s.title}>
                  <em>P{String(idx + 1).padStart(2, '0')}</em>
                  <span>{s.title || tr('待命名页面')}</span>
                </span>
              ))}
              {outlineDraft.slides.length > 5 && (
                <span className="studio-aura-outline-chip studio-aura-outline-chip--more">
                  {tr('+{0} 页', outlineDraft.slides.length - 5)}
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Subtle footer metadata */}
      <div className="studio-aura-stage__bottom">
        <span className="studio-aura-foot-item">
          <RiFileTextLine size={12} aria-hidden="true" />
          <span>{attachedSummary}</span>
        </span>
        <span className="studio-aura-foot-tip">{tr('可在右侧随时补充要求或直接插话')}</span>
      </div>
    </div>
  );
});
