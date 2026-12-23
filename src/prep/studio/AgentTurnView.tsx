import {
  RiArrowDownSLine,
  RiArrowGoBackLine,
  RiArrowRightLine,
  RiArrowRightSLine,
  RiBrainLine,
  RiCameraLensLine,
  RiCheckLine,
  RiEditBoxLine,
  RiErrorWarningLine,
  RiEyeLine,
  RiFileList3Line,
  RiHammerLine,
  RiImageAddLine,
  RiLayoutMasonryLine,
  RiLoader4Line,
  RiPaletteLine,
  RiQuestionLine,
  RiRefreshLine,
  RiShieldCheckLine,
  RiSlideshowLine,
  RiStackLine,
  RiStopCircleLine,
  RiTerminalLine,
} from '@remixicon/react';
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { StudioAgentStep, StudioChatMessage, StudioTurnUndoMeta } from '../../../electron/types';
import {
  deriveActiveRunHeadline,
  formatDuration,
  formatDurationSpaced,
  formatShortClockTime,
  formatTokens,
  partitionAssistantTurn,
  summarizeTurnActions,
  toolPhrase,
  type StudioAskStep,
  type StudioInterjectionStep,
  type StudioTextStep,
  type StudioThinkingStep,
  type StudioToolIconKey,
  type StudioToolStep,
} from './agentTimeline';
import { ChatText } from './ChatText';
import { ElapsedClock } from './ElapsedClock';
import {
  diffText,
  isInlineDiffReadable,
  MAX_INLINE_DIFF_CHARS,
  type DiffSegment,
} from './textDiff';

type RuntimeDisclosure = 'collapsed' | 'summary' | 'detail';

function pad2(n: number): string {
  return String(Math.max(1, n)).padStart(2, '0');
}

export function firstReadableLine(text: string): string {
  if (!text) return '';
  let start = 0;
  const len = text.length;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    const raw = nl === -1 ? text.slice(start) : text.slice(start, nl);
    const trimmed = raw.trim();
    if (trimmed) return trimmed.replace(/^#+\s*/, '');
    if (nl === -1) break;
    start = nl + 1;
  }
  return '';
}

