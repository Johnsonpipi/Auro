// Shared blocking-overlay detector for global keyboard/Escape/shortcut guards across Studio, Wiki, and Prep shell.

export const BLOCKING_MODAL_OVERLAY_SELECTOR = [
  '.global-search[open]',
  '.settings-modal-backdrop',
  '.tpl-modal-backdrop',
  '.ast-modal-backdrop',
  '.wk-ed-sheet-backdrop',
  '.ant-modal-wrap:not([style*="display: none"])',
  '.ant-modal-root .ant-modal',
  '.ant-drawer-open',
].join(', ');

export const BLOCKING_POPUP_OVERLAY_SELECTOR = [
  '.ant-popover:not(.ant-popover-hidden)',
  '.ant-dropdown:not(.ant-dropdown-hidden)',
  '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
  '.ast-select-menu',
  '[role="listbox"]',
].join(', ');

function isHiddenByInlineOrAttr(el: Element): boolean {
  if (el.hasAttribute?.('hidden')) return true;
  const styleAttr = el.getAttribute?.('style');
  if (styleAttr) {
    if (/(?:^|;)\s*display\s*:\s*none\b/i.test(styleAttr)) return true;
    if (/(?:^|;)\s*visibility\s*:\s*hidden\b/i.test(styleAttr)) return true;
  }
  return false;
}

export function isOverlayElementVisible(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (isHiddenByInlineOrAttr(cur)) return false;
    cur = cur.parentElement;
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    } catch {
      /* ignore non-standard DOM stubs */
    }
  }
  if (typeof el.getClientRects === 'function') {
    return el.getClientRects().length > 0;
  }
  return true;
}

export interface BlockingOverlayOptions {
  /** Whether transient popovers, dropdowns, select menus, and listboxes also block shortcuts (default: true). */
  includePopups?: boolean;
  /** Optional root container to query instead of `document` (useful for tests). */
  root?: ParentNode | null;
}

/**
 * Returns `true` when any visible blocking modal, drawer, settings/template/editorial sheet backdrop,
 * or (by default) transient popup overlay is open and should absorb Escape / global hotkeys.
 */
export function hasBlockingOverlayOpen(options?: BlockingOverlayOptions): boolean {
  const root = options?.root ?? (typeof document !== 'undefined' ? document : null);
  if (!root || typeof root.querySelectorAll !== 'function') return false;

  const modals = root.querySelectorAll(BLOCKING_MODAL_OVERLAY_SELECTOR);
  for (let i = 0; i < modals.length; i += 1) {
    if (isOverlayElementVisible(modals[i])) return true;
  }

  if (options?.includePopups !== false) {
    const popups = root.querySelectorAll(BLOCKING_POPUP_OVERLAY_SELECTOR);
    for (let i = 0; i < popups.length; i += 1) {
      if (isOverlayElementVisible(popups[i])) return true;
    }
  }

  return false;
}
