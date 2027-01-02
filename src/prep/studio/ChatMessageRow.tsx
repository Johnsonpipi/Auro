import { countNoun, tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowGoBackLine,
  RiArrowRightSLine,
  RiCheckLine,
  RiDownload2Line,
  RiEditLine,
  RiFileCopyLine,
  RiFileList3Line,
  RiFileTextLine,
  RiFilmLine,
  RiImage2Line,
  RiImageAddLine,
  RiLoader4Line,
  RiRefreshLine,
  RiSlideshowLine,
  RiSparkling2Line,
} from '@remixicon/react';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { resolveStudioRefTarget } from '../../../electron/studio-ref-target';
import type {
  DeckDeliveryMode,
  StudioChatMessage,
  StudioMessageAttachment,
  StudioTurnUndoMeta,
} from '../../../electron/types';
import { ASSET_KIND_META, resolveSafeAssetUrl } from '../assets/assetUrl';
import { formatMessageTimeDivider, shouldShowTimeDivider } from './agentTimeline';
import { AgentTurnView } from './AgentTurnView';
import './slash-menu.css';

export type ChatStepTarget = 'outline' | 'slides' | 'script';

export interface DeckDeliveryAction {
  label: string;
  kind: 'accent' | 'subtle';
  icon?: 'image' | 'sparkle' | 'arrow' | 'export' | 'loader';
  onClick: () => void;
}

export interface DeckDeliverySecondaryAction {
  label: string;
  onClick: () => void;
}

export interface DeckImagingProgress {
  done: number;
  total: number;
  label?: string;
}

export interface DeckDeliveryPlan {
  nextAction: DeckDeliveryAction | null;
  secondaryAction: DeckDeliverySecondaryAction | null;
  metaSubline: string | null;
  pendingTotal: number;
}

