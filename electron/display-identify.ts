import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';
import type { DisplayTopologyItem, DisplayTopologySnapshot, MirrorProbeStatus } from './displays';
import { translateFor, uiLocale, type UiLocale } from './i18n';

export type IdentifyDisplayRole = 'stage' | 'prompter';

export interface IdentifyOverlayOptions {
  index: number;
  display: Pick<
    DisplayTopologyItem,
    'id' | 'label' | 'bounds' | 'internal' | 'primary' | 'isMirrored' | 'mirrorCount'
  >;
  probeStatus?: MirrorProbeStatus;
  roles?: readonly IdentifyDisplayRole[];
  locale?: UiLocale;
}

export interface DisplayIdentifyOptions {
  durationMs?: number;
  stageDisplayId?: number | null;
  prompterDisplayId?: number | null;
}

export interface DisplayIdentifierDeps {
  createWindow?: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  platform?: NodeJS.Platform;
  getLocale?: () => UiLocale;
}

const DEFAULT_IDENTIFY_DURATION_MS = 2200;
const MIN_IDENTIFY_DURATION_MS = 300;
const MAX_IDENTIFY_DURATION_MS = 15000;
const NOMINAL_OVERLAY_WIDTH = 340;
const NOMINAL_OVERLAY_HEIGHT = 170;

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

