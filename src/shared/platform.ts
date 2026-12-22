import { api } from '../api';

export type AppPlatform = 'darwin' | 'win32' | 'linux';

/**
 * Resolves the host desktop platform for window-chrome adaptation.
 * Prefers the Electron preload `api.platform` value and falls back safely to `navigator`.
 */
export function detectAppPlatform(): AppPlatform {
  const fromPreload = api?.platform;
  if (fromPreload === 'darwin' || fromPreload === 'win32' || fromPreload === 'linux') {
    return fromPreload;
  }
  if (typeof navigator !== 'undefined') {
    const raw = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
    if (raw.includes('mac')) return 'darwin';
    if (raw.includes('win')) return 'win32';
  }
  return 'darwin';
}

export function isMacPlatform(platform: AppPlatform = detectAppPlatform()): boolean {
  return platform === 'darwin';
}

export function isWindowsChrome(platform: AppPlatform = detectAppPlatform()): boolean {
  return platform !== 'darwin';
}

/**
 * Formats macOS-style shortcut notation (`⌘J`, `⇧⌘Z`, `⌘,`, `⌘↩`) for the active platform.
 * On macOS it returns the input verbatim; on Windows/Linux it maps modifiers to `Ctrl+` / `Shift+` / `Alt+`.
 */
export function formatShortcutLabel(
  macLabel: string,
  platform: AppPlatform = detectAppPlatform(),
): string {
  if (platform === 'darwin') return macLabel;
  let rest = macLabel;
  const parts: string[] = [];
  if (rest.includes('⌃')) {
    parts.push('Ctrl');
    rest = rest.replace(/⌃/g, '');
  }
  if (rest.includes('⌘')) {
    if (!parts.includes('Ctrl')) parts.push('Ctrl');
    rest = rest.replace(/⌘/g, '');
  }
  if (rest.includes('⌥')) {
    parts.push('Alt');
    rest = rest.replace(/⌥/g, '');
  }
  if (rest.includes('⇧')) {
    parts.push('Shift');
    rest = rest.replace(/⇧/g, '');
  }
  rest = rest.replace(/↩/g, 'Enter').trim();
  if (rest) parts.push(rest);
  return parts.join('+');
}
