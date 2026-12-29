import { app, BrowserWindow } from 'electron';
import { existsSync } from 'fs';
import * as path from 'path';

export type PageName = 'hud' | 'prep' | 'listen' | 'stage' | 'mini' | 'pdf-render' | 'presenter';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

// Only allow PROMPTER_DEV_URL in unpackaged dev builds, and restrict it to loopback hosts.
export function resolveTrustedDevUrl(
  raw: string | undefined = process.env.PROMPTER_DEV_URL,
  isPackaged = Boolean(app?.isPackaged),
): URL | null {
  if (isPackaged || !raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return parsed;
  } catch {
    return null;
  }
}

// `npm run dev` serves the pages from Vite, so renderer edits show up without a restart;
// otherwise they are the files `vite build` left next to the compiled main process.
// If the Vite dev server exits while the app stays open, fall back to the built page instead of
// leaving newly opened windows (such as fullscreen Stage) stuck on a black screen.
export async function loadPage(window: Pick<BrowserWindow, 'loadURL' | 'loadFile' | 'isDestroyed'>, name: PageName, query: Record<string, string> = {}) {
  const fallbackFile = path.join(__dirname, 'renderer', `${name}.html`);
  const dev = resolveTrustedDevUrl();
  if (!dev) return window.loadFile(fallbackFile, { query });
  const url = new URL(`${name}.html`, dev);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  try {
    return await window.loadURL(url.href);
  } catch (err) {
    if (!window.isDestroyed() && existsSync(fallbackFile)) {
      console.warn(`[pages] dev server unavailable for ${url.href}, falling back to ${fallbackFile}`);
      return window.loadFile(fallbackFile, { query });
    }
    throw err;
  }
}