export function resolveDeckDeliveryPlan({
  isLatestDeckReady,
  isIncrementalDelivery,
  slidesCount,
  scriptReadyCount,
  incrementalMissingNums,
  totalMissingCount,
  activeCatalogName,
  deliveryMode,
  imagingProgress,
  pendingAiSlots,
  pendingUserSlots = 0,
  pendingSlotsTotal,
  onGeneratePendingImages,
  onOpenImageCenter,
  onGenerateScripts,
  onSelectStep,
  onExportPptx,
}: {
  isLatestDeckReady: boolean;
  isIncrementalDelivery: boolean;
  slidesCount: number;
  scriptReadyCount: number;
  incrementalMissingNums: readonly number[];
  totalMissingCount: number;
  activeCatalogName?: string;
  deliveryMode?: DeckDeliveryMode;
  imagingProgress?: DeckImagingProgress | null;
  pendingAiSlots: number;
  pendingUserSlots?: number;
  pendingSlotsTotal?: number;
  onGeneratePendingImages(): void;
  onOpenImageCenter?(): void;
  onGenerateScripts(slideNumbers?: number[]): void;
  onSelectStep(step: ChatStepTarget): void;
  onExportPptx?(): void | Promise<void>;
}): DeckDeliveryPlan {
  const safeAi = Math.max(0, pendingAiSlots);
  const safeUser = Math.max(0, pendingUserSlots);
  const pendingTotal = Math.max(pendingSlotsTotal ?? 0, safeAi + safeUser);
  const pendingOther = Math.max(0, pendingTotal - safeAi);
  const pendingPromptlessAi = Math.max(0, pendingOther - safeUser);
  const isHandout = deliveryMode === 'handout';

  if (!isLatestDeckReady) {
    return { nextAction: null, secondaryAction: null, metaSubline: null, pendingTotal };
  }

  if (imagingProgress) {
    const done = Math.max(0, imagingProgress.done);
    const total = Math.max(0, imagingProgress.total);
    const trimmedLabel = imagingProgress.label?.trim();
    return {
      nextAction: {
        label: total > 0 ? tr('正在生成配图 {0} / {1}', done, total) : tr('正在生成配图…'),
        kind: 'accent',
        icon: 'loader',
        onClick: onOpenImageCenter ?? onGeneratePendingImages,
      },
      secondaryAction: null,
      metaSubline: trimmedLabel || (total > 0 ? tr('已完成 {0} / {1} 张', done, total) : tr('正在生成插画并自动裁切…')),
      pendingTotal: Math.max(pendingTotal, total > 0 ? Math.max(1, total - done) : 1),
    };
  }

  let scriptAction: (DeckDeliveryAction & { skipLabel: string }) | null = null;
  if (isIncrementalDelivery) {
    if (scriptReadyCount > 0 && incrementalMissingNums.length > 0) {
      scriptAction = {
        label: tr('补这 {0} 页讲稿', incrementalMissingNums.length),
        skipLabel: tr('跳过，补这 {0} 页讲稿', incrementalMissingNums.length),
        kind: 'accent',
        icon: 'sparkle',
        onClick: () => onGenerateScripts([...incrementalMissingNums]),
      };
    } else if (scriptReadyCount === 0 && slidesCount > 0) {
      scriptAction = {
        label: tr('生成全篇讲稿'),
        skipLabel: tr('跳过，生成全篇讲稿'),
        kind: 'accent',
        icon: 'sparkle',
        onClick: () => onGenerateScripts(),
      };
    }
  } else if (scriptReadyCount === 0 && slidesCount > 0) {
    scriptAction = {
      label: tr('生成全篇讲稿'),
      skipLabel: tr('跳过，生成全篇讲稿'),
      kind: 'accent',
      icon: 'sparkle',
      onClick: () => onGenerateScripts(),
    };
  } else if (totalMissingCount > 0) {
    scriptAction = {
      label: tr('补齐 {0} 页讲稿', totalMissingCount),
      skipLabel: tr('跳过，补齐 {0} 页讲稿', totalMissingCount),
      kind: 'accent',
      icon: 'sparkle',
      onClick: () => onGenerateScripts(),
    };
  } else {
    scriptAction = {
      label: tr('审阅讲稿'),
      skipLabel: tr('审阅讲稿'),
      kind: 'subtle',
      icon: 'arrow',
      onClick: () => onSelectStep('script'),
    };
  }

  const exportAction: (DeckDeliveryAction & { skipLabel: string }) | null = onExportPptx
    ? {
        label: tr('导出 PPTX'),
        skipLabel: tr('跳过，导出 PPTX'),
        kind: 'accent',
        icon: 'export',
        onClick: () => void onExportPptx(),
      }
    : null;

  let handoutNotesAction: DeckDeliverySecondaryAction | null = null;
  if (isHandout) {
    if (isIncrementalDelivery) {
      if (scriptReadyCount > 0 && incrementalMissingNums.length > 0) {
        handoutNotesAction = {
          label: tr('补这 {0} 页批注', incrementalMissingNums.length),
          onClick: () => onGenerateScripts([...incrementalMissingNums]),
        };
      } else if (scriptReadyCount === 0 && slidesCount > 0) {
        handoutNotesAction = {
          label: tr('生成阅读批注'),
          onClick: () => onGenerateScripts(),
        };
      }
    } else if (scriptReadyCount === 0 && slidesCount > 0) {
      handoutNotesAction = {
        label: tr('生成阅读批注'),
        onClick: () => onGenerateScripts(),
      };
    } else if (totalMissingCount > 0) {
      handoutNotesAction = {
        label: tr('补齐 {0} 页批注', totalMissingCount),
        onClick: () => onGenerateScripts(),
      };
    } else {
      handoutNotesAction = {
        label: tr('审阅批注'),
        onClick: () => onSelectStep('script'),
      };
    }
  }

  if (safeAi > 0) {
    const metaSubline =
      pendingOther === 0
        ? tr('{0} 张配图待补', safeAi)
        : safeUser > 0 && pendingPromptlessAi === 0
          ? tr('{0} 张 AI 配图、{1} 张实拍/截图待补', safeAi, safeUser)
          : safeUser > 0
            ? tr('{0} 张配图待补（含 {1} 张实拍/截图）', pendingTotal, safeUser)
            : tr('{0} 张配图待补（其中 {1} 张可一键生成）', pendingTotal, safeAi);
    const secondaryAction: DeckDeliverySecondaryAction | null =
      pendingOther > 0 && onOpenImageCenter
        ? { label: tr('配图中心'), onClick: onOpenImageCenter }
        : isHandout
          ? exportAction
            ? { label: exportAction.skipLabel, onClick: exportAction.onClick }
            : null
          : scriptAction
            ? { label: scriptAction.skipLabel, onClick: scriptAction.onClick }
            : null;
    return {
      nextAction: {
        label: tr('补齐 {0} 张配图', safeAi),
        kind: 'accent',
        icon: 'image',
        onClick: onGeneratePendingImages,
      },
      secondaryAction,
      metaSubline,
      pendingTotal,
    };
  }

  if (pendingTotal > 0) {
    const metaSubline =
      safeUser === pendingTotal
        ? tr('{0} 张实拍/截图待补', safeUser)
        : safeUser > 0
          ? tr('{0} 张配图待补（含 {1} 张实拍/截图）', pendingTotal, safeUser)
          : tr('{0} 张配图待补', pendingTotal);
    const secondaryAction: DeckDeliverySecondaryAction | null = isHandout
      ? exportAction
        ? { label: exportAction.skipLabel, onClick: exportAction.onClick }
        : null
      : scriptAction
        ? { label: scriptAction.skipLabel, onClick: scriptAction.onClick }
        : null;
    return {
      nextAction: {
        label: tr('去配图中心补齐'),
        kind: 'accent',
        icon: 'image',
        onClick: onOpenImageCenter ?? onGeneratePendingImages,
      },
      secondaryAction,
      metaSubline,
      pendingTotal,
    };
  }

  if (isHandout) {
    if (exportAction) {
      return {
        nextAction: {
          label: exportAction.label,
          kind: exportAction.kind,
          icon: exportAction.icon,
          onClick: exportAction.onClick,
        },
        secondaryAction: handoutNotesAction,
        metaSubline: activeCatalogName || null,
        pendingTotal: 0,
      };
    }
    return {
      nextAction: handoutNotesAction
        ? {
            label: handoutNotesAction.label,
            kind: 'subtle',
            icon: 'arrow',
            onClick: handoutNotesAction.onClick,
          }
        : null,
      secondaryAction: null,
      metaSubline: activeCatalogName || null,
      pendingTotal: 0,
    };
  }

  return {
    nextAction: scriptAction
      ? {
          label: scriptAction.label,
          kind: scriptAction.kind,
          icon: scriptAction.icon,
          onClick: scriptAction.onClick,
        }
      : null,
    secondaryAction: null,
    metaSubline: activeCatalogName || null,
    pendingTotal: 0,
  };
}

