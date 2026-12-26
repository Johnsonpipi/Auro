import { autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react-dom';
import { useLayoutEffect, useRef, type HTMLAttributes, type RefObject } from 'react';
import type { CanvasRect } from './protocol';

// The guest reports coordinates in canvas pixels. Keep the virtual reference in
// the host document so scrolling or moving a pane never requires iframe access.
export function CanvasFloat({
  wrapRef,
  rect: { left, top, width, height },
  placement,
  gap,
  padding = 12,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  wrapRef: RefObject<HTMLDivElement | null>;
  rect: CanvasRect;
  placement: 'top-start' | 'right' | 'bottom';
  gap: number;
  padding?: number;
}) {
  const bounds = useRef({ left, top, width, height });
  const { refs, floatingStyles, isPositioned, update } = useFloating({
    placement,
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(gap),
      flip(({ elements }) => ({
        boundary: elements.floating.parentElement!,
        padding,
        crossAxis: false,
        fallbackPlacements: placement === 'right' ? ['left', 'bottom', 'top'] : undefined,
      })),
      shift(({ elements }) => ({
        boundary: elements.floating.parentElement!,
        padding,
        crossAxis: true,
      })),
    ],
  });

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    // Keep autoUpdate subscribed to one virtual element throughout scrolling.
    bounds.current = { left, top, width, height };
    if (refs.reference.current) {
      update();
      return;
    }
    refs.setReference({
      contextElement: wrap,
      getBoundingClientRect() {
        const { left, top, width, height } = bounds.current;
        const origin = wrap.getBoundingClientRect();
        return new DOMRect(origin.left + left, origin.top + top, width, height);
      },
    });
  }, [refs, update, wrapRef, left, top, width, height]);

  return (
    <div
      {...props}
      ref={refs.setFloating}
      style={{ ...floatingStyles, visibility: isPositioned ? 'visible' : 'hidden' }}
    />
  );
}
