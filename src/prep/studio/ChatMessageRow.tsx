import {
  RiArrowGoBackLine,
  RiArrowRightSLine,
  RiCheckLine,
  RiEditLine,
  RiFileCopyLine,
  RiFileList3Line,
  RiFileTextLine,
  RiFilmLine,
  RiImage2Line,
  RiImageAddLine,
  RiRefreshLine,
  RiSlideshowLine,
  RiSparkling2Line,
} from '@remixicon/react';
import { memo, useCallback, useMemo } from 'react';
import { resolveStudioRefTarget } from '../../../electron/studio-ref-target';
import type { StudioChatMessage, StudioTurnUndoMeta } from '../../../electron/types';
import { formatMessageTimeDivider, shouldShowTimeDivider } from './agentTimeline';
import { AgentTurnView } from './AgentTurnView';

export type ChatStepTarget = 'outline' | 'slides' | 'script';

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
  pendingAiSlots: number;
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
  pendingAiSlots,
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
}: ChatMessageRowProps) {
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
        <div className="studio-time-divider" aria-label={`时间 ${timeLabel}`}>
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
                          {isIncrementalOutline ? `待生成 ${pendingOutlineCount} 页` : `${outlineSlidesCount} 页`}
                        </span>
                      </span>
                      <span className="studio-milestone-card__meta">
                        {isIncrementalOutline
                          ? `共 ${outlineSlidesCount} 页 · 原有 ${slidesCount} 页不变 · ${outlineStyleName}`
                          : `${outlineStyleName} · 讲演约 ${Math.round(outlineTalkSec / 60)} 分钟`}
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
                      审阅大纲
                    </button>
                    <button
                      type="button"
                      className="studio-milestone-btn studio-milestone-btn--primary"
                      disabled={running}
                      onClick={isIncrementalOutline && onGeneratePendingSlides ? onGeneratePendingSlides : onGenerateDeck}
                    >
                      <RiSparkling2Line size={13} />
                      <span>
                        {isIncrementalOutline ? `仅生成这 ${pendingOutlineCount} 页` : '生成幻灯片'}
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
                  大纲已就绪 · {outlineSlidesCount || slidesCount} 页
                </span>
                <span className="studio-milestone-card__settled-cta">
                  审阅大纲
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
                            ? `本轮更新 ${validSlideNums.length} 套版式`
                            : `本轮已更新版式 · 共 ${totalCount} 套`
                          : isLatestDeckReady
                            ? `已生成 ${slidesCount} 套版式`
                            : `已完成该版 ${totalCount} 套版式生成`}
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
                              title={`定位到 P${String(num).padStart(2, '0')}`}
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
                        <span>设计规范</span>
                        <RiArrowRightSLine size={13} />
                      </button>
                    )}
                  </div>
                );
              }

              const missingSet = new Set(missingScriptSlideNumbers);
              const incrementalMissingNums = validSlideNums.filter((n) => missingSet.has(n));
              const totalMissingCount = missingScriptSlideNumbers.length;

              let nextAction:
                | {
                    label: string;
                    kind: 'accent' | 'subtle';
                    icon?: 'image' | 'sparkle' | 'arrow';
                    onClick: () => void;
                  }
                | null = null;

              if (isLatestDeckReady) {
                if (pendingAiSlots > 0) {
                  nextAction = {
                    label: `补齐 ${pendingAiSlots} 张配图`,
                    kind: 'accent',
                    icon: 'image',
                    onClick: onGeneratePendingImages,
                  };
                } else if (isIncrementalDelivery) {
                  if (scriptReadyCount > 0 && incrementalMissingNums.length > 0) {
                    nextAction = {
                      label: `补这 ${incrementalMissingNums.length} 页讲稿`,
                      kind: 'accent',
                      icon: 'sparkle',
                      onClick: () => onGenerateScripts(incrementalMissingNums),
                    };
                  } else if (scriptReadyCount === 0 && slidesCount > 0) {
                    nextAction = {
                      label: '生成全篇讲稿',
                      kind: 'accent',
                      icon: 'sparkle',
                      onClick: () => onGenerateScripts(),
                    };
                  }
                } else if (scriptReadyCount === 0 && slidesCount > 0) {
                  nextAction = {
                    label: '生成全篇讲稿',
                    kind: 'accent',
                    icon: 'sparkle',
                    onClick: () => onGenerateScripts(),
                  };
                } else if (totalMissingCount > 0) {
                  nextAction = {
                    label: `补齐 ${totalMissingCount} 页讲稿`,
                    kind: 'accent',
                    icon: 'sparkle',
                    onClick: () => onGenerateScripts(),
                  };
                } else {
                  nextAction = {
                    label: '审阅讲稿',
                    kind: 'subtle',
                    icon: 'arrow',
                    onClick: () => onSelectStep('script'),
                  };
                }
              }

              const hasAccentCta = nextAction?.kind === 'accent';
              const metaSubline =
                isLatestDeckReady && (pendingAiSlots > 0 || activeCatalogName)
                  ? pendingAiSlots > 0
                    ? `${pendingAiSlots} 张配图待补`
                    : activeCatalogName
                  : null;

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
                                ? `本轮生成 ${validSlideNums.length} 页`
                                : `本轮已更新幻灯片 · 共 ${totalCount} 页`}
                            </span>
                            <span className="studio-delivery-strip__dot" aria-hidden="true" />
                          </span>
                          {visibleChips.length > 0 && (
                            <span className="studio-delivery-strip__chips">
                              {visibleChips.map((num) => (
                                <button
                                  key={num}
                                  type="button"
                                  className="studio-delivery-chip"
                                  title={`定位到 P${String(num).padStart(2, '0')}`}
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
                                已生成全套 {slidesCount} 页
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

                    <button
                      type="button"
                      className="studio-delivery-cta is-accent"
                      disabled={running}
                      onClick={nextAction.onClick}
                    >
                      {nextAction.icon === 'image' && <RiImageAddLine size={13.5} />}
                      {nextAction.icon === 'sparkle' && <RiSparkling2Line size={13.5} />}
                      <span>{nextAction.label}</span>
                    </button>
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
                            ? `本轮生成 ${validSlideNums.length} 页`
                            : `本轮已更新幻灯片 · 共 ${totalCount} 页`}
                        </span>
                        {visibleChips.length > 0 && (
                          <span className="studio-delivery-strip__chips">
                            {visibleChips.map((num) => (
                              <button
                                key={num}
                                type="button"
                                className="studio-delivery-chip"
                                title={`定位到 P${String(num).padStart(2, '0')}`}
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
                            ? `已生成全套 ${slidesCount} 页`
                            : `已完成该版全套 ${totalCount} 页生成`}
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
                    <span>{isCopied ? '已复制' : '复制'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="studio-msg-action-btn"
                  onClick={handleRegen}
                >
                  <RiRefreshLine size={12} />
                  <span>重新生成</span>
                </button>
                {undoTurnMeta && onUndoTurn && (
                  undoTurnMeta.reverted ? (
                    <span
                      className="studio-msg-action-btn is-reverted"
                      title="已撤回本轮 Agent 对页面所做的修改"
                    >
                      <RiCheckLine size={12} />
                      <span>已撤回</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={`studio-msg-action-btn studio-msg-action-btn--undo ${isLatestAssistant && !isError ? 'is-undo-visible' : ''}`}
                      onClick={handleUndoTurn}
                      title={
                        undoTurnMeta.changedSlides > 0
                          ? `一键撤回本轮 Agent 对 ${undoTurnMeta.changedSlides} ${isTemplateProject ? '个版式' : '页'}所做的改动`
                          : '一键撤回本轮 Agent 所做的改动'
                      }
                    >
                      <RiArrowGoBackLine size={12} />
                      <span>
                        撤回修改
                        {undoTurnMeta.changedSlides > 1
                          ? ` · ${undoTurnMeta.changedSlides}${isTemplateProject ? '版' : '页'}`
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
                  title={target ? `${target.snippet || target.label}（点击跳转画布）` : '引用的页面已删除'}
                  onClick={() => target && onJumpSlide(target.slideIndex)}
                >
                  @{target?.label ?? '页面已删除'}
                </button>
              )}
              {m.attachments && m.attachments.length > 0 && (
                <div className="studio-user-bubble__attachments">
                  {m.attachments.map((att) => {
                    const imgSrc =
                      att.kind === 'image' && att.assetRelPath && projectId
                        ? `studio://project/${encodeURIComponent(projectId)}/deck/${att.assetRelPath}`
                        : null;
                    return (
                      <span
                        key={att.id}
                        className={`studio-user-att-chip studio-user-att-chip--${att.kind}`}
                        title={att.name}
                      >
                        {imgSrc ? (
                          <img
                            src={imgSrc}
                            alt={att.name}
                            className="studio-user-att-chip__thumb"
                            draggable={false}
                          />
                        ) : att.kind === 'image' ? (
                          <RiImage2Line size={13} className="studio-user-att-chip__icon" />
                        ) : att.kind === 'video' ? (
                          <RiFilmLine size={13} className="studio-user-att-chip__icon" />
                        ) : (
                          <RiFileTextLine size={13} className="studio-user-att-chip__icon" />
                        )}
                        <span className="studio-user-att-chip__name">{att.name}</span>
                      </span>
                    );
                  })}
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
                  <span>{isCopied ? '已复制' : '复制'}</span>
                </button>
                <button
                  type="button"
                  className="studio-msg-action-btn"
                  onClick={() => onEditUserMessage(m)}
                >
                  <RiEditLine size={12} />
                  <span>修改</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});
