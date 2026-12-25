import { randomUUID } from 'crypto';
import { app, BrowserWindow, Rectangle, screen } from 'electron';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import * as path from 'path';

// Where and how big the prep window was last time, so it opens the way the user left it.

const MIN = { width: 1080, height: 680 };
const DEFAULT_MAX = { width: 1440, height: 900 };
const STATE_VERSION = 2;
const file = () => path.join(app.getPath('userData'), 'window-state.json');

interface SavedWindowState extends Rectangle {
  version?: number;
}

export function clampPrepMinSize(area: Rectangle): { minWidth: number; minHeight: number } {
  const availWidth = Number.isFinite(area.width) && area.width > 0 ? Math.floor(area.width) : MIN.width;
  const availHeight = Number.isFinite(area.height) && area.height > 0 ? Math.floor(area.height) : MIN.height;
  return {
    minWidth: Math.min(MIN.width, availWidth),
    minHeight: Math.min(MIN.height, availHeight),
  };
}

// Default desktop proportions (16:10, e.g. 1440×900 on 16"+ / external displays, scaling cleanly on 13"/14" laptops).
function defaultBounds(area: Rectangle): Rectangle & { minWidth: number; minHeight: number } {
  const { minWidth, minHeight } = clampPrepMinSize(area);
  const width = Math.round(Math.min(DEFAULT_MAX.width, Math.max(minWidth, area.width * 0.88), area.width));
  const height = Math.round(Math.min(DEFAULT_MAX.height, Math.max(minHeight, area.height * 0.90), area.height));
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
    minWidth,
    minHeight,
  };
}

// The saved bounds, if they match the current layout schema and still fit on a connected screen.
export function prepWindowBounds(): Rectangle & { minWidth: number; minHeight: number } {
  const defaultArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  let bounds = defaultBounds(defaultArea);
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as unknown;
    const saved = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Partial<SavedWindowState>) : null;
    if (
      saved &&
      saved.version === STATE_VERSION &&
      [saved.x, saved.y, saved.width, saved.height].every((v) => Number.isFinite(v))
    ) {
      const rect = saved as Rectangle;
      const area = screen.getDisplayMatching(rect).workArea;
      const visible = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x) > 200 && rect.y >= area.y - 10 && rect.y < area.y + area.height - 80;
      if (visible) {
        const { minWidth, minHeight } = clampPrepMinSize(area);
        const width = Math.min(Math.max(Math.round(rect.width), minWidth), area.width);
        const height = Math.min(Math.max(Math.round(rect.height), minHeight), area.height);
        const maxX = Math.max(area.x, area.x + area.width - width);
        const maxY = Math.max(area.y, area.y + area.height - height);
        const x = Math.max(area.x, Math.min(maxX, Math.round(rect.x)));
        const y = Math.max(area.y, Math.min(maxY, Math.round(rect.y)));
        bounds = { x, y, width, height, minWidth, minHeight };
      }
    }
  } catch {
    // first launch, or an unreadable file: use the default
  }
  return bounds;
}

// Saves the window's normal (not maximised, not full-screen) bounds whenever it settles.
export function rememberPrepWindow(win: BrowserWindow) {
  let timer: NodeJS.Timeout | undefined;
  const save = () => {
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const target = file();
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const payload: SavedWindowState = { version: STATE_VERSION, ...win.getNormalBounds() };
      writeFileSync(tmp, JSON.stringify(payload));
      renameSync(tmp, target);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
      console.error('[window-state] save failed', err);
    }
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(save, 400);
  };
  win.on('resize', later);
  win.on('move', later);
  win.on('close', () => {
    clearTimeout(timer);
    save();
  });
}