export function latestReadableLine(text: string): string {
  if (!text) return '';
  let end = text.length;
  while (end > 0) {
    const nl = text.lastIndexOf('\n', end - 1);
    const raw = nl === -1 ? text.slice(0, end) : text.slice(nl + 1, end);
    const trimmed = raw.trim();
    if (trimmed) return trimmed.replace(/^#+\s*/, '');
    if (nl === -1) break;
    end = nl;
  }
  return '';
}

function renderSemanticToolIcon(key: StudioToolIconKey, size = 13): ReactNode {
  switch (key) {
    case 'brief':
    case 'read-slide':
    case 'status':
      return <RiEyeLine size={size} />;
    case 'style':
      return <RiPaletteLine size={size} />;
    case 'layout':
      return <RiLayoutMasonryLine size={size} />;
    case 'outline':
      return <RiFileList3Line size={size} />;
    case 'slides':
      return <RiSlideshowLine size={size} />;
    case 'edit-slide':
      return <RiEditBoxLine size={size} />;
    case 'manage-slides':
      return <RiStackLine size={size} />;
    case 'check':
      return <RiShieldCheckLine size={size} />;
    case 'screenshot':
      return <RiCameraLensLine size={size} />;
    case 'image':
      return <RiImageAddLine size={size} />;
    default:
      return <RiTerminalLine size={size} />;
  }
}

function isEditableElement(target: EventTarget | Element | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

const HEX_COLOR_TOKEN_RE = /(#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b)/g;

function renderDiffTextWithSwatches(text: string): ReactNode {
  if (!text.includes('#')) return text;
  const parts = text.split(HEX_COLOR_TOKEN_RE);
  if (parts.length <= 1) return text;
  return parts.map((part, i) => {
    if (i % 2 === 1) {
      return (
        <span key={i} className="studio-diff-color-token">
          <span className="studio-diff-swatch" style={{ backgroundColor: part }} aria-hidden="true" />
          {part}
        </span>
      );
    }
    return part ? <Fragment key={i}>{part}</Fragment> : null;
  });
}

function InlineDiffView({
  before,
  after,
}: {
  before: string;
  after: string;
}) {
  const withinBudget = before.length + after.length <= MAX_INLINE_DIFF_CHARS;
  const spans: DiffSegment[] = useMemo(
    () => (withinBudget ? diffText(before, after) : []),
    [withinBudget, before, after],
  );
  const readable = useMemo(
    () => withinBudget && isInlineDiffReadable(spans, before),
    [withinBudget, spans, before],
  );

  if (readable) {
    return (
      <div className="studio-diff-inline">
        {spans.map((seg, idx) => {
          if (seg.op === 'equal') {
            return <span key={idx}>{renderDiffTextWithSwatches(seg.text)}</span>;
          }
          if (seg.op === 'delete') {
            return (
              <del key={idx} className="studio-diff-inline__del">
                {renderDiffTextWithSwatches(seg.text)}
              </del>
            );
          }
          return (
            <ins key={idx} className="studio-diff-inline__ins">
              {renderDiffTextWithSwatches(seg.text)}
            </ins>
          );
        })}
      </div>
    );
  }

  return (
    <div className="studio-diff-stacked">
      {before && (
        <div className="studio-diff-stacked__block is-del">
          <span className="studio-diff-stacked__tag">原文</span>
          <span className="studio-diff-stacked__text">{renderDiffTextWithSwatches(before)}</span>
        </div>
      )}
      {after && (
        <div className="studio-diff-stacked__block is-ins">
          <span className="studio-diff-stacked__tag">改为</span>
          <span className="studio-diff-stacked__text">{renderDiffTextWithSwatches(after)}</span>
        </div>
      )}
    </div>
  );
}

function formatConveyorSlide(
  prefix: 'P' | 'L',
  slideIndex: number,
  rawLabel?: string,
): { code: string; title: string; fullLabel: string } {
  const code = `${prefix}${pad2(slideIndex + 1)}`;
  const stripped = (rawLabel || '')
    .replace(/^[✓✕]\s*/u, '')
    .replace(/^[PL]\d+\s*(?:\[[^\]]+\]\s*)?(?:[·•\-—]\s*)?/i, '')
    .trim();
  const fullLabel = stripped ? `${code} · ${stripped}` : code;
  return { code, title: stripped, fullLabel };
}

function extractLastCompletedSlide(
  step: StudioToolStep,
): { slideIndex: number; code: string; title: string; fullLabel: string; durationMs?: number } | null {
  const prefix = step.toolName === 'generate_template_layouts_batch' ? 'L' : 'P';
  if (step.completedSlides && step.completedSlides.length > 0) {
    const last = step.completedSlides[step.completedSlides.length - 1];
    return {
      slideIndex: last.slideIndex,
      ...formatConveyorSlide(prefix, last.slideIndex, last.label),
      durationMs: last.durationMs,
    };
  }
  if (step.items && step.items.length > 0) {
    for (let i = step.items.length - 1; i >= 0; i -= 1) {
      const item = step.items[i];
      const m = item.match(/P0?([1-9]\d?)/i);
      if (m) {
        const idx = Math.max(0, Number(m[1]) - 1);
        return {
          slideIndex: idx,
          ...formatConveyorSlide('P', idx, item),
        };
      }
    }
  }
  return null;
}

function extractActiveSlides(
  step: StudioToolStep,
): Array<{ slideIndex: number; code: string; title: string; fullLabel: string; startedAt?: number }> {
  if (!step.activeSlides || step.activeSlides.length === 0) return [];
  const prefix = step.toolName === 'generate_template_layouts_batch' ? 'L' : 'P';
  return step.activeSlides.slice(0, 3).map((as) => ({
    slideIndex: as.slideIndex,
    ...formatConveyorSlide(prefix, as.slideIndex, as.label),
    startedAt: as.startedAt,
  }));
}

function extractNextUpcomingSlide(
  step: StudioToolStep,
): { slideIndex: number; code: string; title: string; fullLabel: string } | null {
  if (!step.upcomingSlides || step.upcomingSlides.length === 0) return null;
  const prefix = step.toolName === 'generate_template_layouts_batch' ? 'L' : 'P';
  const next = step.upcomingSlides[0];
  return {
    slideIndex: next.slideIndex,
    ...formatConveyorSlide(prefix, next.slideIndex, next.label),
  };
}

const ThinkingFeedRow = memo(function ThinkingFeedRow({
  step,
  liveTurn,
}: {
  step: StudioThinkingStep;
  liveTurn: boolean;
}) {
  const isLive = Boolean(liveTurn && !step.done);
  const [open, setOpen] = useState(false);
  const hasText = useMemo(() => /\S/.test(step.text), [step.text]);
  const preview = useMemo(
    () => (hasText ? (isLive ? latestReadableLine(step.text) : firstReadableLine(step.text)) : ''),
    [hasText, isLive, step.text],
  );
  const drawerText = useMemo(() => (open ? step.text.trim() : ''), [open, step.text]);
  if (!hasText) return null;

  const hasLiveStart = isLive && typeof step.startedAt === 'number';
  const finishedMs =
    !isLive &&
    typeof step.startedAt === 'number' &&
    typeof step.finishedAt === 'number' &&
    step.finishedAt >= step.startedAt
      ? step.finishedAt - step.startedAt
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
          {preview || '正在思考…'}
        </span>
        {hasLiveStart && (
          <ElapsedClock
            startedAtMs={step.startedAt!}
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
        <div className="studio-rt-drawer studio-rt-drawer--thought">
          {drawerText}
        </div>
      )}
    </div>
  );
});

function formatErrorToolHeadline(donePhrase: string, recovered: boolean): string {
  const base = donePhrase
    .replace(/^(微调|编排|写入|读取|调整|生成|制作|修订|删除|插入|查阅|提取|检索|精读|审阅)了\s*/u, '$1 ')
    .replace(/\s+/g, ' ')
    .trim();
  return recovered ? `${base}未命中` : `${base}失败`;
}

function summarizeToolError(detail?: string, recovered = false): string {
  if (recovered) return '已自动改用其他方式完成';
  const raw = (detail || '').trim();
  if (!raw) return '';
  if (/未在当前页\s*HTML\s*中找到精确匹配的\s*oldString/i.test(raw)) {
    return '局部代码未命中（点击查看详情）';
  }
  if (/出现\s*\d+\s*次/.test(raw) && /oldString/i.test(raw)) {
    return '局部片段匹配不唯一（点击查看详情）';
  }
  // Strip noisy inline HTML tags from compact inline summary; full text stays inside expandable drawer.
  const cleaned = raw.replace(/<[^>]{1,120}>?/g, '').replace(/\s+/g, ' ').trim();
  return cleaned.length > 48 ? `${cleaned.slice(0, 48)}…` : cleaned;
}

const ToolFeedRow = memo(function ToolFeedRow({
  step,
  hasSlides,
  isTemplateProject = false,
  onJumpSlide,
  recovered = false,
}: {
  step: StudioToolStep;
  hasSlides: boolean;
  isTemplateProject?: boolean;
  onJumpSlide: (idx: number) => void;
  recovered?: boolean;
}) {
  const phrase = toolPhrase(step);
  const isRunning = step.status === 'running';
  const isError = step.status === 'error';
  const isRecoveredError = isError && recovered;
  const hasDiff = Boolean(step.diff && (step.diff.before || step.diff.after));
  const hasItems = Boolean(step.items && step.items.length > 0);
  const hasExtraDetail = Boolean(step.detail && step.detail.trim());
  const expandable = !isRunning && (hasDiff || hasItems || hasExtraDetail);

  const [open, setOpen] = useState(false);
  const canJump = hasSlides && typeof step.slideIndex === 'number' && step.slideIndex >= 0;

  const hasLiveStart = isRunning && typeof step.startedAt === 'number';

  const finishedMs =
    !isRunning &&
    typeof step.startedAt === 'number' &&
    typeof step.finishedAt === 'number' &&
    step.finishedAt >= step.startedAt
      ? step.finishedAt - step.startedAt
      : null;

  const isBatchSlidesRunning =
    isRunning &&
    (step.toolName === 'generate_slides_batch' ||
      step.toolName === 'generate_template_layouts_batch');
  const lastCompleted = useMemo(
    () => (isBatchSlidesRunning ? extractLastCompletedSlide(step) : null),
    [isBatchSlidesRunning, step],
  );
  const activeSlides = useMemo(
    () => (isBatchSlidesRunning ? extractActiveSlides(step) : []),
    [isBatchSlidesRunning, step],
  );
  const nextUpcoming = useMemo(
    () => (isBatchSlidesRunning ? extractNextUpcomingSlide(step) : null),
    [isBatchSlidesRunning, step],
  );
  const batchDoneCount = step.progressDone ?? 0;
  const batchProgressRatio =
    isBatchSlidesRunning &&
    typeof step.progressTotal === 'number' &&
    step.progressTotal > 0 &&
    batchDoneCount > 0
      ? Math.max(0.08, Math.min(1, batchDoneCount / step.progressTotal))
      : null;
  const batchIsStreaming =
    batchProgressRatio !== null &&
    typeof step.progressTotal === 'number' &&
    batchDoneCount < step.progressTotal;

  const labelText = isRunning
    ? phrase.running
    : isError
      ? formatErrorToolHeadline(phrase.done, isRecoveredError)
      : phrase.done;
  const inlineSub = isBatchSlidesRunning || open
    ? ''
    : isError
      ? summarizeToolError(step.detail, isRecoveredError)
      : step.detail?.trim() || '';

  const mainContent = (
    <>
      <span
        className={`studio-rt-row__ico ${
          isRecoveredError ? 'is-recovered' : isError ? 'is-error' : isRunning ? 'is-accent' : ''
        }`}
        aria-hidden="true"
      >
        {isError ? (
          <RiErrorWarningLine size={13} />
        ) : isRunning ? (
          <RiLoader4Line size={13} className="studio-spin" />
        ) : (
          renderSemanticToolIcon(phrase.icon, 13)
        )}
      </span>

      <span
        className={`studio-rt-row__text ${
          isRunning
            ? 'studio-run-shimmer'
            : isRecoveredError
              ? 'is-recovered'
              : isError
                ? 'is-error'
                : ''
        }`}
        title={step.detail?.trim() ? `${labelText} · ${step.detail.trim()}` : labelText}
      >
        {labelText}
        {inlineSub && <span className="studio-rt-row__sub"> · {inlineSub}</span>}
      </span>
    </>
  );

  const slidePrefix = isTemplateProject ? 'L' : 'P';
  const jumpButton = canJump ? (
    <button
      type="button"
      className="studio-slide-jump-pill"
      title={`定位到画布 ${slidePrefix}${pad2(step.slideIndex! + 1)}`}
      onClick={(e) => {
        e.stopPropagation();
        onJumpSlide(step.slideIndex!);
      }}
    >
      {slidePrefix}
      {pad2(step.slideIndex! + 1)}
    </button>
  ) : null;

  const trailingMeta = (
    <>
      {hasLiveStart && (
        <ElapsedClock
          startedAtMs={step.startedAt!}
          active={isRunning}
          as="span"
          className="studio-rt-row__time"
          data-tool-live-elapsed
        />
      )}
      {finishedMs !== null && finishedMs >= 1000 && (
        <span className="studio-rt-row__time">{formatDuration(finishedMs)}</span>
      )}

      {expandable && (
        <span className={`studio-rt-row__chev ${open ? 'is-open' : ''}`} aria-hidden="true">
          <RiArrowRightSLine size={13} />
        </span>
      )}
    </>
  );

  return (
    <div className={`studio-rt-item ${isRunning ? 'is-live' : ''}`}>
      {expandable && canJump ? (
        <div className="studio-rt-row is-interactive">
          <button
            type="button"
            className="studio-rt-row__toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {mainContent}
          </button>
          {jumpButton}
          {trailingMeta}
        </div>
      ) : expandable ? (
        <button
          type="button"
          className="studio-rt-row is-interactive"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {mainContent}
          {trailingMeta}
        </button>
      ) : (
        <div className="studio-rt-row">
          {mainContent}
          {jumpButton}
          {trailingMeta}
        </div>
      )}

      {isBatchSlidesRunning && (
        <div className="studio-batch-slides-live studio-rt-batch-live">
          {(lastCompleted || activeSlides.length > 0 || nextUpcoming) ? (
            <div className="studio-batch-conveyor">
              {lastCompleted && (
                <button
                  key={`prev-${lastCompleted.slideIndex}`}
                  type="button"
                  className="studio-conveyor-row is-prev is-clickable"
                  disabled={!hasSlides}
                  title={`跳转到 ${lastCompleted.fullLabel}`}
                  onClick={() => hasSlides && onJumpSlide(lastCompleted.slideIndex)}
                >
                  <span className="studio-conveyor-row__left">
                    <RiCheckLine size={12} className="studio-conveyor-row__check" />
                    <span className="studio-conveyor-row__txt">{lastCompleted.fullLabel}</span>
                  </span>
                  <span className="studio-conveyor-row__meta">
                    {typeof lastCompleted.durationMs === 'number' && lastCompleted.durationMs >= 1000
                      ? formatDuration(lastCompleted.durationMs)
                      : '已完成'}
                  </span>
                </button>
              )}

              {activeSlides.map((s) => (
                <button
                  key={`now-${s.slideIndex}`}
                  type="button"
                  className="studio-conveyor-row is-now is-clickable"
                  disabled={!hasSlides}
                  title={`正在生成 ${s.fullLabel}`}
                  onClick={() => hasSlides && onJumpSlide(s.slideIndex)}
                >
                  <span className="studio-conveyor-row__left">
                    <RiLoader4Line size={12} className="studio-spin studio-conveyor-row__spin" />
                    <span className="studio-conveyor-row__txt">{s.fullLabel}</span>
                  </span>
                  {typeof s.startedAt === 'number' && (
                    <ElapsedClock
                      startedAtMs={s.startedAt}
                      active={isRunning}
                      as="span"
                      className="studio-conveyor-row__meta is-live"
                    />
                  )}
                </button>
              ))}

              {nextUpcoming && (
                <div
                  key={`next-${nextUpcoming.slideIndex}`}
                  className="studio-conveyor-row is-next"
                  title={`待生成 ${nextUpcoming.fullLabel}`}
                >
                  <span className="studio-conveyor-row__left">
                    <span className="studio-conveyor-row__dot" aria-hidden="true" />
                    <span className="studio-conveyor-row__txt">{nextUpcoming.fullLabel}</span>
                  </span>
                  <span className="studio-conveyor-row__meta">下一张</span>
                </div>
              )}
            </div>
          ) : step.detail?.trim() ? (
            <div className="studio-batch-slides-live__status">{step.detail.trim()}</div>
          ) : null}

          <div
            className={`studio-batch-slides-live__track ${
              batchProgressRatio === null ? 'is-indeterminate' : ''
            }`}
          >
            <div
              className={`studio-batch-slides-live__fill ${batchIsStreaming ? 'is-streaming' : ''}`}
              style={
                batchProgressRatio !== null
                  ? { width: `${Math.round(batchProgressRatio * 100)}%` }
                  : undefined
              }
            />
          </div>
        </div>
      )}

      {isError && !isRecoveredError && !open && step.detail && !inlineSub && (
        <div className="studio-tool-row__error">{step.detail}</div>
      )}

      {open && expandable && (
        <div className="studio-rt-drawer">
          {step.title && <div className="studio-tool-row__raw-title">{step.title}</div>}
          {step.detail && <div className="studio-tool-row__raw-detail">{step.detail}</div>}
          {hasDiff && step.diff && (
            <InlineDiffView before={step.diff.before} after={step.diff.after} />
          )}
          {hasItems && step.items && (
            <ul className="studio-tool-row__items">
              {step.items.map((it, idx) => (
                <li key={`${idx}-${it}`}>{it}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
});

const InterjectionBubble = memo(function InterjectionBubble({
  step,
  liveTurn,
}: {
  step: StudioInterjectionStep;
  liveTurn: boolean;
}) {
  const isQueued = liveTurn && step.status === 'queued';
  return (
    <div className="studio-interjection">
      {step.refTarget && (
        <span className="studio-interjection__ref">@{step.refTarget.label}</span>
      )}
      <div className="studio-interjection__bubble">{step.text}</div>
      <div className="studio-interjection__receipt">
        <RiCheckLine size={11} className="studio-interjection__check" />
        <span>{isQueued ? '已送达 · 当前步骤完成后处理' : '已纳入上下文'}</span>
      </div>
    </div>
  );
});

const SettledAskRow = memo(function SettledAskRow({ step }: { step: StudioAskStep }) {
  const summary = step.skipped
    ? '已跳过确认 · 由 AI 自行判断'
    : step.answered
      ? `已选「${step.answered}」`
      : '';
  return (
    <div className="studio-rt-row is-settled-ask">
      <span className="studio-rt-row__ico" aria-hidden="true">
        <RiQuestionLine size={13} />
      </span>
      <span className="studio-rt-row__text">
        {step.question}
        {summary && <span className="studio-rt-row__sub"> · {summary}</span>}
      </span>
    </div>
  );
});

export const ClarifyHotkeyContext = createContext<boolean>(true);

function hasBlockingOverlayOpen(): boolean {
  if (
    document.querySelector(
      '.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, .ant-popover:not(.ant-popover-hidden)',
    )
  ) {
    return true;
  }
  const popups = document.querySelectorAll(
    '.ant-dropdown:not(.ant-dropdown-hidden), .ant-select-dropdown:not(.ant-select-dropdown-hidden), [role="listbox"]',
  );
  for (let i = 0; i < popups.length; i += 1) {
    if (popups[i].getClientRects().length > 0) return true;
  }
  return false;
}

const ClarifyCard = memo(function ClarifyCard({
  step,
  disabled,
  active = true,
  onAnswer,
}: {
  step: StudioAskStep;
  disabled: boolean;
  active?: boolean;
  onAnswer: (answer: string, skipped?: boolean) => Promise<boolean> | boolean | void;
}) {
  const contextActive = useContext(ClarifyHotkeyContext);
  const isHotkeyActive = active && contextActive;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState('');
  const [optimisticIdx, setOptimisticIdx] = useState<number | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onAnswerRef = useRef(onAnswer);
  onAnswerRef.current = onAnswer;
  const options = useMemo(
    () => (step.options ?? []).filter((opt) => typeof opt === 'string' && opt.trim() && opt.trim() !== '[object Object]'),
    [step.options],
  );

  useEffect(
    () => () => {
      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
    },
    [],
  );

  // 200ms optimistic highlight confirmation before committing answer; reset on send failure so card never locks out
  const pickOption = useCallback(
    (idx: number) => {
      if (disabled || optimisticIdx !== null) return;
      const choice = options[idx];
      if (!choice) return;
      setOptimisticIdx(idx);
      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = setTimeout(() => {
        advanceTimerRef.current = null;
        Promise.resolve(onAnswerRef.current(choice, false))
          .then((ok) => {
            if (ok === false) setOptimisticIdx(null);
          })
          .catch(() => {
            setOptimisticIdx(null);
          });
      }, 200);
    },
    [disabled, optimisticIdx, options],
  );

  // Global 1-9 digit keyboard shortcuts when active & visible & focus is NOT inside an input/textarea/contentEditable
  useEffect(() => {
    if (!isHotkeyActive || disabled || optimisticIdx !== null || options.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.keyCode === 229) return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;
      if (cardRef.current?.closest('[aria-hidden="true"]')) return;
      if (hasBlockingOverlayOpen()) return;
      if (!/^[1-9]$/.test(e.key)) return;
      const idx = Number(e.key) - 1;
      if (idx < 0 || idx >= options.length) return;
      e.preventDefault();
      pickOption(idx);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isHotkeyActive, disabled, optimisticIdx, options.length, pickOption]);

  const submitCustom = () => {
    const trimmed = draft.trim();
    if (!trimmed || disabled || optimisticIdx !== null) return;
    onAnswer(trimmed, false);
  };

  return (
    <div ref={cardRef} className="studio-clarify-card" data-clarify-card={step.id}>
      <div className="studio-clarify-card__head">
        <RiQuestionLine size={15} className="studio-clarify-card__icon" />
        <div className="studio-clarify-card__titles">
          <span className="studio-clarify-card__eyebrow">AI 想先确认</span>
          <strong className="studio-clarify-card__question">{step.question}</strong>
          {step.detail && <p className="studio-clarify-card__detail">{step.detail}</p>}
        </div>
      </div>

      {options.length > 0 && (
        <div className="studio-clarify-card__options">
          {options.map((opt, idx) => (
            <button
              key={`${idx}-${opt}`}
              type="button"
              disabled={disabled || (optimisticIdx !== null && optimisticIdx !== idx)}
              className={`studio-clarify-card__opt ${optimisticIdx === idx ? 'is-optimistic' : ''}`}
              onClick={() => pickOption(idx)}
            >
              <span className="studio-clarify-card__num">{idx + 1}</span>
              <span className="studio-clarify-card__opt-label">{opt}</span>
              <RiArrowRightLine size={13} className="studio-clarify-card__opt-arrow" />
            </button>
          ))}
        </div>
      )}

      <div className="studio-clarify-card__custom">
        <input
          type="text"
          className="studio-clarify-card__input"
          value={draft}
          disabled={disabled || optimisticIdx !== null}
          maxLength={400}
          placeholder="或输入你的自定义要求…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submitCustom();
            }
          }}
        />
        <button
          type="button"
          className="studio-clarify-card__submit"
          disabled={disabled || optimisticIdx !== null || !draft.trim()}
          onClick={submitCustom}
        >
          确定
        </button>
      </div>

      <div className="studio-clarify-card__foot">
        {options.length > 0 && (
          <span className="studio-clarify-card__hint">
            按 <kbd className="studio-kbd">1</kbd>–<kbd className="studio-kbd">{Math.min(9, options.length)}</kbd> 快速选择
          </span>
        )}
        <button
          type="button"
          disabled={disabled || optimisticIdx !== null}
          className="studio-clarify-card__skip"
          onClick={() =>
            onAnswer('请结合当前资料与场景自行做出最稳妥的判断并继续执行。', true)
          }
        >
          跳过，让 AI 自行判断
        </button>
      </div>
    </div>
  );
});

function RunFailure({
  errorText,
  isTemplateProject = false,
  running = false,
  undoTurnMeta,
  onRetry,
  onRegenerate,
  onUndoTurn,
}: {
  errorText: string;
  isTemplateProject?: boolean;
  running?: boolean;
  undoTurnMeta?: StudioTurnUndoMeta;
  onRetry?: () => void;
  onRegenerate?: () => void;
  onUndoTurn?: () => void;
}) {
  const showRetry = Boolean(!running && onRetry);
  const showRegen = Boolean(!running && onRegenerate);
  const canUndo = Boolean(!running && undoTurnMeta && !undoTurnMeta.reverted && onUndoTurn);
  const isReverted = Boolean(undoTurnMeta?.reverted);
  const undoCountLabel =
    undoTurnMeta && undoTurnMeta.changedSlides > 1
      ? ` · ${undoTurnMeta.changedSlides}${isTemplateProject ? '版' : '页'}`
      : '';
  const undoTitle =
    undoTurnMeta && undoTurnMeta.changedSlides > 0
      ? `一键撤回本轮失败前对 ${undoTurnMeta.changedSlides} ${isTemplateProject ? '个版式' : '页'}所做的改动`
      : '一键撤回本轮失败前所做的改动';

  return (
    <div className="studio-run-failure" role="alert">
      {errorText && <div className="studio-run-failure__msg">{errorText}</div>}
      {(showRetry || showRegen || canUndo || isReverted) && (
        <div className="studio-run-failure__actions">
          {showRetry && (
            <button
              type="button"
              className="studio-run-failure__btn is-primary"
              onClick={onRetry}
            >
              <RiRefreshLine size={12} />
              <span>重试</span>
            </button>
          )}
          {showRegen && (
            <button
              type="button"
              className="studio-run-failure__btn"
              onClick={onRegenerate}
            >
              <span>重新生成</span>
            </button>
          )}
          {canUndo && (
            <button
              type="button"
              className="studio-run-failure__btn is-ghost"
              onClick={onUndoTurn}
              title={undoTitle}
            >
              <RiArrowGoBackLine size={12} />
              <span>撤回修改{undoCountLabel}</span>
            </button>
          )}
          {isReverted && (
            <span
              className="studio-run-failure__reverted"
              title="已撤回本轮 Agent 所做的改动"
            >
              <RiCheckLine size={12} />
              <span>已撤回修改</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export interface AgentTurnViewProps {
  message: StudioChatMessage;
  hasSlides: boolean;
  isTemplateProject?: boolean;
  running: boolean;
  isLatestAskMessage?: boolean;
  undoTurnMeta?: StudioTurnUndoMeta;
  onJumpSlide: (slideIndex: number) => void;
  onAnswerAsk: (stepId: string, answer: string, skipped?: boolean) => Promise<boolean> | boolean | void;
  onRetry?: () => void;
  onRegenerate?: () => void;
  onUndoTurn?: () => void;
}

export const AgentTurnView = memo(function AgentTurnView({
  message,
  hasSlides,
  isTemplateProject = false,
  running,
  isLatestAskMessage = false,
  undoTurnMeta,
  onJumpSlide,
  onAnswerAsk,
  onRetry,
  onRegenerate,
  onUndoTurn,
}: AgentTurnViewProps) {
  const live = Boolean(message.streaming || message.runStatus === 'running');
  const isError = !live && (message.runStatus === 'error' || message.kind === 'error');
  const isStopped = !live && message.runStatus === 'stopped';
  const rawSteps = message.steps ?? [];
  const todos = message.todos ?? [];

  const { traceSteps, streamingTailNote, finalAnswerText, activeAskStep } = useMemo(
    () => partitionAssistantTurn(message, live, isLatestAskMessage),
    [message, live, isLatestAskMessage],
  );

  // Visible chronological activity steps (hide redundant update_todos ticks in flat T3 feed)
  const visibleFeedSteps = useMemo<StudioAgentStep[]>(
    () =>
      traceSteps.filter((s) => {
        if (s.kind === 'tool' && s.toolName === 'update_todos') return false;
        if ((s.kind === 'thinking' || s.kind === 'text' || s.kind === 'interjection') && !/\S/.test(s.text)) {
          return false;
        }
        return true;
      }),
    [traceSteps],
  );

  const activeAskId = activeAskStep?.id ?? null;
  const handleActiveAskAnswer = useCallback(
    (ans: string, skipped?: boolean) =>
      activeAskId ? onAnswerAsk(activeAskId, ans, skipped) : undefined,
    [activeAskId, onAnswerAsk],
  );

  const actionSummary = useMemo(
    () => summarizeTurnActions(traceSteps, todos),
    [traceSteps, todos],
  );

  const completedTodosCount = useMemo(
    () => todos.filter((t) => t.status === 'completed' || t.status === 'skipped').length,
    [todos],
  );

  // 3-stage T3 progressive disclosure: collapsed → summary → detail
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

  // Track tail activity signature so streaming thinking deltas and batch slide progress keep inner feed pinned at bottom
  const lastFeedStepSig = useMemo(() => {
    const tail = visibleFeedSteps[visibleFeedSteps.length - 1];
    if (!tail) return '';
    if (tail.kind === 'thinking' || tail.kind === 'text' || tail.kind === 'interjection') {
      return `${tail.id}:${tail.text.length}`;
    }
    if (tail.kind === 'tool') {
      return `${tail.id}:${tail.status}:${tail.progressDone ?? 0}:${tail.detail?.length ?? 0}:${tail.activeSlides?.length ?? 0}`;
    }
    return tail.id;
  }, [visibleFeedSteps]);

  // Keep live chronological feed scrolled to the latest activity ONLY while pinned at bottom (batched via rAF)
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
  }, [live, disclosure, visibleFeedSteps.length, lastFeedStepSig, streamingTailNote?.text.length]);

  const startedAtMs = useMemo(() => {
    if (typeof message.startedAt === 'number') return message.startedAt;
    const parsed = Date.parse(message.createdAt);
    return Number.isFinite(parsed) ? parsed : null;
  }, [message.startedAt, message.createdAt]);

  const hasRunCardBody =
    visibleFeedSteps.length > 0 ||
    todos.length > 0 ||
    Boolean(streamingTailNote) ||
    isError;

  // Compute total turn duration for completed summary header
  const totalDurationMs = useMemo(() => {
    if (live) return null;
    if (
      typeof message.startedAt === 'number' &&
      typeof message.finishedAt === 'number' &&
      message.finishedAt >= message.startedAt
    ) {
      return message.finishedAt - message.startedAt;
    }
    const stamped = traceSteps.filter(
      (s): s is StudioToolStep | StudioThinkingStep =>
        (s.kind === 'tool' || s.kind === 'thinking') &&
        typeof s.startedAt === 'number' &&
        typeof s.finishedAt === 'number',
    );
    if (stamped.length > 0) {
      const minStart = Math.min(...stamped.map((s) => s.startedAt!));
      const maxEnd = Math.max(...stamped.map((s) => s.finishedAt!));
      if (maxEnd >= minStart) return maxEnd - minStart;
    }
    return null;
  }, [live, message.startedAt, message.finishedAt, traceSteps]);

  // T3-style clean header label: "工作了 2 分 16 秒" or live shimmering headline (clock renders via leaf ElapsedClock)
  const headerPrefix = useMemo(() => {
    if (live) {
      return deriveActiveRunHeadline(message, null);
    }
    if (isError) {
      return totalDurationMs !== null
        ? `执行中断 · ${formatDurationSpaced(totalDurationMs)}`
        : '执行中断';
    }
    if (isStopped) {
      return totalDurationMs !== null
        ? `已停止 · ${formatDurationSpaced(totalDurationMs)}`
        : '已停止执行';
    }
    return totalDurationMs !== null
      ? `工作了 ${formatDurationSpaced(totalDurationMs)}`
      : '已完成工作';
  }, [live, message, isError, isStopped, totalDurationMs]);

  // Right-aligned subtle timestamp + token/cache tooltip
  const wallClockLabel = useMemo(
    () => formatShortClockTime(message.finishedAt ?? message.startedAt ?? message.createdAt),
    [message.finishedAt, message.startedAt, message.createdAt],
  );

  const usageMeta = useMemo(() => {
    if (!message.usage || message.usage.totalTokens <= 0) return null;
    const { inputTokens, outputTokens, totalTokens } = message.usage;
    const cached = message.usage.cachedInputTokens ?? 0;
    const hitPct =
      cached > 0 && inputTokens > 0
        ? Math.min(100, Math.round((cached / inputTokens) * 100))
        : 0;
    const label =
      hitPct > 0
        ? `${formatTokens(totalTokens)} · 缓存 ${hitPct}%`
        : formatTokens(totalTokens);
    const tooltip =
      hitPct > 0
        ? `输入 ${formatTokens(inputTokens)} · 输出 ${formatTokens(outputTokens)} · 缓存命中 ${formatTokens(cached)} (${hitPct}%)`
        : `输入 ${formatTokens(inputTokens)} · 输出 ${formatTokens(outputTokens)} · 共 ${formatTokens(totalTokens)} tokens`;
    return { label, tooltip };
  }, [message.usage]);

  // Zero-box Boot State: single borderless shimmer line before any token/tool/todo arrives
  if (
    live &&
    rawSteps.length === 0 &&
    todos.length === 0 &&
    !/\S/.test(message.text)
  ) {
    return (
      <div className="studio-run-boot" role="status" aria-live="polite">
        <span className="studio-run-shimmer">正在思考…</span>
      </div>
    );
  }

  const anyToolRunning = visibleFeedSteps.some(
    (s) => s.kind === 'tool' && s.status === 'running',
  );
  const errorBannerText = (message.errorText || (isError ? message.text : '') || '').trim();
  const isHeadOpen = disclosure !== 'collapsed';

  const hasExpandableDetail = visibleFeedSteps.length > 0 || todos.length > 0;

  // Clicking the top header toggles between collapsed <-> summary (or collapsed <-> detail while live)
  const handleToggleHeader = () => {
    setDisclosure((cur) => {
      if (cur !== 'collapsed') return 'collapsed';
      return live || !hasExpandableDetail ? 'detail' : 'summary';
    });
  };

  // Clicking the Level-1 summary row toggles Level-2 scrollable feed
  const handleToggleDetail = () => {
    setDisclosure((cur) => (cur === 'detail' ? 'summary' : 'detail'));
  };

  return (
    <div className="studio-assistant-turn">
      {hasRunCardBody && (
        <div
          className={`studio-rt ${live ? 'is-live' : ''} ${isError ? 'is-error' : ''}`}
          data-run-status={live ? 'running' : isError ? 'error' : isStopped ? 'stopped' : 'done'}
        >
          {/* Level 0: Clean borderless header bar ("工作了 2 分 16 秒 ›" + right timestamp) */}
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

            <span className={`studio-rt__title ${live ? 'studio-run-shimmer' : isError ? 'is-error' : ''}`}>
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
              <span className="studio-rt__engine" title="由本机 Codex CLI 引擎执行">
                Codex
              </span>
            )}
            {message.engine === 'claude-cli' && (
              <span className="studio-rt__engine" title="由本机 Claude Code CLI 引擎执行">
                Claude
              </span>
            )}
            {message.engine === 'antigravity-cli' && (
              <span className="studio-rt__engine" title="由本机 Antigravity CLI (ACP) 引擎执行">
                Antigravity
              </span>
            )}

            <span className="studio-rt__spacer" />

            {!live && wallClockLabel && (
              <span className="studio-rt__clock" title={usageMeta?.tooltip}>
                {wallClockLabel}
              </span>
            )}
          </button>

          {/* Subtle full-width hairline separating header from summary/feed/reply */}
          <div
            className={`studio-run-hairline ${drawHairline ? 'studio-run-hairline-draw' : ''}`}
          />

          {/* Level 1: Concise Action Summary Row ("🔨 已读取…、已更新… 和 已执行…") */}
          {isHeadOpen && (
            <div className="studio-rt__body">
              {!live && usageMeta && (
                <div className="studio-rt__usage-bar" title={usageMeta.tooltip}>
                  {usageMeta.tooltip}
                </div>
              )}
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

              {/* Level 2: Execution Plan Checklist + Scrollable Flat Chronological Activity Feed */}
              {disclosure === 'detail' && (
                <>
                  {todos.length > 0 && (
                    <div className="studio-rt-plan" aria-label="执行计划">
                      <div className="studio-rt-plan__head">
                        <span>执行计划</span>
                        <span className="studio-rt-plan__count">
                          {completedTodosCount}/{todos.length}
                        </span>
                      </div>
                      <ul className="studio-rt-plan__list">
                        {todos.map((todo, idx) => {
                          const isActive = todo.status === 'in_progress';
                          const isDone = todo.status === 'completed';
                          const isSkipped = todo.status === 'skipped';
                          return (
                            <li
                              key={todo.id ?? `${idx}-${todo.content}`}
                              className={`studio-rt-plan__item is-${todo.status}`}
                            >
                              <span className="studio-rt-plan__glyph" aria-hidden="true">
                                {isDone ? (
                                  <RiCheckLine size={12} className="is-ok" />
                                ) : isActive && live ? (
                                  <RiLoader4Line size={12} className="studio-spin is-accent" />
                                ) : isActive ? (
                                  <span className="studio-rt-plan__dot is-accent" />
                                ) : (
                                  <span className="studio-rt-plan__dot" />
                                )}
                              </span>
                              <span
                                className={`studio-rt-plan__text ${isActive && live ? 'studio-run-shimmer' : ''} ${isSkipped ? 'is-skipped' : ''}`}
                              >
                                {todo.content}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}

                  {(visibleFeedSteps.length > 0 || (live && (Boolean(streamingTailNote) || !anyToolRunning))) && (
                    <div
                      ref={feedScrollRef}
                      className={`studio-rt__feed ${visibleFeedSteps.length > 6 ? 'is-scrollable' : ''}`}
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
                      {visibleFeedSteps.map((step, stepIdx) => {
                        switch (step.kind) {
                          case 'thinking':
                            return (
                              <ThinkingFeedRow key={step.id} step={step} liveTurn={live} />
                            );
                          case 'tool': {
                            let recovered = false;
                            if (
                              step.status === 'error' &&
                              typeof step.slideIndex === 'number' &&
                              (step.toolName === 'edit_slide' || step.toolName === 'write_slide')
                            ) {
                              for (let j = stepIdx + 1; j < visibleFeedSteps.length; j += 1) {
                                const later = visibleFeedSteps[j];
                                if (
                                  later.kind === 'tool' &&
                                  later.status === 'done' &&
                                  later.slideIndex === step.slideIndex &&
                                  (later.toolName === 'edit_slide' || later.toolName === 'write_slide')
                                ) {
                                  recovered = true;
                                  break;
                                }
                              }
                            }
                            return (
                              <ToolFeedRow
                                key={step.id}
                                step={step}
                                hasSlides={hasSlides}
                                isTemplateProject={isTemplateProject}
                                onJumpSlide={onJumpSlide}
                                recovered={recovered}
                              />
                            );
                          }
                          case 'interjection':
                            return (
                              <InterjectionBubble key={step.id} step={step} liveTurn={live} />
                            );
                          case 'ask':
                            return <SettledAskRow key={step.id} step={step} />;
                          case 'text':
                            return (
                              <div key={step.id} className="studio-turn-note">
                                <ChatText
                                  text={step.text}
                                  isTemplateProject={isTemplateProject}
                                  onJumpSlide={hasSlides ? onJumpSlide : undefined}
                                />
                              </div>
                            );
                        }
                      })}

                      {live && streamingTailNote && (
                        <div className="studio-turn-note">
                          <ChatText
                            text={(streamingTailNote as StudioTextStep).text}
                            streaming
                            isTemplateProject={isTemplateProject}
                            onJumpSlide={hasSlides ? onJumpSlide : undefined}
                          />
                        </div>
                      )}

                      {live && !streamingTailNote && !anyToolRunning && (
                        <div className="studio-rt-row">
                          <span className="studio-rt-row__ico is-accent" aria-hidden="true">
                            <RiBrainLine size={13} />
                          </span>
                          <span className="studio-rt-row__text studio-run-shimmer">正在思考…</span>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {isError && (
                <RunFailure
                  errorText={errorBannerText}
                  isTemplateProject={isTemplateProject}
                  running={running}
                  undoTurnMeta={undoTurnMeta}
                  onRetry={onRetry}
                  onRegenerate={onRegenerate}
                  onUndoTurn={onUndoTurn}
                />
              )}
            </div>
          )}
        </div>
      )}

      {!hasRunCardBody && isError && (
        <RunFailure
          errorText={errorBannerText || '执行过程中遇到异常'}
          isTemplateProject={isTemplateProject}
          running={running}
          undoTurnMeta={undoTurnMeta}
          onRetry={onRetry}
          onRegenerate={onRegenerate}
          onUndoTurn={onUndoTurn}
        />
      )}

      {/* Clean borderless final Markdown answer */}
      {finalAnswerText && (
        <div className="studio-assistant-answer">
          <ChatText
            text={finalAnswerText}
            streaming={live && !hasRunCardBody}
            isTemplateProject={isTemplateProject}
            onJumpSlide={hasSlides ? onJumpSlide : undefined}
          />
        </div>
      )}

      {/* Active ClarifyCard (always visible outside collapsible trace when awaiting user confirmation) */}
      {activeAskStep && (
        <ClarifyCard
          step={activeAskStep}
          disabled={running}
          onAnswer={handleActiveAskAnswer}
        />
      )}

      {/* Stopped calm inline footer */}
      {isStopped && (
        <div className="studio-run-stopped">
          <RiStopCircleLine size={13} />
          <span>已停止生成</span>
          {onRegenerate && !running && (
            <>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                className="studio-run-stopped__regen"
                onClick={onRegenerate}
              >
                重新生成
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
});