export function resolveMessageAttachmentThumbUrls(
  att: Pick<StudioMessageAttachment, 'kind' | 'assetRelPath' | 'assetId'>,
  projectId?: string,
): { primarySrc: string | null; fallbackSrc: string | null } {
  const fallbackSrc = att.assetId
    ? resolveSafeAssetUrl(`studio://assets/${att.assetId}/thumb`) || null
    : null;

  let projectSrc: string | null = null;
  if (att.kind === 'image' && att.assetRelPath && projectId) {
    const cleaned = att.assetRelPath.trim().replace(/^\/+/, '');
    const segments: string[] = [];
    let safe = cleaned.length > 0 && !/[\u0000-\u001f\u007f]/.test(cleaned);
    if (safe) {
      for (const seg of cleaned.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..' || seg.includes('\\')) {
          safe = false;
          break;
        }
        segments.push(encodeURIComponent(seg));
      }
    }
    if (safe && segments.length > 0) {
      projectSrc = `studio://project/${encodeURIComponent(projectId)}/deck/${segments.join('/')}`;
    }
  }

  if (projectSrc) {
    return {
      primarySrc: projectSrc,
      fallbackSrc: fallbackSrc && fallbackSrc !== projectSrc ? fallbackSrc : null,
    };
  }
  return { primarySrc: fallbackSrc, fallbackSrc: null };
}

const ChatAttachmentChip = memo(function ChatAttachmentChip({
  att,
  projectId,
}: {
  att: StudioMessageAttachment;
  projectId?: string;
}) {
  useUiLocale();
  const isAsset = Boolean(att.assetId);
  const assetKindLabel = att.assetKind ? ASSET_KIND_META[att.assetKind]?.shortLabel : undefined;
  const { primarySrc, fallbackSrc } = useMemo(
    () => resolveMessageAttachmentThumbUrls(att, projectId),
    [att, projectId],
  );
  const [srcStage, setSrcStage] = useState<'primary' | 'fallback' | 'icon'>(() =>
    primarySrc ? 'primary' : 'icon',
  );

  useEffect(() => {
    setSrcStage(primarySrc ? 'primary' : 'icon');
  }, [primarySrc, fallbackSrc]);

  const activeImgSrc =
    srcStage === 'primary'
      ? primarySrc
      : srcStage === 'fallback'
        ? fallbackSrc
        : null;

  return (
    <span
      className={`studio-user-att-chip studio-user-att-chip--${att.kind}${
        isAsset ? ' studio-user-att-chip--asset' : ''
      }`}
      data-chip-kind={isAsset ? 'asset' : undefined}
      title={
        isAsset
          ? [att.name, assetKindLabel ? tr('资源库 · {0}', assetKindLabel) : tr('资源库素材')]
              .filter(Boolean)
              .join(' · ')
          : att.name
      }
    >
      {activeImgSrc ? (
        <img
          src={activeImgSrc}
          alt={att.name}
          className={`studio-user-att-chip__thumb${
            isAsset ? ' studio-user-att-chip__thumb--asset' : ''
          }`}
          draggable={false}
          onError={() => {
            setSrcStage((cur) => (cur === 'primary' && fallbackSrc ? 'fallback' : 'icon'));
          }}
        />
      ) : att.kind === 'image' ? (
        <RiImage2Line size={13} className="studio-user-att-chip__icon" />
      ) : att.kind === 'video' ? (
        <RiFilmLine size={13} className="studio-user-att-chip__icon" />
      ) : (
        <RiFileTextLine size={13} className="studio-user-att-chip__icon" />
      )}
      <span className="studio-user-att-chip__name">
        {isAsset && <span className="studio-user-att-chip__at">@</span>}
        {att.name}
      </span>
      {isAsset && assetKindLabel && (
        <span className="studio-user-att-chip__kind">{assetKindLabel}</span>
      )}
    </span>
  );
});

