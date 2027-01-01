import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import { autoUpdate, flip, offset, shift, size, useFloating } from '@floating-ui/react-dom';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

export interface TimelineMinimapMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  kind?: string;
  delivery?: {
    scope: 'full' | 'incremental';
    slideNumbers?: number[];
    totalSlides?: number;
  };
  runStatus?: string;
  steps?: ReadonlyArray<{ kind: string; text?: string }>;
}

export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
const MAX_MINIMAP_TICKS = 48;

function fisheyeScale(distance: number): number {
  if (distance === 0) return 1.0;
  if (distance === 1) return 0.667;
  if (distance === 2) return 0.417;
  return 0.333;
}

function summarizeMessage(m: TimelineMinimapMessage): string {
  if (m.role === 'user') {
    const clean = m.text.replace(/\s+/g, ' ').trim();
    return clean.length > 52 ? `${clean.slice(0, 52)}…` : clean || tr('用户指令');
  }
  const steps = m.steps ?? [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (s.kind === 'text' && s.text?.trim()) {
      const clean = s.text.replace(/[#*`>\n]+/g, ' ').replace(/\s+/g, ' ').trim();
      return clean.length > 52 ? `${clean.slice(0, 52)}…` : clean;
    }
  }
  const fallback = m.text.replace(/[#*`>\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (fallback) return fallback.length > 52 ? `${fallback.slice(0, 52)}…` : fallback;
  if (m.kind === 'outline-ready') return tr('已生成结构化演示大纲');
  if (m.kind === 'deck-ready') {
    return m.delivery?.scope === 'incremental' && m.delivery.slideNumbers?.length
      ? tr('本轮生成 {0} 页幻灯片', m.delivery.slideNumbers.length)
      : tr('已生成全部幻灯片');
  }
  return tr('AI 执行过程');
}

interface MinimapEntry {
  msg: TimelineMinimapMessage;
  originalIdx: number;
}

function sampleMessages(messages: ReadonlyArray<TimelineMinimapMessage>): MinimapEntry[] {
  const len = messages.length;
  if (len <= MAX_MINIMAP_TICKS) {
    return messages.map((msg, originalIdx) => ({ msg, originalIdx }));
  }
  // Evenly sample across [0, len - 1], always preserving the first and last messages
  const out: MinimapEntry[] = [];
  const step = (len - 1) / (MAX_MINIMAP_TICKS - 1);
  let lastPicked = -1;
  for (let i = 0; i < MAX_MINIMAP_TICKS; i += 1) {
    const idx = i === MAX_MINIMAP_TICKS - 1 ? len - 1 : Math.round(i * step);
    if (idx !== lastPicked && idx < len) {
      out.push({ msg: messages[idx], originalIdx: idx });
      lastPicked = idx;
    }
  }
  return out;
}

export const TimelineMinimap = memo(function TimelineMinimap({
  messages,
  streamRef,
}: {
  messages: ReadonlyArray<TimelineMinimapMessage>;
  streamRef: React.RefObject<HTMLDivElement | null>;
}) {
  useUiLocale();
  const [hoveredTickIdx, setHoveredTickIdx] = useState<number | null>(null);
  const hoveredTickIdxRef = useRef<number | null>(null);
  hoveredTickIdxRef.current = hoveredTickIdx;
  const [passThrough, setPassThrough] = useState(false);
  const previewId = useId();
  const { refs, floatingStyles, isPositioned } = useFloating({
    open: hoveredTickIdx !== null,
    placement: 'right-start',
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset({ mainAxis: 4, crossAxis: -12 }),
      flip({ padding: 8, crossAxis: false }),
      shift({ padding: 8 }),
      size({
        padding: 8,
        apply({ elements, availableWidth }) {
          elements.floating.style.maxWidth = `${Math.max(0, availableWidth)}px`;
        },
      }),
    ],
  });
  const railPointerDownRef = useRef(false);

  const entries = useMemo(() => sampleMessages(messages), [messages]);

  // Dismiss hover preview whenever the chat stream scrolls (TooltipScrollDismissArea rule)
  useEffect(() => {
    const el = streamRef.current;
    if (!el) return;
    const onScroll = () => {
      if (hoveredTickIdxRef.current !== null) {
        setHoveredTickIdx(null);
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [streamRef]);

  // Clear passThrough once the user releases a text-selection drag
  useEffect(() => {
    if (!passThrough) return;
    const clear = () => {
      railPointerDownRef.current = false;
      setPassThrough(false);
    };
    window.addEventListener('pointerup', clear);
    window.addEventListener('pointercancel', clear);
    return () => {
      window.removeEventListener('pointerup', clear);
      window.removeEventListener('pointercancel', clear);
    };
  }, [passThrough]);

  const jumpToMessage = useCallback(
    (msgId: string) => {
      const container = streamRef.current;
      if (!container) return;
      const node = container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(msgId)}"]`);
      if (node) {
        node.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      setHoveredTickIdx(null);
    },
    [streamRef],
  );

  if (messages.length < TIMELINE_MINIMAP_MIN_ITEMS) return null;

  const hoveredEntry = hoveredTickIdx !== null ? entries[hoveredTickIdx] ?? null : null;

  return (
    <div
      className={`studio-minimap ${hoveredTickIdx !== null ? 'is-awake' : ''} ${passThrough ? 'is-passthrough' : ''}`}
      aria-label={tr('对话时间轴导览')}
      onPointerDown={() => {
        railPointerDownRef.current = true;
      }}
      onPointerUp={() => {
        railPointerDownRef.current = false;
      }}
      onPointerMove={(e) => {
        // Prevent hijacking an active text-selection drag originating in the chat stream
        if (e.buttons !== 0 && !railPointerDownRef.current) {
          setHoveredTickIdx(null);
          setPassThrough(true);
        }
      }}
      onPointerLeave={() => {
        setHoveredTickIdx(null);
      }}
    >
      <div className="studio-minimap__ticks">
        {entries.map(({ msg: m, originalIdx }, tickIdx) => {
          const scale =
            hoveredTickIdx === null ? 0.333 : fisheyeScale(Math.abs(tickIdx - hoveredTickIdx));
          const isUser = m.role === 'user';
          const isError = m.kind === 'error' || m.runStatus === 'error';
          return (
            <button
              key={m.id}
              type="button"
              className={`studio-minimap__tick ${isUser ? 'is-user' : 'is-assistant'} ${isError ? 'is-error' : ''} ${
                hoveredTickIdx === tickIdx ? 'is-hovered' : ''
              }`}
              aria-label={tr('跳转到第 {0} 条消息', originalIdx + 1)}
              aria-describedby={hoveredTickIdx === tickIdx ? previewId : undefined}
              ref={hoveredTickIdx === tickIdx ? refs.setReference : undefined}
              onPointerEnter={(e) => {
                if (e.buttons !== 0 && !railPointerDownRef.current) return;
                setHoveredTickIdx(tickIdx);
              }}
              onFocus={() => setHoveredTickIdx(tickIdx)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setHoveredTickIdx(null);
              }}
              onBlur={() => setHoveredTickIdx(null)}
              onClick={() => jumpToMessage(m.id)}
            >
              <span className="studio-minimap__bar" style={{ transform: `scaleX(${scale})` }} />
            </button>
          );
        })}
      </div>

      {hoveredEntry && (
        <div
          className="studio-minimap__preview studio-dropdown-glass"
          id={previewId}
          ref={refs.setFloating}
          style={{ ...floatingStyles, visibility: isPositioned ? 'visible' : 'hidden' }}
          role="tooltip"
        >
          <div className="studio-minimap__preview-head">
            <span className={`studio-minimap__role ${hoveredEntry.msg.role === 'user' ? 'is-user' : ''}`}>
              {hoveredEntry.msg.role === 'user' ? tr('你') : tr('AI 助手')}
            </span>
            <span className="studio-minimap__idx">
              #{hoveredEntry.originalIdx + 1} / {messages.length}
            </span>
          </div>
          <div className="studio-minimap__preview-text">{summarizeMessage(hoveredEntry.msg)}</div>
        </div>
      )}
    </div>
  );
});
