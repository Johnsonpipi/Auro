// Ultra-minimal single-row floating input capsule for Studio "Point & Edit" (指哪改哪) mode.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { CanvasFloat } from './CanvasFloat';
import type { GuestMessage } from './protocol';

// Bound the guard if a mouse selection or focus change finishes composition without a keyup.
const IME_COMMIT_WINDOW_MS = 50;

export interface PointPickState extends Omit<Extract<GuestMessage, { type: 'point-pick' }>, 'type' | 'slideId'> {
  slideId: string;
}

export function PointEditCapsule({
  pick,
  wrapRef,
  onSubmit,
  onClose,
  onExpandParent,
}: {
  pick: PointPickState;
  wrapRef: RefObject<HTMLDivElement | null>;
  onSubmit(instruction: string): void;
  onClose(): void;
  onExpandParent(): void;
}) {
  const [value, setValue] = useState('');
  const [multiline, setMultiline] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const compositionEnd = useRef<number | null>(null);

  // StudioPage keys the draft by anchorId. Expanding or moving the anchor keeps the same draft.
  const targetPathKey = pick.elementPath.join('.');
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const id = window.requestAnimationFrame(() => el.focus());
    return () => window.cancelAnimationFrame(id);
  }, [targetPathKey]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = '0px';
    const nextH = Math.min(96, Math.max(20, el.scrollHeight));
    el.style.height = `${nextH}px`;
    setMultiline(nextH > 26);
  }, [value]);

  // Keep short text readable, including its role tag if the input flips above.
  // For tall regions (charts, containers), stay next to the original click.
  const inline = !pick.blockId && pick.rect.height <= 80;
  const tagSpace = 28;
  const tagAbove = pick.rect.top >= tagSpace + 8;
  const anchor = inline
    ? {
        left: pick.clickX,
        top: pick.rect.top - (tagAbove ? tagSpace : 0),
        width: 0,
        height: pick.rect.height + tagSpace,
      }
    : { left: pick.clickX, top: pick.clickY, width: 0, height: 0 };

  return (
    <>
      {/* Sleek frosted dark micro-tag on the selected element corner */}
      <CanvasFloat
        className="studio-point-corner"
        wrapRef={wrapRef}
        rect={pick.rect}
        placement="top-start"
        gap={4}
        padding={8}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <span className="studio-point-corner__role">{pick.role}</span>
        {pick.parentPath && pick.parentPath.length > 0 && (
          <button
            type="button"
            className="studio-point-corner__expand"
            title={`扩大到外层「${pick.parentRole || '容器'}」`}
            onClick={(e) => {
              e.stopPropagation();
              onExpandParent();
            }}
          >
            ↑ {pick.parentRole || '上层'}
          </button>
        )}
      </CanvasFloat>

      {/* Crisp monochrome anchor pin at exact click point */}
      <div
        className="studio-point-pin"
        style={{ left: `${pick.clickX}px`, top: `${pick.clickY}px` }}
        aria-hidden="true"
      />

      {/* Refined single-row floating input capsule */}
      <CanvasFloat
        className="studio-point-capsule"
        wrapRef={wrapRef}
        rect={anchor}
        placement={inline ? 'bottom' : 'right'}
        gap={14}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={`studio-point-capsule__row ${multiline ? 'is-multiline' : ''}`}>
          <textarea
            ref={inputRef}
            rows={1}
            value={value}
            placeholder={pick.partId ? '例如：改为 120，并同步关联指标' : pick.blockId ? '例如：标题改成…' : '怎么改这里…'}
            aria-label="输入局部修改指令"
            className="studio-point-capsule__input"
            onChange={(e) => setValue(e.target.value)}
            onCompositionStart={() => {
              composing.current = true;
              compositionEnd.current = null;
            }}
            onCompositionEnd={(e) => {
              composing.current = false;
              compositionEnd.current = e.timeStamp;
            }}
            onKeyUp={() => {
              compositionEnd.current = null;
            }}
            onBlur={() => {
              composing.current = false;
              compositionEnd.current = null;
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Escape' && (e.key !== 'Enter' || e.shiftKey)) return;
              // A candidate-confirm/cancel keystroke belongs to the IME, including when the
              // native composing flag clears early. Don't let Escape reach the window listener.
              e.stopPropagation();
              if (composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              e.preventDefault();
              const justCommitted = compositionEnd.current !== null &&
                Math.abs(e.timeStamp - compositionEnd.current) <= IME_COMMIT_WINDOW_MS;
              if (e.repeat || justCommitted) return;
              if (e.key === 'Enter') {
                const trimmed = value.trim();
                if (trimmed) onSubmit(trimmed);
              } else {
                onClose();
              }
            }}
          />
          <button
            type="button"
            className="studio-point-capsule__send"
            disabled={!value.trim()}
            title="发送修改 (Enter)"
            aria-label="发送修改"
            onClick={() => {
              const trimmed = value.trim();
              if (trimmed) onSubmit(trimmed);
            }}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="12" y1="19" x2="12" y2="5" />
              <polyline points="5 12 12 5 19 12" />
            </svg>
          </button>
        </div>
      </CanvasFloat>
    </>
  );
}