export interface ChatMessageRowProps {
  projectId?: string;
  message: StudioChatMessage;
  prevCreatedAt?: string;
  hasSlides: boolean;
  isTemplateProject?: boolean;
  templateVibe?: string;
  running: boolean;
  isLatestAskMessage: boolean;
  isLatestOutlineReady: boolean;
  isCompletedOutlineReady: boolean;
  isLatestDeckReady: boolean;
  isSupersededDeckReady: boolean;
  isFirstDeckReady?: boolean;
  isEditing: boolean;
  isCopied: boolean;
  isLatestAssistant?: boolean;
  undoTurnMeta?: StudioTurnUndoMeta;
  outlineProjectName?: string;
  outlineSlidesCount: number;
  pendingOutlineCount?: number;
  outlineTalkSec: number;
  outlineStyleName: string;
  displayTitle: string;
  slidesCount: number;
  slideIds: readonly string[];
  scriptReadyCount: number;
  missingScriptSlideNumbers: readonly number[];
  activeCatalogName?: string;
  deliveryMode?: DeckDeliveryMode;
  imagingProgress?: DeckImagingProgress | null;
  pendingAiSlots: number;
  pendingUserSlots?: number;
  pendingSlotsTotal?: number;
  onJumpSlide(idx: number): void;
  onAnswerAsk(msgId: string, stepId: string, answer: string, skipped?: boolean): Promise<boolean> | boolean | void;
  onRegenerate(msgId: string): void;
  onUndoTurn?: (msgId: string) => void;
  onCopy(msgId: string, text: string): void;
  onEditUserMessage(m: StudioChatMessage): void;
  onSelectStep(step: ChatStepTarget): void;
  onGenerateDeck(): void;
  onGeneratePendingSlides?: () => void;
  onGenerateScripts(slideNumbers?: number[]): void;
  onGeneratePendingImages(): void;
  onOpenImageCenter?(): void;
  onExportPptx?(): void | Promise<void>;
}

