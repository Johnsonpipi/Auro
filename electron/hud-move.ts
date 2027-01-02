import type { HudDock } from './types';

// No Electron here, so these can be tested on their own.

type Rect = { x: number; y: number; width: number; height: number };

// Whichever edge the window is closest to. Dragged over from another screen it goes to the top: a quick
// throw across the border would otherwise catch the edge it has only just crossed.
export function landingDock(window: Rect, area: Rect, fromAnotherScreen: boolean): HudDock {
  if (fromAnotherScreen) return 'top';
  const gaps: Record<HudDock, number> = {
    top: window.y - area.y,
    bottom: area.y + area.height - (window.y + window.height),
    left: window.x - area.x,
    right: area.x + area.width - (window.x + window.width),
  };
  return (Object.keys(gaps) as HudDock[]).reduce((best, d) => (gaps[d] < gaps[best] ? d : best));
}