export function buildIdentifyOverlayHtml(opts: IdentifyOverlayOptions): string {
  const lang = opts.locale ?? uiLocale();
  const index = Math.max(1, Math.round(Number.isFinite(opts.index) ? opts.index : 1));
  const rawLabel = typeof opts.display.label === 'string' ? opts.display.label.trim() : '';
  const fallbackLabel = opts.display.internal
    ? translateFor(lang, '内置屏幕')
    : translateFor(lang, '屏幕 {0}', index);
  const displayName = escapeHtml(rawLabel || fallbackLabel);

  const width = Math.max(0, Math.round(Number.isFinite(opts.display.bounds?.width) ? opts.display.bounds.width : 0));
  const height = Math.max(0, Math.round(Number.isFinite(opts.display.bounds?.height) ? opts.display.bounds.height : 0));
  const resolution = `${width} × ${height}`;

  const probeUnknown = opts.probeStatus === 'unknown';
  const isMirrored = probeUnknown || Boolean(opts.display.isMirrored);
  const mirrorCount = Math.max(2, Math.round(Number.isFinite(opts.display.mirrorCount) ? opts.display.mirrorCount : 2));

  let statusClass: 'safe' | 'mirrored' | 'unknown';
  let statusText: string;
  if (probeUnknown) {
    statusClass = 'unknown';
    statusText = translateFor(lang, '镜像状态未知 · 安全保护中');
  } else if (isMirrored) {
    statusClass = 'mirrored';
    statusText = translateFor(lang, '镜像屏组 ×{0} · 观众可见', mirrorCount);
  } else {
    statusClass = 'safe';
    statusText = translateFor(lang, '独立扩展 · 安全');
  }

  const uniqueRoles = Array.from(new Set(opts.roles ?? []));
  const rolePillsHtml = uniqueRoles
    .map((role) => {
      if (role === 'stage') {
        const label = lang === 'en' ? 'Stage' : '放映';
        return `<span class="role-pill role-stage">${escapeHtml(label)}</span>`;
      }
      if (role === 'prompter') {
        const label = translateFor(lang, '提词');
        return `<span class="role-pill role-prompter">${escapeHtml(label)}</span>`;
      }
      return '';
    })
    .filter(Boolean)
    .join('');

  const htmlLang = lang === 'en' ? 'en' : 'zh-CN';

  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none';" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
      user-select: none;
      -webkit-user-select: none;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 8px;
    }
    @keyframes identify-in {
      from { opacity: 0; transform: scale(0.95); }
      to { opacity: 1; transform: scale(1); }
    }
    .card {
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      gap: 16px;
      padding: 18px 20px;
      border-radius: 20px;
      background: rgba(15, 18, 24, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 18px 42px rgba(0, 0, 0, 0.48);
      color: #f8fafc;
      animation: identify-in 140ms ease-out both;
    }
    .index-badge {
      flex: 0 0 64px;
      width: 64px;
      height: 64px;
      border-radius: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 36px;
      font-weight: 700;
      letter-spacing: -0.03em;
      font-variant-numeric: tabular-nums;
      background: rgba(255, 255, 255, 0.1);
      border: 1px solid rgba(255, 255, 255, 0.18);
      color: #ffffff;
    }
    .meta {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .name-row {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .name {
      font-size: 16px;
      font-weight: 600;
      line-height: 1.25;
      color: #f8fafc;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .res {
      font-size: 12px;
      font-weight: 500;
      color: rgba(226, 232, 240, 0.72);
      font-variant-numeric: tabular-nums;
    }
    .badges {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      margin-top: 2px;
    }
    .status-pill, .role-pill {
      display: inline-flex;
      align-items: center;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      line-height: 1.3;
      white-space: nowrap;
    }
    .status-safe {
      background: rgba(16, 185, 129, 0.18);
      border: 1px solid rgba(52, 211, 153, 0.42);
      color: #6ee7b7;
    }
    .status-mirrored, .status-unknown {
      background: rgba(245, 158, 11, 0.2);
      border: 1px solid rgba(251, 191, 36, 0.45);
      color: #fcd34d;
    }
    .role-stage {
      background: rgba(56, 189, 248, 0.18);
      border: 1px solid rgba(56, 189, 248, 0.45);
      color: #7dd3fc;
    }
    .role-prompter {
      background: rgba(167, 139, 250, 0.2);
      border: 1px solid rgba(167, 139, 250, 0.48);
      color: #ddd6fe;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="index-badge">${index}</div>
    <div class="meta">
      <div class="name-row">
        <div class="name">${displayName}</div>
      </div>
      <div class="res">${escapeHtml(resolution)}</div>
      <div class="badges">
        <span class="status-pill status-${statusClass}">${escapeHtml(statusText)}</span>${rolePillsHtml}
      </div>
    </div>
  </div>
</body>
</html>`;
}

function resolveOverlayRect(display: DisplayTopologyItem): { x: number; y: number; width: number; height: number } {
  const area =
    display.workArea && display.workArea.width > 0 && display.workArea.height > 0
      ? display.workArea
      : display.bounds;
  const maxW = Math.max(220, Math.floor(area.width - 24));
  const maxH = Math.max(120, Math.floor(area.height - 24));
  const width = Math.min(NOMINAL_OVERLAY_WIDTH, maxW);
  const height = Math.min(NOMINAL_OVERLAY_HEIGHT, maxH);
  const x = Math.round(area.x + (area.width - width) / 2);
  const y = Math.round(area.y + (area.height - height) / 2);
  return { x, y, width, height };
}

export class DisplayIdentifier {
  private readonly windows = new Set<BrowserWindow>();
  private timer: NodeJS.Timeout | undefined;
  private generation = 0;
  private readonly createWindow: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  private readonly platform: NodeJS.Platform;
  private readonly getLocale: () => UiLocale;

  constructor(deps: DisplayIdentifierDeps = {}) {
    this.createWindow = deps.createWindow ?? ((options) => new BrowserWindow(options));
    this.platform = deps.platform ?? process.platform;
    this.getLocale = deps.getLocale ?? uiLocale;
  }

  get activeCount(): number {
    return this.windows.size;
  }

  identify(snapshot: DisplayTopologySnapshot, opts?: DisplayIdentifyOptions): void {
    this.dismiss();
    if (!snapshot || !Array.isArray(snapshot.displays) || snapshot.displays.length === 0) {
      return;
    }

    const gen = ++this.generation;
    const rawDuration = opts?.durationMs;
    const durationMs =
      typeof rawDuration === 'number' && Number.isFinite(rawDuration)
        ? Math.min(MAX_IDENTIFY_DURATION_MS, Math.max(MIN_IDENTIFY_DURATION_MS, Math.round(rawDuration)))
        : DEFAULT_IDENTIFY_DURATION_MS;
    const locale = this.getLocale();

    for (let i = 0; i < snapshot.displays.length; i += 1) {
      const display = snapshot.displays[i];
      const rect = resolveOverlayRect(display);
      const roles: IdentifyDisplayRole[] = [];
      if (opts?.stageDisplayId != null && opts.stageDisplayId === display.id) {
        roles.push('stage');
      }
      if (opts?.prompterDisplayId != null && opts.prompterDisplayId === display.id) {
        roles.push('prompter');
      }

      const win = this.createWindow({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });

      this.windows.add(win);
      win.on('closed', () => {
        this.windows.delete(win);
      });

      // Explicitly disable content protection so the badge IS visible on audience projectors/mirrored displays.
      win.setContentProtection(false);
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setIgnoreMouseEvents(true);
      if (this.platform === 'darwin' && typeof win.setVisibleOnAllWorkspaces === 'function') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }

      if (win.webContents) {
        if (typeof win.webContents.setWindowOpenHandler === 'function') {
          win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        }
        if (typeof win.webContents.on === 'function') {
          win.webContents.on('will-navigate', (event) => {
            event.preventDefault();
          });
        }
      }

      let shown = false;
      const showWindow = () => {
        if (shown || this.generation !== gen || win.isDestroyed()) return;
        shown = true;
        if (typeof win.showInactive === 'function') {
          win.showInactive();
        } else {
          win.show();
        }
      };

      win.once('ready-to-show', showWindow);

      const html = buildIdentifyOverlayHtml({
        index: i + 1,
        display,
        probeStatus: snapshot.probeStatus,
        roles,
        locale,
      });
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      void Promise.resolve(win.loadURL(dataUrl))
        .then(() => {
          showWindow();
        })
        .catch(() => {
          // Ignore ERR_ABORTED when dismissed or replaced rapidly
        });
    }

    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.generation === gen) {
        this.dismiss();
      }
    }, durationMs);
    this.timer.unref?.();
  }

  dismiss(): void {
    this.generation += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const toClose = Array.from(this.windows);
    this.windows.clear();
    for (const win of toClose) {
      try {
        if (!win.isDestroyed()) {
          if (typeof win.destroy === 'function') {
            win.destroy();
          } else {
            win.close();
          }
        }
      } catch {
        // Ignore teardown race if window already destroyed
      }
    }
  }
}