export const ChatMessageRow = memo(function ChatMessageRow({
  projectId,
  message: m,
  prevCreatedAt,
  hasSlides,
  isTemplateProject = false,
  templateVibe,
  running,
  isLatestAskMessage,
  isLatestOutlineReady,
  isCompletedOutlineReady,
  isLatestDeckReady,
  isSupersededDeckReady,
  isFirstDeckReady = false,
  isEditing,
  isCopied,
  isLatestAssistant = false,
  undoTurnMeta,
  outlineProjectName,
  outlineSlidesCount,
  pendingOutlineCount = 0,
  outlineTalkSec,
  outlineStyleName,
  displayTitle,
  slidesCount,
  slideIds,
  scriptReadyCount,
  missingScriptSlideNumbers,
  activeCatalogName,
  deliveryMode,
  imagingProgress,
  pendingAiSlots,
  pendingUserSlots = 0,
  pendingSlotsTotal,
  onJumpSlide,
  onAnswerAsk,
  onRegenerate,
  onUndoTurn,
  onCopy,
  onEditUserMessage,
  onSelectStep,
  onGenerateDeck,
  onGeneratePendingSlides,
  onGenerateScripts,
  onGeneratePendingImages,
  onOpenImageCenter,
  onExportPptx,
}: ChatMessageRowProps) {
  useUiLocale();
  const target = useMemo(
    () => m.refTarget && resolveStudioRefTarget(m.refTarget, slideIds, isTemplateProject),
    [m.refTarget, slideIds, isTemplateProject],
  );
  const timeLabel = useMemo(() => {
    if (!shouldShowTimeDivider(prevCreatedAt, m.createdAt)) return '';
    return formatMessageTimeDivider(m.createdAt);
  }, [prevCreatedAt, m.createdAt]);

  const assistantCopyText = useMemo(() => {
    if (m.role !== 'assistant') return '';
    const steps = m.steps ?? [];
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i];
      if (s.kind === 'text' && s.text.trim()) return s.text.trim();
    }
    return m.text.trim();
  }, [m.role, m.steps, m.text]);

  const handleAnswer = useCallback(
    (stepId: string, ans: string, skipped?: boolean) => onAnswerAsk(m.id, stepId, ans, skipped),
    [onAnswerAsk, m.id],
  );

  const handleRegen = useCallback(() => {
    onRegenerate(m.id);
  }, [onRegenerate, m.id]);

  const handleUndoTurn = useCallback(() => {
    onUndoTurn?.(m.id);
  }, [onUndoTurn, m.id]);

  const isError = !m.streaming && m.runStatus !== 'running' && (m.runStatus === 'error' || m.kind === 'error');
  const isStopped = !m.streaming && m.runStatus === 'stopped';

  return (
    <div data-msg-id={m.id} className="studio-msg-group">
      {timeLabel && (
        <div className="studio-time-divider" aria-label={tr('时间 {0}', timeLabel)}>
          <span>{timeLabel}</span>
        </div>
      )}

      <div
        className={`studio-msg studio-msg--${m.role} ${
          m.streaming ? 'is-streaming' : ''
        } ${m.kind === 'error' || m.runStatus === 'error' ? 'studio-msg--error' : ''}`}
      >
        {m.role === 'assistant' ? (
          <>
            <AgentTurnView
              message={m}
              hasSlides={hasSlides}
              isTemplateProject={isTemplateProject}
              running={running}
              isLatestAskMessage={isLatestAskMessage}
              undoTurnMeta={undoTurnMeta}
              onJumpSlide={onJumpSlide}
              onAnswerAsk={handleAnswer}
              onRetry={handleRegen}
              onRegenerate={isStopped ? handleRegen : undefined}
              onUndoTurn={onUndoTurn ? handleUndoTurn : undefined}
            />

            {isLatestOutlineReady && !isTemplateProject && outlineSlidesCount > 0 && (() => {
              const isIncrementalOutline = hasSlides && pendingOutlineCount > 0;
              return (
                <div className="studio-milestone-card">
                  <button
                    type="button"
                    className="studio-milestone-card__main"
                    onClick={() => onSelectStep('outline')}
                  >
                    <span className="studio-milestone-card__icon" aria-hidden="true">
                      <RiFileList3Line size={14} />
                    </span>
                    <span className="studio-milestone-card__info">
                      <span className="studio-milestone-card__title-row">
                        <strong className="studio-milestone-card__title">
                          {outlineProjectName || displayTitle}
                        </strong>
                        <span className="studio-milestone-card__badge">
                          {isIncrementalOutline ? tr('待生成 {0} 页', pendingOutlineCount) : tr('{0} 页', outlineSlidesCount)}
                        </span>
                      </span>
                      <span className="studio-milestone-card__meta">
                        {isIncrementalOutline
                          ? tr('共 {0} 页 · 原有 {1} 页不变 · {2}', outlineSlidesCount, slidesCount, outlineStyleName)
                          : tr('{0} · 讲演约 {1} 分钟', outlineStyleName, Math.round(outlineTalkSec / 60))}
                      </span>
                    </span>
                    <RiArrowRightSLine
                      size={15}
                      className="studio-milestone-card__chev"
                      aria-hidden="true"
                    />
                  </button>

                  <div className="studio-milestone-card__actions">
                    <button
                      type="button"
                      className="studio-milestone-btn"
                      onClick={() => onSelectStep('outline')}
                    >
                      {tr('审阅大纲')}
                    </button>
                    <button
                      type="button"
                      className="studio-milestone-btn studio-milestone-btn--primary"
                      disabled={running}
                      onClick={isIncrementalOutline && onGeneratePendingSlides ? onGeneratePendingSlides : onGenerateDeck}
                    >
                      <RiSparkling2Line size={13} />
                      <span>
                        {isIncrementalOutline ? tr('仅生成这 {0} 页', pendingOutlineCount) : tr('生成幻灯片')}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })()}

            {isCompletedOutlineReady && !isTemplateProject && (
              <button
                type="button"
                className="studio-milestone-card studio-milestone-card--settled"
                onClick={() => onSelectStep('outline')}
              >
                <span className="studio-delivery-strip__dot" aria-hidden="true" />
                <span className="studio-milestone-card__settled-label">
                  {tr('大纲已就绪 · {0} 页', outlineSlidesCount || slidesCount)}
                </span>
                <span className="studio-milestone-card__settled-cta">
                  {tr('审阅大纲')}
                  <RiArrowRightSLine size={14} />
                </span>
              </button>
            )}

            {(isLatestDeckReady || isSupersededDeckReady) && (() => {
              const explicitScope = m.delivery?.scope;
              const isIncrementalDelivery =
                explicitScope === 'incremental' ||
                (!explicitScope &&
                  (!isFirstDeckReady ||
                    Boolean(
                      undoTurnMeta &&
                        undoTurnMeta.changedSlides > 0 &&
                        undoTurnMeta.changedSlides < slidesCount,
                    )));
              const validSlideNums = m.delivery?.slideIds?.length
                ? m.delivery.slideIds
                    .map((id) => slideIds.indexOf(id) + 1)
                    .filter((n) => n >= 1 && n <= slidesCount)
                    .filter((n, idx, arr) => arr.indexOf(n) === idx)
                    .sort((a, b) => a - b)
                : (m.delivery?.slideNumbers ?? []).filter(
                    (n) => Number.isInteger(n) && n >= 1 && n <= slidesCount,
                  );
              const totalCount = m.delivery?.totalSlides ?? slidesCount;
              const maxChips = 6;
              const visibleChips = validSlideNums.slice(0, maxChips);
              const extraChipCount = Math.max(0, validSlideNums.length - visibleChips.length);

              if (isTemplateProject) {
                return (
                  <div
                    className={`studio-delivery-strip ${isSupersededDeckReady ? 'is-settled' : ''} ${
                      isIncrementalDelivery ? 'is-incremental' : ''
                    }`}
                  >
                    <div className="studio-delivery-strip__main">
                      <span className="studio-delivery-strip__dot" aria-hidden="true" />
                      <span className="studio-delivery-strip__text">
                        {isIncrementalDelivery
                          ? visibleChips.length > 0
                            ? tr('本轮更新 {0} 套版式', validSlideNums.length)
                            : tr('本轮已更新版式 · 共 {0} 套', totalCount)
                          : isLatestDeckReady
                            ? tr('已生成 {0} 套版式', slidesCount)
                            : tr('已完成该版 {0} 套版式生成', totalCount)}
                      </span>
                      {!isIncrementalDelivery && isLatestDeckReady && templateVibe?.trim() && (
                        <span className="studio-delivery-strip__meta">· {templateVibe.trim()}</span>
                      )}
                      {visibleChips.length > 0 && (
                        <span className="studio-delivery-strip__chips">
                          {visibleChips.map((num) => (
                            <button
                              key={num}
                              type="button"
                              className="studio-delivery-chip"
                              title={tr('定位到 P{0}', String(num).padStart(2, '0'))}
                              onClick={() => onJumpSlide(num - 1)}
                            >
                              P{String(num).padStart(2, '0')}
                            </button>
                          ))}
                          {extraChipCount > 0 && (
                            <span className="studio-delivery-chip-more">+{extraChipCount}</span>
                          )}
                        </span>
                      )}
                    </div>
                    {isLatestDeckReady && (
                      <button
                        type="button"
                        className="studio-delivery-cta is-subtle"
                        onClick={() => onSelectStep('outline')}
                      >
                        <span>{tr('设计规范')}</span>
                        <RiArrowRightSLine size={13} />
                      </button>
                    )}
                  </div>
                );
              }

              const missingSet = new Set(missingScriptSlideNumbers);
              const incrementalMissingNums = validSlideNums.filter((n) => missingSet.has(n));
              const totalMissingCount = missingScriptSlideNumbers.length;

              const { nextAction, secondaryAction, metaSubline, pendingTotal } = resolveDeckDeliveryPlan({
                isLatestDeckReady,
                isIncrementalDelivery,
                slidesCount,
                scriptReadyCount,
                incrementalMissingNums,
                totalMissingCount,
                activeCatalogName,
                deliveryMode,
                imagingProgress,
                pendingAiSlots,
                pendingUserSlots,
                pendingSlotsTotal,
                onGeneratePendingImages,
                onOpenImageCenter,
                onGenerateScripts,
                onSelectStep,
                onExportPptx,
              });

              const hasAccentCta = nextAction?.kind === 'accent';

              if (hasAccentCta && nextAction) {
                return (
                  <div
                    className={`studio-delivery-strip has-accent-cta ${
                      isIncrementalDelivery ? 'is-incremental' : ''
                    }`}
                  >
                    <div className="studio-delivery-card__head">
                      <span className="studio-delivery-card__badge" aria-hidden="true">
                        <RiSlideshowLine size={14} />
                      </span>
                      {isIncrementalDelivery ? (
                        <div className="studio-delivery-card__info">
                          <span className="studio-delivery-card__title-row">
                            <span className="studio-delivery-strip__text">
                              {visibleChips.length > 0
                                ? tr('本轮生成 {0} 页', validSlideNums.length)
                                : tr('本轮已更新幻灯片 · 共 {0} 页', totalCount)}
                            </span>
                            <span className="studio-delivery-strip__dot" aria-hidden="true" />
                          </span>
                          {pendingTotal > 0 && metaSubline && (
                            <span className="studio-delivery-strip__meta">{metaSubline}</span>
                          )}
                          {visibleChips.length > 0 && (
                            <span className="studio-delivery-strip__chips">
                              {visibleChips.map((num) => (
                                <button
                                  key={num}
                                  type="button"
                                  className="studio-delivery-chip"
                                  title={tr('定位到 P{0}', String(num).padStart(2, '0'))}
                                  onClick={() => onJumpSlide(num - 1)}
                                >
                                  P{String(num).padStart(2, '0')}
                                </button>
                              ))}
                              {extraChipCount > 0 && (
                                <span className="studio-delivery-chip-more">+{extraChipCount}</span>
                              )}
                            </span>
                          )}
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="studio-delivery-card__summary"
                          onClick={() => onSelectStep('slides')}
                        >
                          <span className="studio-delivery-card__info">
                            <span className="studio-delivery-card__title-row">
                              <span className="studio-delivery-strip__text">
                                {tr('已生成全套 {0} 页', slidesCount)}
                              </span>
                              <span className="studio-delivery-strip__dot" aria-hidden="true" />
                            </span>
                            {metaSubline && (
                              <span className="studio-delivery-strip__meta">{metaSubline}</span>
                            )}
                          </span>
                          <RiArrowRightSLine
                            size={14}
                            className="studio-delivery-card__chev"
                            aria-hidden="true"
                          />
                        </button>
                      )}
                    </div>

                    {secondaryAction ? (
                      <div className="studio-delivery-card__actions">
                        <button
                          type="button"
                          className="studio-delivery-cta is-accent"
                          disabled={running}
                          onClick={nextAction.onClick}
                        >
                          {nextAction.icon === 'image' && <RiImageAddLine size={13.5} />}
                          {nextAction.icon === 'sparkle' && <RiSparkling2Line size={13.5} />}
                          {nextAction.icon === 'export' && <RiDownload2Line size={13.5} />}
                          {nextAction.icon === 'loader' && <RiLoader4Line size={13.5} className="studio-spin" />}
                          <span>{nextAction.label}</span>
                        </button>
                        <button
                          type="button"
                          className="studio-delivery-cta is-secondary"
                          disabled={running}
                          onClick={secondaryAction.onClick}
                        >
                          <span>{secondaryAction.label}</span>
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="studio-delivery-cta is-accent"
                        disabled={running}
                        onClick={nextAction.onClick}
                      >
                        {nextAction.icon === 'image' && <RiImageAddLine size={13.5} />}
                        {nextAction.icon === 'sparkle' && <RiSparkling2Line size={13.5} />}
                        {nextAction.icon === 'export' && <RiDownload2Line size={13.5} />}
                        {nextAction.icon === 'loader' && <RiLoader4Line size={13.5} className="studio-spin" />}
                        <span>{nextAction.label}</span>
                      </button>
                    )}
                  </div>
                );
              }

              return (
                <div
                  className={`studio-delivery-strip ${isSupersededDeckReady ? 'is-settled' : ''} ${
                    isIncrementalDelivery ? 'is-incremental' : ''
                  }`}
                >
                  <div className="studio-delivery-strip__main">
                    <span className="studio-delivery-strip__dot" aria-hidden="true" />
                    {isIncrementalDelivery ? (
                      <>
                        <span className="studio-delivery-strip__text">
                          {visibleChips.length > 0
                            ? tr('本轮生成 {0} 页', validSlideNums.length)
                            : tr('本轮已更新幻灯片 · 共 {0} 页', totalCount)}
                        </span>
                        {visibleChips.length > 0 && (
                          <span className="studio-delivery-strip__chips">
                            {visibleChips.map((num) => (
                              <button
                                key={num}
                                type="button"
                                className="studio-delivery-chip"
                                title={tr('定位到 P{0}', String(num).padStart(2, '0'))}
                                onClick={() => onJumpSlide(num - 1)}
                              >
                                P{String(num).padStart(2, '0')}
                              </button>
                            ))}
                            {extraChipCount > 0 && (
                              <span className="studio-delivery-chip-more">+{extraChipCount}</span>
                            )}
                          </span>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        className="studio-delivery-strip__summary-btn"
                        onClick={() => onSelectStep('slides')}
                      >
                        <span className="studio-delivery-strip__text">
                          {isLatestDeckReady
                            ? tr('已生成全套 {0} 页', slidesCount)
                            : tr('已完成该版全套 {0} 页生成', totalCount)}
                        </span>
                        {metaSubline && (
                          <span className="studio-delivery-strip__meta">· {metaSubline}</span>
                        )}
                      </button>
                    )}
                  </div>

                  {nextAction && (
                    <button
                      type="button"
                      className={`studio-delivery-cta is-${nextAction.kind}`}
                      onClick={nextAction.onClick}
                    >
                      <span>{nextAction.label}</span>
                      {nextAction.icon === 'arrow' && <RiArrowRightSLine size={13} />}
                    </button>
                  )}
                </div>
              );
            })()}

            {!running && !m.streaming && (
              <div className="studio-msg-actions studio-msg-actions--assistant">
                {assistantCopyText && (
                  <button
                    type="button"
                    className={`studio-msg-action-btn ${isCopied ? 'is-copied' : ''}`}
                    onClick={() => onCopy(m.id, assistantCopyText)}
                  >
                    {isCopied ? <RiCheckLine size={12} /> : <RiFileCopyLine size={12} />}
                    <span>{isCopied ? tr('已复制') : tr('复制')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="studio-msg-action-btn"
                  onClick={handleRegen}
                >
                  <RiRefreshLine size={12} />
                  <span>{tr('重新生成')}</span>
                </button>
                {undoTurnMeta && onUndoTurn && (
                  undoTurnMeta.reverted ? (
                    <span
                      className="studio-msg-action-btn is-reverted"
                      title={tr('已撤回本轮 Agent 对页面所做的修改')}
                    >
                      <RiCheckLine size={12} />
                      <span>{tr('已撤回')}</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={`studio-msg-action-btn studio-msg-action-btn--undo ${isLatestAssistant && !isError ? 'is-undo-visible' : ''}`}
                      onClick={handleUndoTurn}
                      title={
                        undoTurnMeta.changedSlides > 0
                          ? tr('一键撤回本轮 Agent 对 {0} {1}所做的改动', undoTurnMeta.changedSlides, countNoun(isTemplateProject ? '个版式' : '页', undoTurnMeta.changedSlides))
                          : tr('一键撤回本轮 Agent 所做的改动')
                      }
                    >
                      <RiArrowGoBackLine size={12} />
                      <span>
                        {tr('撤回修改')}
                        {undoTurnMeta.changedSlides > 1
                          ? ` · ${tr(isTemplateProject ? '{0} 版式' : '{0} 页', undoTurnMeta.changedSlides)}`
                          : ''}
                      </span>
                    </button>
                  )
                )}
              </div>
            )}
          </>
        ) : (
          <>
            <div className={`studio-user-bubble ${isEditing ? 'is-editing' : ''}`}>
              {m.refTarget && (
                <button
                  type="button"
                  className="studio-user-bubble__ref"
                  disabled={!target}
                  title={target ? tr('{0}（点击跳转画布）', target.snippet || target.label) : tr('引用的页面已删除')}
                  onClick={() => target && onJumpSlide(target.slideIndex)}
                >
                  @{target?.label ?? tr('页面已删除')}
                </button>
              )}
              {m.attachments && m.attachments.length > 0 && (
                <div className="studio-user-bubble__attachments">
                  {m.attachments.map((att) => (
                    <ChatAttachmentChip key={att.id} att={att} projectId={projectId} />
                  ))}
                </div>
              )}
              <div className="studio-user-bubble__text">{m.text}</div>
            </div>

            {!running && (
              <div className="studio-msg-actions studio-msg-actions--user">
                <button
                  type="button"
                  className={`studio-msg-action-btn ${isCopied ? 'is-copied' : ''}`}
                  onClick={() => onCopy(m.id, m.text)}
                >
                  {isCopied ? <RiCheckLine size={12} /> : <RiFileCopyLine size={12} />}
                  <span>{isCopied ? tr('已复制') : tr('复制')}</span>
                </button>
                <button
                  type="button"
                  className="studio-msg-action-btn"
                  onClick={() => onEditUserMessage(m)}
                >
                  <RiEditLine size={12} />
                  <span>{tr('修改')}</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});
