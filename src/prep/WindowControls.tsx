import { tr } from '../../electron/i18n';
import { api } from '../api';

export interface WindowControlsProps {
  appearance: 'light' | 'dark';
  maximized: boolean;
}

/**
 * Compact Windows / Linux window caption controls (Plan B1):
 * Three centered 28×28 rounded icon buttons aligned with the 52px topbar controls,
 * replacing the bulky 138×52 native titleBarOverlay while keeping native frameless
 * window corners, shadows, resize borders, and Aero Snap.
 */
export function WindowControls({ appearance, maximized }: WindowControlsProps) {
  return (
    <div
      className="win-controls no-drag"
      data-appearance={appearance}
      role="group"
      aria-label={tr('窗口控制')}
    >
      <button
        type="button"
        className="win-controls__btn"
        aria-label={tr('最小化')}
        title={tr('最小化')}
        onClick={() => void api.minimizeWindow?.()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <path d="M1.25 5.25H8.75" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
        </svg>
      </button>

      <button
        type="button"
        className="win-controls__btn"
        aria-label={maximized ? tr('还原窗口') : tr('最大化')}
        title={maximized ? tr('还原') : tr('最大化')}
        onClick={() => void api.toggleMaximizeWindow?.()}
      >
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <rect x="1.5" y="3" width="5.5" height="5.5" rx="0.9" stroke="currentColor" strokeWidth="1.1" />
            <path
              d="M3.2 3V2.2C3.2 1.81 3.51 1.5 3.9 1.5H7.8C8.19 1.5 8.5 1.81 8.5 2.2V6.1C8.5 6.49 8.19 6.8 7.8 6.8H7"
              stroke="currentColor"
              strokeWidth="1.1"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <rect x="1.5" y="1.5" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        )}
      </button>

      <button
        type="button"
        className="win-controls__btn win-controls__btn--close"
        aria-label={tr('关闭窗口')}
        title={tr('关闭')}
        onClick={() => void api.closeWindow?.()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <path
            d="M1.9 1.9L8.1 8.1M8.1 1.9L1.9 8.1"
            stroke="currentColor"
            strokeWidth="1.15"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}
