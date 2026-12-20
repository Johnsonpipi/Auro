import { api } from '../api';

/**
 * Copy plain text to the system clipboard reliably in Electron.
 * Prefers the main-process native clipboard IPC (unaffected by Chromium's
 * permission handler, transient user-activation expiry after async awaits,
 * or file:// origin restrictions), and falls back to Web Clipboard API / execCommand.
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof api?.writeClipboardText === 'function') {
    try {
      await api.writeClipboardText(text);
      return;
    } catch {
      // Fall through to browser clipboard APIs.
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to legacy textarea copy.
    }
  }
  if (typeof document !== 'undefined' && document.body) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    try {
      textarea.focus();
      textarea.select();
      if (document.execCommand('copy')) {
        return;
      }
    } finally {
      document.body.removeChild(textarea);
    }
  }
  throw new Error('Clipboard write failed');
}
