import { memo, useEffect, useRef } from 'react';
import { tr } from '../../electron/i18n';
import type { PresenterSlideSummary } from '../../electron/types';
import { useUiLocale } from '../shared/useUiLocale';

function formatStripMMSS(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export interface SlideStripDrawerProps {
  slides: readonly PresenterSlideSummary[];
  currentSlideNum: number;
  paceBehind: boolean;
  onSelectSlide: (slideIndex: number) => void;
}

/**
 * Lightweight, zero-iframe horizontal slide jump strip anchored above the pace timeline.
 * Renders pure metadata cards from `state.slides` with active ring highlight,
 * automatic scroll-into-view, and vertical-to-horizontal wheel scrolling.
 */
export const SlideStripDrawer = memo(function SlideStripDrawer({
  slides,
  currentSlideNum,
  paceBehind,
  onSelectSlide,
}: SlideStripDrawerProps) {
  useUiLocale();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const activeCardRef = useRef<HTMLButtonElement>(null);
  const hasScrolledOnceRef = useRef(false);

  // Auto-scroll active slide card into view on open and on every slide change.
  useEffect(() => {
    const card = activeCardRef.current;
    if (!card) return;
    const behavior: ScrollBehavior = hasScrolledOnceRef.current ? 'smooth' : 'auto';
    hasScrolledOnceRef.current = true;
    try {
      card.scrollIntoView({ behavior, block: 'nearest', inline: 'center' });
    } catch {
      card.scrollIntoView();
    }
  }, [currentSlideNum, slides.length]);

  // Translate vertical mouse-wheel scrolling into smooth horizontal scrolling across cards.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  if (slides.length === 0) return null;

  return (
    <section
      className="pr-strip-drawer"
      aria-label={tr('幻灯片跳页带')}
    >
      <div ref={scrollerRef} className="pr-strip-scroller" role="list">
        {slides.map((item) => {
          const isCur = item.index === currentSlideNum;
          const isDone = item.index < currentSlideNum;
          const isOptional = item.priority === 'optional';
          const isMust = item.priority === 'must';
          const skipHint = paceBehind && isOptional && item.index > currentSlideNum;
          const progressPct =
            item.budgetSec > 0
              ? Math.max(0, Math.min(100, Math.round((item.spentSec / item.budgetSec) * 100)))
              : isCur
                ? 100
                : isDone
                  ? 100
                  : 0;
          const isOverBudget = item.budgetSec > 0 && item.spentSec > item.budgetSec;

          const cardClass = [
            'pr-strip-card',
            isCur ? 'is-active' : '',
            isDone ? 'is-done' : '',
            skipHint ? 'is-skip-hint' : '',
          ]
            .filter(Boolean)
            .join(' ');

          return (
            <button
              key={item.index}
              ref={isCur ? activeCardRef : undefined}
              type="button"
              role="listitem"
              className={cardClass}
              aria-current={isCur ? 'page' : undefined}
              aria-label={tr('跳至第 {0} 页：{1}', item.index, item.title)}
              title={`P${String(item.index).padStart(2, '0')} · ${item.title}`}
              onClick={(e) => {
                e.currentTarget.blur();
                onSelectSlide(item.index);
              }}
            >
              <div className="pr-strip-card__top">
                <span className="pr-strip-card__num">
                  P{String(item.index).padStart(2, '0')}
                </span>
                <span className="pr-strip-card__meta">
                  {isOptional && (
                    <span className="pr-strip-badge pr-strip-badge--optional">
                      {tr('可略过')}
                    </span>
                  )}
                  {isMust && (
                    <span className="pr-strip-badge pr-strip-badge--must">
                      {tr('必讲')}
                    </span>
                  )}
                  {item.budgetSec > 0 && (
                    <span className={`pr-strip-card__budget ${isOverBudget ? 'is-over' : ''}`}>
                      {formatStripMMSS(item.budgetSec)}
                    </span>
                  )}
                </span>
              </div>

              <div className="pr-strip-card__title">{item.title}</div>

              <div className="pr-strip-card__track" aria-hidden="true">
                <span
                  className={`pr-strip-card__fill ${isOverBudget ? 'is-over' : ''}`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
});
