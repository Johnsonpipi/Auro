import { randomUUID } from 'crypto';
import { app, BrowserWindow, clipboard, Display, dialog, globalShortcut, ipcMain, Menu, Notification, protocol, screen, session, shell } from 'electron';
import { uiLocale, subscribeUiLocale, tr } from './i18n';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { AssetLibraryService } from './asset-service';
import { resolveDefaultVisionRuntimeConfig } from './asset-vision';
import { listBuiltinIconSummaries } from './builtin-icons';
import { BRIEF_EXTENSIONS } from './brief-reader';
import { listStudioAgentModels, reapActiveCliProcesses, testStudioAgentChannel } from './codex-cli';
import { isPdfPath, samePresentation, showsDeck } from './deck-match';
import { clearDeckDeleted, deckIdFor, findDeckFor, isSafeDeckId, listDecks } from './deck-store';
import {
  classifyDisplayChange,
  DisplayChangeKind,
  DisplayMirrorProbe,
  findInternalDisplay,
  hasOverlappingDisplayBounds,
  probeDisplayMirroring,
  resolveMirrorFuseState,
} from './displays';
import { sanitizeDialogFilename, TEMPLATE_SOURCE_EXTENSIONS, WIKI_CHAT_IMAGE_EXTENSIONS } from './file-formats';
import { landingDock } from './hud-move';
import { listModels, pingModel } from './llm';
import { SUPPORTED_IMPORT_AUDIO_EXTS } from './meeting-audio';
import { installMeetingMediaProtocolHandler } from './meeting-media';
import { MEETING_MEDIA_SCHEME } from './meeting-store';
import { MeetingService } from './meeting-service';
import { PowerPointBridge } from './ppt-bridge';
import { openInPowerPoint, startSlideShow } from './ppt-export';
import { Pacer } from './pacer';
import { DeckScriptService } from './deck-script-service';
import { PrepService } from './prep-service';
import { listRehearsals, removeRehearsal } from './rehearsal-store';
import {
  assetAutoTagEnabled,
  coachSettings,
  consoleSettings,
  flushSettingsWrites,
  hasStoredConsolePrefs,
  hudAppearance,
  loadSettings,
  paceSettings,
  prompterSettings,
  setShortcutStatus,
  shortcutBindings,
  updateSettings,
} from './settings';
import { createDefaultShortcutStatus, SHORTCUT_ACTION_IDS, toPlatformAccelerator } from './shortcuts';
import { canPresentInStage, StagePlayer } from './stage';
import { testImageGenChannel } from './studio-image';
import { invalidateStyleCache, setCustomStylesRoot } from './ppt-styles';
import { setCustomPlaybooksRoot } from './studio-playbooks';
import { installStudioProtocolHandler, STUDIO_SCHEME } from './studio-protocol';
import {
  HUB_ALL_EXTENSIONS,
  HUB_DOC_EXTENSIONS,
  HUB_IMAGE_EXTENSIONS,
  HUB_VIDEO_EXTENSIONS,
  StudioService,
} from './studio-service';
import { loadStudioProject, studioDeckHtmlPath } from './studio-store';
import { Follower, type FollowTarget } from './follower';
import { encodeWav, transcribe } from './transcriber';
import { listTtsVoicesAsync, synthesizeScriptSpeech, testTtsChannel } from './tts-service';
import { clearStorageCategory, getStorageOverview, openAppDataDirectory, type DataManagerOptions } from './data-manager';
import {
  clampMiniHeight,
  dragMiniBounds,
  MINI_DEFAULT_HEIGHT,
  MINI_WIDTH,
  type MiniPoint,
  resolveMiniBounds,
} from './mini-controller';
import { loadPage, resolveTrustedDevUrl } from './pages';
import {
  buildPresenterSlides,
  resolveNextVisibleSlide,
} from './presenter-state';
import { PresenterConsoleWindow } from './presenter-window';
import {
  applyClosePresenterConsole,
  applyCollapseToMini,
  applyExpandFromMini,
  applyMirrorFusedRecovery,
  applyPresentationTransition,
  applySetDualSurface,
  applySetPrompterVisible,
  applySwapDisplays,
  applyToggleClickThrough,
  applyTogglePrompter,
  createRuntimeControlState,
  deriveDisplayContext,
  type DerivedContext,
  type PresentationPlayer,
  type ResolvedVisibility,
  resolveSafeOverlayDisplay,
  resolveWindowVisibility,
} from './window-visibility';
import { prepWindowBounds, rememberPrepWindow } from './window-state';
import { WikiService } from './wiki-service';
import {
  AssetBatchUpdatePatch,
  AssetIngestBytesPayload,
  AssetKind,
  AssetReplaceFileSource,
  AssetScope,
  AssetUpdateMetaPatch,
  AudioClip,
  BuiltinIconSummary,
  CardMode,
  ConsoleSettings,
  Deck,
  DeckBrief,
  DeckPrepareOptions,
  DeckScriptInterjectParams,
  DeckScriptSendChatParams,
  HudDock,
  HudScreen,
  HudStatus,
  IconColorMode,
  ImageGenProvider,
  LiveState,
  LlmCheckOptions,
  LogoVariant,
  MemoryCandidate,
  PcmChunkPayload,
  PptState,
  PptStyleId,
  PrepState,
  PresenterState,
  SettingsPatch,
  ShortcutActionId,
  ShortcutStatusMap,
  SlideCards,
  SlideTrim,
  StudioAgentEngine,
  StudioChatChannel,
  StudioInterjectParams,
  StudioOutline,
  StudioProject,
  StudioReplaceSlideIconTarget,
  StudioGenerateScriptsOptions,
  StudioScriptRewriteAction,
  StudioImportPptxOptions,
  StudioSendChatParams,
  StudioStartFromHubParams,
  WikiChatModelSelection,
  WikiChatScope,
  WikiChatSendParams,
  WikiPageSlug,
  WikiPathTarget,
  WikiQaDraft,
} from './types';

const ALLOWED_LAUNCH_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'SILICONFLOW_API_KEY',
  'PROMPTER_DEV_URL',
]);

// The shell's API keys, left by scripts/start.mjs because macOS `open` doesn't pass the environment on.
function takeLaunchEnv() {
  const file = path.join(__dirname, 'launch-env.json');
  if (!existsSync(file)) {
    if (app.isPackaged) delete process.env.PROMPTER_DEV_URL;
    return;
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (key === 'PROMPTER_DEV_URL' && app.isPackaged) continue;
        if (ALLOWED_LAUNCH_ENV_KEYS.has(key) && typeof value === 'string') {
          process.env[key] = value;
        }
      }
    }
  } catch {
    // started some other way or malformed launch-env.json; still remove the file below
  } finally {
    if (app.isPackaged) delete process.env.PROMPTER_DEV_URL;
    try {
      rmSync(file, { force: true });
    } catch {
      // best-effort cleanup
    }
  }
}
takeLaunchEnv();

process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err);
});
// Select the profile before taking the instance lock. Both npm start and npm run dev
// are unpackaged, even when Vite isn't running. Never seed from the installed profile on startup.
const userData = path.join(app.getPath('appData'), app.isPackaged ? 'stealth-prompter-copilot' : 'auro-dev');
const appName = app.isPackaged ? 'Auro' : 'Auro Dev';
app.setName(appName);
if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId(app.isPackaged ? 'com.auro.desktop' : 'com.auro.desktop.dev');
}
app.setPath('userData', userData);
if (!app.isPackaged) app.setPath('sessionData', userData);

// Track shutdown & post-init readiness early so single-instance exits and pre-ready quit signals never race startup.
let quitting = false;
let startupReady = false;
let screenListenersAttached = false;

// Only one instance per profile.
const hasSingleInstanceLock =
  typeof app.requestSingleInstanceLock === 'function' ? app.requestSingleInstanceLock() : true;
if (!hasSingleInstanceLock) {
  quitting = true;
  app.quit();
} else {
  app.on('second-instance', () => {
    if (quitting || !startupReady) return;
    expandFromMini();
  });
}

// Electron requires a single synchronous registerSchemesAsPrivileged() call before app.whenReady().
protocol.registerSchemesAsPrivileged([
  {
    scheme: STUDIO_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: MEETING_MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: false,
      corsEnabled: false,
      stream: true,
    },
  },
]);

const RENDERER_DIR = path.resolve(__dirname, 'renderer');
let cachedRendererRealDir: string | null = null;

function safeRealpathNative(targetPath: string): string | null {
  try {
    const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
    return fn(targetPath);
  } catch {
    return null;
  }
}

function getTrustedRendererDirs(): string[] {
  if (cachedRendererRealDir === null) {
    const resolved = safeRealpathNative(RENDERER_DIR);
    if (resolved) cachedRendererRealDir = resolved;
  }
  return cachedRendererRealDir && cachedRendererRealDir !== RENDERER_DIR
    ? [RENDERER_DIR, cachedRendererRealDir]
    : [RENDERER_DIR];
}

export function isFilePathInsideTrustedDirs(
  filePath: string,
  trustedDirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const sep = pathMod.sep;
  const normalizeForCompare = (p: string) => {
    const resolved = pathMod.resolve(p);
    const stripped = resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
    return platform === 'win32' ? stripped.toLowerCase() : stripped;
  };
  const candidates = [normalizeForCompare(filePath)];
  if (platform === process.platform) {
    const realFile = safeRealpathNative(filePath);
    if (realFile) {
      const realNorm = normalizeForCompare(realFile);
      if (!candidates.includes(realNorm)) candidates.push(realNorm);
    }
  }
  const normDirs = trustedDirs.map(normalizeForCompare);
  return candidates.every((candidate) =>
    normDirs.some((dir) => {
      const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
      return candidate.startsWith(prefix);
    }),
  );
}

export function isTrustedAppUrl(
  rawUrl: string | undefined | null,
  opts?: { rendererDirs?: readonly string[]; platform?: NodeJS.Platform },
): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'file:') {
    try {
      const plat = opts?.platform ?? process.platform;
      const filePath = fileURLToPath(parsed, plat === 'win32' ? { windows: true } : undefined);
      return isFilePathInsideTrustedDirs(filePath, opts?.rendererDirs ?? getTrustedRendererDirs(), plat);
    } catch {
      return false;
    }
  }
  const devUrl = resolveTrustedDevUrl();
  if (devUrl && parsed.origin === devUrl.origin) {
    return true;
  }
  return false;
}

function isStudioUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl) return false;
  try {
    return new URL(rawUrl).protocol === `${STUDIO_SCHEME}:`;
  } catch {
    return false;
  }
}

function isTrustedAppFrame(frame: Electron.WebFrameMain | null | undefined): boolean {
  return Boolean(frame && frame.parent === null && isTrustedAppUrl(frame.url));
}

export function parseAllowedExternalUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === 'https:') {
    return parsed.hostname ? parsed.href : null;
  }
  if (parsed.protocol === 'mailto:') {
    return parsed.pathname.trim().length > 0 ? parsed.href : null;
  }
  return null;
}

function sendTo(win: BrowserWindow | null, channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, ...args);
  }
}

const HUD_MIN_HEIGHT = 90;
const HUD_MAX_HEIGHT = 380; // at the default 15px text; grows with the text size

// Launch with `--no-stealth` to compare captures with content protection turned off.
let stealth = !process.argv.includes('--no-stealth');
// Testing only: keep the HUD visible in mirror mode (it WILL show on the projector).
const mirrorFuseEnabled = !process.argv.includes('--no-mirror-fuse');
let runtimeState = createRuntimeControlState();
let presentationActive = false;
let presentationPlayer: PresentationPlayer = 'none';
let mirrorFused = false;
let mode: CardMode = 'verbatim'; // initialized from settings.prompter.mode on startup
let bridgePpt: PptState = { kind: 'none' };
let pdfSlide = 1;
let lastPrepDeckId: string | null = null;
let lastStageActive = false;
let lastBridgePptKind: PptState['kind'] = 'none';
let ppt: PptState = { kind: 'none' };
let cardsHud: BrowserWindow | null = null;
let hudHeight = 170;
let prepWindow: BrowserWindow | null = null;
let miniWindow: BrowserWindow | null = null;
let miniHeight = MINI_DEFAULT_HEIGHT;
let miniCustomPos: MiniPoint | null = null;
let miniDrag: { pointer: MiniPoint; window: MiniPoint } | null = null;
let lastMiniMeetingDefaultMode: 'online' | 'offline' | undefined;
// The prepared deck for whatever PowerPoint or the built-in stage is showing, which need not be the one open in the prep window.
let liveDeck: Deck | null = null;
let liveDeckIsStudioPreview = false;
let bridgeDeckLookupPath: string | null = null;

function setLiveDeck(deck: Deck | null, isStudioPreview = false, matchedBridgePath: string | null = null) {
  liveDeck = deck;
  liveDeckIsStudioPreview = Boolean(deck && isStudioPreview);
  bridgeDeckLookupPath = matchedBridgePath;
}

function isStudioLivePreviewDeck(deck: Deck | null): boolean {
  if (!deck) return false;
  if (liveDeckIsStudioPreview && deck === liveDeck) return true;
  return Boolean(
    deck.studio?.htmlPath &&
      samePresentation(path.resolve(deck.sourcePath), path.resolve(deck.studio.htmlPath)),
  );
}

const bridge = new PowerPointBridge();
const wiki = new WikiService();
let wikiInitSucceeded = false;
const assets = new AssetLibraryService({
  listValidWikiIds: async () => (wikiInitSucceeded ? new Set(wiki.state().wikis.map((w) => w.id)) : null),
  resolveWikiName: (wikiId) => {
    if (!wikiId) return undefined;
    return wiki.state().wikis.find((w) => w.id === wikiId)?.name;
  },
});

function syncAssetVisionConfig(): void {
  assets.configureVision({
    autoTag: assetAutoTagEnabled(),
    configProvider: resolveDefaultVisionRuntimeConfig,
  });
}
const prep = new PrepService();
const deckScript = new DeckScriptService(prep);
const studio = new StudioService({ assets });
function currentVisibility(): { ctx: DerivedContext; resolved: ResolvedVisibility } {
  const displays = screen.getAllDisplays().map((d) => ({ id: d.id, internal: d.internal }));
  const effectiveActive =
    stage.active || (presentationActive && presentationPlayer === 'powerpoint');
  const effectivePlayer: PresentationPlayer = stage.active
    ? 'stage'
    : effectiveActive
      ? 'powerpoint'
      : 'none';
  const display = deriveDisplayContext({
    displays,
    mirrorFused,
    optimisticHideActive,
    swapped: runtimeState.swapped,
    player: effectivePlayer,
  });
  const ctx: DerivedContext = {
    presentation: {
      active: effectiveActive,
      player: effectivePlayer,
    },
    display,
    stealth,
  };
  return { ctx, resolved: resolveWindowVisibility(ctx, runtimeState) };
}

const preload = path.join(__dirname, 'preload.js');
const stage = new StagePlayer({
  preload,
  getReferenceWindow: () => prepWindow,
  getPreferredDisplay: () => {
    const displays = screen.getAllDisplays();
    const effectivePlayer: PresentationPlayer = stage.active
      ? 'stage'
      : presentationPlayer;
    const display = deriveDisplayContext({
      displays: displays.map((d) => ({ id: d.id, internal: d.internal })),
      mirrorFused,
      optimisticHideActive: false,
      swapped: runtimeState.swapped,
      player: effectivePlayer,
    });
    const targetId = display.stageDisplayId;
    if (targetId === null) return null;
    return displays.find((d) => d.id === targetId) ?? null;
  },
  getMirrorFused: () => mirrorFused,
  shouldYieldFocus: () => currentVisibility().resolved.showPresenterConsole,
  onModeShortcut: (nextMode) => setMode(nextMode),
});
const presenterWin = new PresenterConsoleWindow({
  preload,
  getIconPath: resolveWindowsWindowIconPath,
  getInitialState: () => presenterState(),
  onUserClosed: () => {
    if (!quitting && stage.active) {
      runtimeState = applyClosePresenterConsole(runtimeState);
      placeHuds();
      if (!miniDrag) placeMiniWindow();
      applyVisibility(true);
      pushHudStatus();
      pushLiveState();
    }
  },
});
const pacer = new Pacer(() => ({ ppt, deck: currentDeck() }));
const meeting = new MeetingService({ preload, page: 'listen' }, wiki);
const follower = new Follower({ preload, page: 'listen' });
let deckLookupSeq = 0;

function isKnownAppWebContents(contents: Electron.WebContents): boolean {
  return Boolean(
    (prepWindow && !prepWindow.isDestroyed() && prepWindow.webContents === contents) ||
      (cardsHud && !cardsHud.isDestroyed() && cardsHud.webContents === contents) ||
      (miniWindow && !miniWindow.isDestroyed() && miniWindow.webContents === contents) ||
      presenterWin.isSender(contents) ||
      stage.isStageSender(contents) ||
      follower.isListener(contents) ||
      meeting.isListener(contents),
  );
}

function isAllowedNavigation(contents: Electron.WebContents, rawUrl: string, isMainFrame: boolean): boolean {
  if (rawUrl === 'about:blank') return true;
  if (isTrustedAppUrl(rawUrl)) return true;
  if (isStudioUrl(rawUrl)) {
    // Allow studio:// inside subframes (preview/stage iframes) and inside hidden deck inspector windows,
    // while preventing main app windows from being navigated to studio:// at top level.
    return !isMainFrame || !isKnownAppWebContents(contents);
  }
  return false;
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  contents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(contents, url, true)) {
      console.warn(`[security] blocked top-level navigation to ${url}`);
      event.preventDefault();
    }
  });
  contents.on('will-frame-navigate', (details) => {
    if (!isAllowedNavigation(contents, details.url, details.isMainFrame)) {
      console.warn(`[security] blocked ${details.isMainFrame ? 'main-frame' : 'subframe'} navigation to ${details.url}`);
      details.preventDefault();
    }
  });
  contents.on('will-redirect', (details) => {
    if (!isAllowedNavigation(contents, details.url, details.isMainFrame)) {
      console.warn(`[security] blocked redirect to ${details.url}`);
      details.preventDefault();
    }
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

prep.setWikiService(wiki);
prep.setStudioWriteback((studioId, patch) => studio.applyPrepWriteback(studioId, patch));
studio.setWikiService(wiki);
studio.setAssetLibraryService(assets);
wiki.onWikiDeleted((wikiId, wikiName) => assets.handleWikiDeleted(wikiId, wikiName));

const EDGE_GAP = 4;
const DOCK_NAMES: Record<HudDock, string> = { get top() { return tr('顶部'); }, get bottom() { return tr('底部'); }, get left() { return tr('左侧'); }, get right() { return tr('右侧'); } };

// The screen it was put on while that is connected; otherwise back to the laptop's top centre,
// right under the camera, which keeps the gaze close to the lens.
// During dual-extended shows, `safeOverlayDisplayId` overrides any saved display that maps onto `stageDisplayId`.
function hudPlacement(): { display: Display; dock: HudDock } {
  const { displayId, dock } = hudAppearance();
  const displays = screen.getAllDisplays();
  const internal = findInternalDisplay();
  const saved = displayId === null ? internal : displays.find((d) => d.id === displayId);
  const { ctx, resolved } = currentVisibility();
  const baseDisplay = saved ?? internal;
  const baseDock: HudDock = saved ? dock : 'top';
  const safeDisplay = resolveSafeOverlayDisplay(baseDisplay, displays, internal, ctx, resolved);
  return { display: safeDisplay, dock: baseDock };
}

function hudBounds() {
  const { width } = hudAppearance();
  const { display, dock } = hudPlacement();
  const maxH = hudMaxHeight();
  const height = Math.min(hudHeight, maxH);
  const a = display.workArea;
  const centreX = a.x + Math.round((a.width - width) / 2);
  // At the sides, anchor vertically against a steady reference height so cards don't jump as slides vary.
  const sideAnchorH = Math.min(maxH, Math.max(height, 420));
  const middleY = a.y + Math.max(EDGE_GAP, Math.round((a.height - sideAnchorH) / 2));
  const spot = {
    top: { x: centreX, y: a.y + EDGE_GAP },
    bottom: { x: centreX, y: a.y + a.height - height - EDGE_GAP },
    left: { x: a.x + EDGE_GAP, y: middleY },
    right: { x: a.x + a.width - width - EDGE_GAP, y: middleY },
  }[dock];
  const x = Math.max(a.x, Math.min(a.x + a.width - width, spot.x));
  const y = Math.max(a.y, Math.min(a.y + a.height - height, spot.y));
  return { x, y, width, height };
}

function placeHuds(animate = false) {
  if (!drag && cardsHud && !cardsHud.isDestroyed()) {
    cardsHud.setBounds(hudBounds(), animate);
  }
}

function dragLanding(): { display: Display; dock: HudDock } {
  const displays = screen.getAllDisplays();
  const internal = findInternalDisplay();
  const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { ctx, resolved } = currentVisibility();
  const display = resolveSafeOverlayDisplay(cursorDisplay, displays, internal, ctx, resolved);
  const elsewhere = display.id !== drag?.screenId;
  return { display, dock: landingDock(cardsHud!.getBounds(), display.workArea, elsewhere) };
}

function landHud(display: Display, dock: HudDock) {
  const displayId = display.id === findInternalDisplay().id ? null : display.id;
  void updateSettings({ hud: { dock, displayId } })
    .then(() => {
      prep.settingsChanged();
      placeHuds(true);
      if (!miniDrag) placeMiniWindow();
      pushHudStatus();
      pushLiveState();
    })
    .catch((err) => {
      console.error('[hud] failed to save landed dock:', err);
    });
}

function screenName(display: Display) {
  return display.id === findInternalDisplay().id ? tr('笔记本屏幕') : display.label || tr('外接屏');
}

function hudScreen(): HudScreen {
  const { display } = hudPlacement();
  const internal = display.id === findInternalDisplay().id;
  return { internal, name: screenName(display) };
}

// The cards need room for a line of time hints when the deck is timed.
// In verbatim mode, the full script is displayed directly without voice-follow scrolling,
// so allow the window to expand up to 85% of the screen work area height.
function hudMaxHeight() {
  const base = HUD_MAX_HEIGHT + (pacer.paced ? 44 : 0);
  const scaled = Math.round((base * hudAppearance().fontSize) / 15);
  const { display } = hudPlacement();
  const screenCap = Math.max(HUD_MIN_HEIGHT, display.workArea.height - EDGE_GAP * 2);
  if (mode === 'verbatim') {
    return Math.min(screenCap, Math.max(scaled, Math.round(screenCap * 0.85)));
  }
  return Math.min(screenCap, scaled);
}

const HUD_CRASH_WINDOW_MS = 10_000;
const HUD_MAX_AUTO_RECREATE = 3;
const hudCrashTimestamps: number[] = [];
let hudRecreateTimer: NodeJS.Timeout | undefined;

function clearHudRecreateTimer() {
  if (hudRecreateTimer) {
    clearTimeout(hudRecreateTimer);
    hudRecreateTimer = undefined;
  }
}

function isHudAutoRecreateTripped(now = Date.now()): boolean {
  while (hudCrashTimestamps.length > 0 && now - hudCrashTimestamps[0] > HUD_CRASH_WINDOW_MS) {
    hudCrashTimestamps.shift();
  }
  return hudCrashTimestamps.length > HUD_MAX_AUTO_RECREATE;
}

function resetHudCrashBreaker() {
  hudCrashTimestamps.length = 0;
  clearHudRecreateTimer();
}

function configureOverlayWindow(win: BrowserWindow) {
  win.setContentProtection(stealth); // NSWindow.sharingType = .none on macOS, WDA_EXCLUDEFROMCAPTURE on Windows
  win.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') {
    // skipTransformProcessType keeps the Dock icon, which the prep window needs.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  } else if (typeof win.setVisibleOnAllWorkspaces === 'function') {
    win.setVisibleOnAllWorkspaces(true);
  }
}

function createHud() {
  if (quitting) return;
  if (cardsHud && !cardsHud.isDestroyed()) return;
  clearHudRecreateTimer();
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    ...hudBounds(),
    ...(isMac ? { type: 'panel' as const, hiddenInMissionControl: true, acceptFirstMouse: true } : {}), // NSPanel floats over full-screen macOS apps; Windows uses alwaysOnTop('screen-saver')
    focusable: false, // never steals focus from PowerPoint, so the clicker keeps working
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    fullscreenable: false, // prevent macOS from promoting this panel into its own black Fullscreen Space
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  cardsHud = win;
  configureOverlayWindow(win);
  win.setIgnoreMouseEvents(runtimeState.hudClickThrough);
  void loadPage(win, 'hud', {}).catch((err) => {
    if (!win.isDestroyed()) console.warn('[hud] loadPage failed:', err);
  });
  win.once('ready-to-show', () => applyVisibility());
  win.webContents.on('did-finish-load', pushHudStatus);
  win.webContents.on('render-process-gone', (_event, details) => {
    console.warn(`[hud] renderer process gone (${details?.reason ?? 'unknown'}); destroying for recovery`);
    if (cardsHud === win) {
      cardsHud = null;
      drag = null;
      dragTarget = null;
    }
    if (!win.isDestroyed()) win.destroy();
    const now = Date.now();
    while (hudCrashTimestamps.length > 0 && now - hudCrashTimestamps[0] > HUD_CRASH_WINDOW_MS) {
      hudCrashTimestamps.shift();
    }
    hudCrashTimestamps.push(now);
    if (hudCrashTimestamps.length > HUD_MAX_AUTO_RECREATE) {
      clearHudRecreateTimer();
      console.warn(
        `[hud] renderer crashed ${hudCrashTimestamps.length} times within ${HUD_CRASH_WINDOW_MS}ms; pausing auto-recreate until manually toggled`,
      );
      return;
    }
    if (!quitting && currentVisibility().resolved.showFloatingHud) {
      clearHudRecreateTimer();
      const delayMs = 150 * 2 ** (hudCrashTimestamps.length - 1);
      hudRecreateTimer = setTimeout(() => {
        hudRecreateTimer = undefined;
        if (!quitting && !cardsHud && currentVisibility().resolved.showFloatingHud) {
          createHud();
        }
      }, delayMs);
      hudRecreateTimer.unref?.();
    }
  });
  win.on('closed', () => {
    if (cardsHud === win) {
      cardsHud = null;
      drag = null;
      dragTarget = null;
    }
  });
}

function isCardsHudSender(sender: Electron.WebContents): boolean {
  return cardsHud !== null && !cardsHud.isDestroyed() && cardsHud.webContents === sender;
}

const MINI_POS_STATE_VERSION = 1;
const miniPosFile = () => path.join(app.getPath('userData'), 'mini-window-state.json');
let miniPosSaveTimer: NodeJS.Timeout | undefined;

function clearMiniPosSaveTimer() {
  if (miniPosSaveTimer) {
    clearTimeout(miniPosSaveTimer);
    miniPosSaveTimer = undefined;
  }
}

function loadSavedMiniCustomPos(): MiniPoint | null {
  try {
    const raw = JSON.parse(readFileSync(miniPosFile(), 'utf8')) as unknown;
    const saved =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as { version?: unknown; x?: unknown; y?: unknown })
        : null;
    if (
      saved &&
      saved.version === MINI_POS_STATE_VERSION &&
      typeof saved.x === 'number' &&
      Number.isFinite(saved.x) &&
      typeof saved.y === 'number' &&
      Number.isFinite(saved.y)
    ) {
      return { x: Math.round(saved.x), y: Math.round(saved.y) };
    }
  } catch {
    // First launch or unreadable file
  }
  return null;
}

function persistMiniCustomPosNow(pos: MiniPoint | null): void {
  if (!pos) return;
  const target = miniPosFile();
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(
      tmp,
      JSON.stringify({ version: MINI_POS_STATE_VERSION, x: Math.round(pos.x), y: Math.round(pos.y) }),
    );
    renameSync(tmp, target);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
  }
}

function scheduleSaveMiniCustomPos(pos: MiniPoint | null): void {
  clearMiniPosSaveTimer();
  if (!pos) return;
  const snapshot = { x: Math.round(pos.x), y: Math.round(pos.y) };
  miniPosSaveTimer = setTimeout(() => {
    miniPosSaveTimer = undefined;
    persistMiniCustomPosNow(snapshot);
  }, 350);
  miniPosSaveTimer.unref?.();
}

function miniWorkAreaInfo(): { workArea: Electron.Rectangle; redirected: boolean } {
  const displays = screen.getAllDisplays();
  const internal = findInternalDisplay();
  const { ctx, resolved } = currentVisibility();
  const candidate = miniCustomPos
    ? screen.getDisplayMatching({
        x: miniCustomPos.x,
        y: miniCustomPos.y,
        width: MINI_WIDTH,
        height: miniHeight,
      })
    : hudPlacement().display;
  const safeDisplay = resolveSafeOverlayDisplay(candidate, displays, internal, ctx, resolved);
  return {
    workArea: safeDisplay.workArea,
    redirected: Boolean(miniCustomPos && candidate && safeDisplay.id !== candidate.id),
  };
}

function miniWorkArea(): Electron.Rectangle {
  return miniWorkAreaInfo().workArea;
}

function miniBounds() {
  const { workArea, redirected } = miniWorkAreaInfo();
  const bounds = resolveMiniBounds(redirected ? null : miniCustomPos, miniHeight, workArea);
  if (miniCustomPos && !redirected) {
    miniCustomPos = { x: bounds.x, y: bounds.y };
  }
  return bounds;
}

function placeMiniWindow() {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  miniWindow.setBounds(miniBounds());
}

const MINI_CRASH_WINDOW_MS = 10_000;
const MINI_MAX_AUTO_RECREATE = 3;
const miniCrashTimestamps: number[] = [];
let miniRecreateTimer: NodeJS.Timeout | undefined;

function clearMiniRecreateTimer() {
  if (miniRecreateTimer) {
    clearTimeout(miniRecreateTimer);
    miniRecreateTimer = undefined;
  }
}

function isMiniAutoRecreateTripped(now = Date.now()): boolean {
  while (miniCrashTimestamps.length > 0 && now - miniCrashTimestamps[0] > MINI_CRASH_WINDOW_MS) {
    miniCrashTimestamps.shift();
  }
  return miniCrashTimestamps.length > MINI_MAX_AUTO_RECREATE;
}

function resetMiniCrashBreaker() {
  miniCrashTimestamps.length = 0;
  clearMiniRecreateTimer();
}

function createMiniWindow() {
  if (quitting) return;
  if (miniWindow && !miniWindow.isDestroyed()) return;
  clearMiniRecreateTimer();
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    ...miniBounds(),
    ...(isMac ? { type: 'panel' as const, hiddenInMissionControl: true, acceptFirstMouse: true } : {}), // NSPanel floats over full-screen PowerPoint and StagePlayer on macOS
    focusable: false, // never steals keyboard focus from PowerPoint or StagePlayer
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    resizable: false,
    fullscreenable: false, // prevent macOS from promoting the mini panel into its own black Fullscreen Space
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  miniWindow = win;
  configureOverlayWindow(win);
  void loadPage(win, 'mini').catch((err) => {
    if (!win.isDestroyed()) console.warn('[mini] loadPage failed:', err);
  });
  win.once('ready-to-show', () => applyVisibility(true));
  win.webContents.on('did-finish-load', () => {
    const prepSnapshot = prep.state();
    lastMiniMeetingDefaultMode = prepSnapshot.settings?.coach?.meetingDefaultMode;
    sendTo(win, 'live-state', liveState());
    sendTo(win, 'meeting-state', meeting.state());
    sendTo(win, 'pace-state', pacer.state());
    sendTo(win, 'prep-state', prepSnapshot);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.warn(`[mini] renderer process gone (${details?.reason ?? 'unknown'}); destroying for recovery`);
    if (miniWindow === win) {
      miniWindow = null;
      miniDrag = null;
      lastMiniMeetingDefaultMode = undefined;
    }
    if (!win.isDestroyed()) win.destroy();
    const now = Date.now();
    while (miniCrashTimestamps.length > 0 && now - miniCrashTimestamps[0] > MINI_CRASH_WINDOW_MS) {
      miniCrashTimestamps.shift();
    }
    miniCrashTimestamps.push(now);
    if (miniCrashTimestamps.length > MINI_MAX_AUTO_RECREATE) {
      clearMiniRecreateTimer();
      console.warn(
        `[mini] renderer crashed ${miniCrashTimestamps.length} times within ${MINI_CRASH_WINDOW_MS}ms; restoring main window`,
      );
      if (!quitting) expandFromMini();
      return;
    }
    if (!quitting && currentVisibility().resolved.showMiniController) {
      clearMiniRecreateTimer();
      const delayMs = 150 * 2 ** (miniCrashTimestamps.length - 1);
      miniRecreateTimer = setTimeout(() => {
        miniRecreateTimer = undefined;
        if (!quitting && !miniWindow && currentVisibility().resolved.showMiniController) {
          createMiniWindow();
        }
      }, delayMs);
      miniRecreateTimer.unref?.();
    }
  });
  win.on('closed', () => {
    if (miniWindow === win) {
      miniWindow = null;
      miniDrag = null;
      lastMiniMeetingDefaultMode = undefined;
    }
  });
}

function syncMiniPrepState(state: PrepState) {
  const target = miniWindow;
  if (!target || target.isDestroyed() || target.webContents.isDestroyed()) {
    lastMiniMeetingDefaultMode = undefined;
    return;
  }
  const nextMode = state.settings?.coach?.meetingDefaultMode;
  if (!nextMode || nextMode === lastMiniMeetingDefaultMode) return;
  lastMiniMeetingDefaultMode = nextMode;
  sendTo(target, 'prep-state', state);
}

const PREP_CRASH_WINDOW_MS = 10_000;
const PREP_MAX_AUTO_RECREATE = 3;
const prepCrashTimestamps: number[] = [];
let prepRecreateTimer: NodeJS.Timeout | undefined;

function clearPrepRecreateTimer() {
  if (prepRecreateTimer) {
    clearTimeout(prepRecreateTimer);
    prepRecreateTimer = undefined;
  }
}

function resetPrepCrashBreaker() {
  prepCrashTimestamps.length = 0;
  clearPrepRecreateTimer();
}

let prepHidePending = false;

function hidePrepWindowSafely() {
  const win = prepWindow;
  if (!win || win.isDestroyed()) {
    prepHidePending = false;
    return;
  }
  if (process.platform === 'darwin' && win.isFullScreen()) {
    // Hiding a macOS native fullscreen window directly leaves an orphaned black Fullscreen Space.
    prepHidePending = true;
    win.setFullScreen(false);
    return;
  }
  prepHidePending = false;
  win.hide();
}

function resolveWindowsWindowIconPath(): string | undefined {
  if (process.platform === 'darwin') return undefined;
  const candidates = [
    path.join(process.resourcesPath, 'auro.ico'),
    path.join(process.resourcesPath, 'auro.png'),
    path.resolve(__dirname, '..', 'assets', 'icon', 'auro.ico'),
    path.resolve(__dirname, '..', 'assets', 'icon', 'auro.png'),
  ];
  return candidates.find((p) => existsSync(p));
}

function showPrepWindow() {
  if (quitting) return;
  clearPrepRecreateTimer();
  prepHidePending = false;
  if (prepWindow && !prepWindow.isDestroyed()) {
    if (prepWindow.isMinimized()) prepWindow.restore();
    prepWindow.show();
    return;
  }
  const isMac = process.platform === 'darwin';
  const winIcon = resolveWindowsWindowIconPath();
  const win = new BrowserWindow({
    ...prepWindowBounds(),
    title: appName,
    ...(winIcon ? { icon: winIcon } : {}),
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset', // traffic lights sit in the sidebar, like the other desktop apps in this family
          trafficLightPosition: { x: 18, y: 19 },
        }
      : {
          // Plan B1: frameless hidden titlebar with compact custom React window controls (keeps Win11 corners & Aero Snap).
          titleBarStyle: 'hidden',
        }),
    backgroundColor: '#fafafa',
    webPreferences: {
      preload,
      additionalArguments: app.isPackaged ? [] : ['--auro-dev-profile'],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  prepWindow = win;
  if (!app.isPackaged) win.on('page-title-updated', (event) => event.preventDefault());
  rememberPrepWindow(win);
  void loadPage(win, 'prep').catch((err) => {
    if (!win.isDestroyed()) console.warn('[prep] loadPage failed:', err);
  });
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return;
    sendTo(win, 'live-state', liveState());
    sendTo(win, 'meeting-state', meeting.state());
    sendTo(win, 'window-fullscreen', win.isFullScreen());
    sendTo(win, 'window-maximized', win.isMaximized());
  });
  win.on('maximize', () => {
    sendTo(win, 'window-maximized', true);
  });
  win.on('unmaximize', () => {
    sendTo(win, 'window-maximized', false);
  });
  win.on('enter-full-screen', () => {
    sendTo(win, 'window-fullscreen', true);
  });
  win.on('leave-full-screen', () => {
    sendTo(win, 'window-fullscreen', false);
    if (prepHidePending && prepWindow === win && !win.isDestroyed()) {
      prepHidePending = false;
      win.hide();
      if (stage.active) {
        stage.refocusIfActive();
      }
    }
  });
  win.on('blur', () => {
    suspendShortcuts(false);
  });
  win.webContents.on('did-start-navigation', () => {
    suspendShortcuts(false);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.warn(`[prep] renderer process gone (${details?.reason ?? 'unknown'}); destroying for recovery`);
    suspendShortcuts(false);
    const wasVisible = !win.isDestroyed() && win.isVisible();
    if (prepWindow === win) {
      prepHidePending = false;
      prepWindow = null;
    }
    if (!win.isDestroyed()) win.destroy();
    if (quitting || details?.reason === 'clean-exit') return;
    const now = Date.now();
    while (prepCrashTimestamps.length > 0 && now - prepCrashTimestamps[0] > PREP_CRASH_WINDOW_MS) {
      prepCrashTimestamps.shift();
    }
    prepCrashTimestamps.push(now);
    if (prepCrashTimestamps.length > PREP_MAX_AUTO_RECREATE) {
      clearPrepRecreateTimer();
      console.warn(
        `[prep] renderer crashed ${prepCrashTimestamps.length} times within ${PREP_CRASH_WINDOW_MS}ms; pausing auto-recreate`,
      );
      return;
    }
    if (wasVisible || runtimeState.prepCollapsed === 'none') {
      clearPrepRecreateTimer();
      const delayMs = 150 * 2 ** (prepCrashTimestamps.length - 1);
      prepRecreateTimer = setTimeout(() => {
        prepRecreateTimer = undefined;
        if (!quitting && !prepWindow && (wasVisible || runtimeState.prepCollapsed === 'none')) {
          showPrepWindow();
        }
      }, delayMs);
      prepRecreateTimer.unref?.();
    }
  });
  win.on('closed', () => {
    suspendShortcuts(false);
    if (prepWindow === win) {
      prepHidePending = false;
      prepWindow = null;
      // On Windows/Linux there is no Dock icon; closing the main window should exit cleanly
      // instead of leaving hidden skipTaskbar HUD/Mini windows running in the background.
      if (process.platform !== 'darwin' && !quitting) {
        app.quit();
      }
    }
  });
}

// Unified visibility application driven strictly by `resolveWindowVisibility()`
// for Prompt HUD (`cardsHud`), Mini Controller (`miniWindow`), and Dual-Screen Presenter Console (`presenterWin`).
function applyVisibility(forceOrderFront = false) {
  const { ctx, resolved } = currentVisibility();

  if (resolved.showPresenterConsole && ctx.display.speakerDisplayId !== null && !quitting) {
    const targetDisplay = screen.getAllDisplays().find((d) => d.id === ctx.display.speakerDisplayId);
    if (targetDisplay) {
      presenterWin.showOnDisplay(targetDisplay, stealth, forceOrderFront);
    } else {
      presenterWin.hide();
    }
  } else {
    presenterWin.hide();
  }

  if (
    resolved.showFloatingHud &&
    (!cardsHud || cardsHud.isDestroyed()) &&
    !quitting &&
    !hudRecreateTimer &&
    !isHudAutoRecreateTripped()
  ) {
    createHud();
  }
  if (cardsHud && !cardsHud.isDestroyed()) {
    if (resolved.showFloatingHud) {
      if (forceOrderFront || !cardsHud.isVisible()) {
        if (!drag) placeHuds();
        cardsHud.showInactive();
        if (process.platform !== 'darwin') {
          cardsHud.setAlwaysOnTop(true, 'screen-saver');
          if (typeof cardsHud.moveTop === 'function') cardsHud.moveTop();
        }
      }
    } else if (cardsHud.isVisible()) {
      drag = null;
      dragTarget = null;
      cardsHud.hide();
    }
  }
  if (
    resolved.showMiniController &&
    (!miniWindow || miniWindow.isDestroyed()) &&
    !quitting &&
    !miniRecreateTimer &&
    !isMiniAutoRecreateTripped()
  ) {
    createMiniWindow();
  }
  if (miniWindow && !miniWindow.isDestroyed()) {
    if (resolved.showMiniController) {
      if (forceOrderFront || !miniWindow.isVisible()) {
        if (!miniDrag) placeMiniWindow();
        miniWindow.showInactive();
        if (process.platform !== 'darwin') {
          miniWindow.setAlwaysOnTop(true, 'screen-saver');
          if (typeof miniWindow.moveTop === 'function') miniWindow.moveTop();
        }
      }
    } else if (miniWindow.isVisible()) {
      miniDrag = null;
      miniWindow.hide();
    }
  }
}

function raiseHuds() {
  if (cardsHud && !cardsHud.isDestroyed()) {
    cardsHud.setAlwaysOnTop(true, 'screen-saver');
    if (process.platform !== 'darwin' && typeof cardsHud.moveTop === 'function') cardsHud.moveTop();
  }
  if (miniWindow && !miniWindow.isDestroyed()) {
    miniWindow.setAlwaysOnTop(true, 'screen-saver');
    if (process.platform !== 'darwin' && typeof miniWindow.moveTop === 'function') miniWindow.moveTop();
  }
  applyVisibility(true);
}

function computeEffectivePpt(): PptState {
  if (stage.active) return stage.pptState();
  if (bridgePpt.kind === 'show') return bridgePpt;
  if (presentationActive && presentationPlayer === 'powerpoint' && bridgePpt.kind === 'error') {
    return bridgePpt;
  }
  if (prep.deck && isPdfPath(prep.deck.sourcePath) && prep.deck.slides.length > 0) {
    const total = prep.deck.slides.length;
    const slide = Math.max(1, Math.min(total, pdfSlide));
    return { kind: 'edit', slide, total, name: prep.deck.name, path: prep.deck.sourcePath };
  }
  return bridgePpt;
}

function samePptState(a: PptState, b: PptState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'none') return true;
  if (a.kind === 'error' && b.kind === 'error') return a.message === b.message;
  if ((a.kind === 'show' || a.kind === 'edit') && (b.kind === 'show' || b.kind === 'edit')) {
    return a.slide === b.slide && a.total === b.total && a.name === b.name && a.path === b.path;
  }
  return false;
}

function syncEffectivePpt() {
  if (quitting) return;
  const next = computeEffectivePpt();
  const stageActiveChanged = stage.active !== lastStageActive;
  const bridgeKindChanged = bridgePpt.kind !== lastBridgePptKind;
  lastStageActive = stage.active;
  lastBridgePptKind = bridgePpt.kind;
  if (samePptState(ppt, next) && !stageActiveChanged && !bridgeKindChanged) return;
  ppt = next;
  const prepVisible = Boolean(prepWindow && !prepWindow.isDestroyed() && prepWindow.isVisible());
  const transition = applyPresentationTransition(runtimeState, {
    wasPresenting: presentationActive,
    prevPlayer: presentationPlayer,
    nextPptKind: stage.active ? 'show' : bridgePpt.kind,
    nextStageActive: stage.active,
    prepVisible,
    mirrorFused,
    autoShowOnPresent: prompterSettings().autoShowOnPresent,
  });
  runtimeState = transition.state;
  presentationActive = transition.presentationActive;
  presentationPlayer = transition.player;

  let prepAction = transition.prepAction;
  if (mirrorFused && !presentationActive) {
    const recovery = applyMirrorFusedRecovery(runtimeState, presentationActive, mirrorFused);
    runtimeState = recovery.state;
    if (recovery.restorePrep) {
      prepAction = 'restore';
    }
  }

  if (prepAction === 'collapse') {
    hidePrepWindowSafely();
    placeHuds();
    if (!miniDrag) placeMiniWindow();
    applyVisibility(true);
  } else if (prepAction === 'restore') {
    placeHuds();
    if (!miniDrag) placeMiniWindow();
    applyVisibility();
    showPrepWindow();
  } else {
    placeHuds();
    if (!miniDrag) placeMiniWindow();
    applyVisibility(presentationActive);
  }
  syncMeetingContext();
  pacer.sync();
  pushHudStatus();
  pushLiveState();
}

// The prepared deck for what PowerPoint shows: the one open in the prep window if it is that, else the saved one.
function currentDeck(): Deck | null {
  const current = ppt.kind === 'show' || ppt.kind === 'edit' ? ppt : null;
  if (current) return showsDeck(ppt, prep.deck) ? prep.deck : liveDeck;
  return prep.deck ?? liveDeck;
}

function syncLiveDeckWithBridge() {
  if (quitting || stage.isOpeningOrActive) return;
  const active = bridgePpt.kind === 'show' || bridgePpt.kind === 'edit' ? bridgePpt : null;
  if (!active) {
    if (liveDeck || bridgeDeckLookupPath !== null) {
      setLiveDeck(null);
      syncMeetingContext();
      pacer.sync();
      pushHudStatus();
    }
    return;
  }
  if (liveDeck && !isStudioLivePreviewDeck(liveDeck) && showsDeck(active, liveDeck)) {
    bridgeDeckLookupPath = active.path;
    return;
  }
  if (prep.deck && showsDeck(active, prep.deck)) {
    ++deckLookupSeq;
    setLiveDeck(prep.deck, false, active.path);
    syncMeetingContext();
    pacer.sync();
    pushHudStatus();
    return;
  }
  const seq = ++deckLookupSeq;
  void findDeckFor(active.name, active.path)
    .then((deck) => {
      if (quitting || seq !== deckLookupSeq || stage.isOpeningOrActive) return;
      setLiveDeck(deck, false, active.path);
      syncMeetingContext();
      pacer.sync();
      pushHudStatus();
    })
    .catch((err) => {
      console.warn('[ppt] findDeckFor failed:', err);
    });
}

async function runStageWithLiveDeck(
  seq: number,
  nextDeck: Deck | null,
  isStudioPreview: boolean,
  startFn: () => Promise<void>,
): Promise<boolean> {
  const prevLiveDeck = liveDeck;
  const prevLiveDeckIsStudioPreview = liveDeckIsStudioPreview;
  const prevBridgeLookupPath = bridgeDeckLookupPath;
  const rollback = () => {
    if (seq === deckLookupSeq) {
      setLiveDeck(prevLiveDeck, prevLiveDeckIsStudioPreview, prevBridgeLookupPath);
      syncLiveDeckWithBridge();
    }
    syncEffectivePpt();
    syncMeetingContext();
    pacer.sync();
    pushHudStatus();
    pushLiveState();
  };
  if (seq === deckLookupSeq) {
    setLiveDeck(nextDeck, isStudioPreview);
  }
  try {
    await startFn();
  } catch (err) {
    rollback();
    throw err;
  }
  if (!stage.active) {
    rollback();
    return false;
  }
  syncEffectivePpt();
  syncMeetingContext();
  pacer.sync();
  pushHudStatus();
  pushLiveState();
  return true;
}

function syncMeetingContext() {
  const isPresenting = ppt.kind === 'show';
  const current = ppt.kind === 'show' || ppt.kind === 'edit' ? ppt : null;
  const candidateDeck = currentDeck();
  const deck = current ? (showsDeck(ppt, candidateDeck) ? candidateDeck : null) : candidateDeck;
  const slide = current && deck ? deck.slides.find((s) => s.index === current.slide) : undefined;
  const terms: string[] = [];
  if (deck?.name) terms.push(deck.name);
  if (slide?.title) terms.push(slide.title);
  for (const fact of slide?.cards?.guidance.keyFacts ?? []) terms.push(fact);
  meeting.setPresentationContext({
    isPresenting,
    deckId: deck?.id ?? null,
    deckName: deck?.name ?? (isPresenting && current ? current.name : null),
    slideIndex: current && (isPresenting || deck) ? current.slide : null,
    slideTerms: terms.slice(0, 24),
    projectId: deck?.wikiId ?? null,
  });
}

function hudStatus(): HudStatus {
  const current = ppt.kind === 'show' || ppt.kind === 'edit' ? ppt : null;
  const deck = currentDeck();
  const slide = current && showsDeck(ppt, deck) ? deck?.slides.find((s) => s.index === current.slide) : undefined;
  return {
    stealth,
    screen: hudScreen(),
    dragTarget: drag ? dragTarget : null,
    clickThrough: runtimeState.hudClickThrough,
    mirrorFused,
    appearance: hudAppearance(),
    prompter: prompterSettings(),
    ppt,
    mode,
    following: follower.active,
    deckName: deck?.name ?? null,
    ...(deck?.playbookId ? { playbookId: deck.playbookId } : {}),
    ...(deck?.deliveryMode ? { deliveryMode: deck.deliveryMode } : {}),
    slide: slide ?? null,
    pace: pacer.hud(),
    paceSettings: paceSettings(),
    shortcuts: shortcutBindings(),
  };
}

// The microphone level goes to the Meeting Assistant page's level meter.
function sendLevel(level: number) {
  sendTo(prepWindow, 'meeting-level', level);
}

// Voice-follow for verbatim scripts is retired: display the full script directly instead.
function followTarget(): FollowTarget | null {
  if (meeting.state().recording?.mode === 'offline') return null;
  return null;
}

function presenterState(): PresenterState {
  const stageSt = stage.stageState();
  const current = ppt.kind === 'show' || ppt.kind === 'edit' ? ppt : null;
  const candidateDeck = currentDeck();
  const deck = current && showsDeck(ppt, candidateDeck) ? candidateDeck : null;
  const slideIndex = stageSt?.slide ?? current?.slide ?? 1;
  const slide = deck?.slides.find((s) => s.index === slideIndex) ?? null;
  const paceSt = pacer.state();
  const slides = buildPresenterSlides(stageSt, deck, paceSt.phase === 'off' ? null : paceSt);
  const nextIndex = resolveNextVisibleSlide(stageSt);
  const nextSummary = nextIndex !== null ? slides.find((s) => s.index === nextIndex) ?? null : null;
  return {
    active: stage.active,
    stage: stageSt,
    blackout: Boolean(stageSt?.blackout),
    swapped: runtimeState.swapped,
    stealth,
    mirrorFused,
    appearance: hudAppearance(),
    prompter: prompterSettings(),
    console: consoleSettings(),
    hasStoredConsolePrefs: hasStoredConsolePrefs(),
    mode,
    deckName: deck?.name ?? stageSt?.name ?? null,
    ...(deck?.playbookId ? { playbookId: deck.playbookId } : {}),
    ...(deck?.deliveryMode ? { deliveryMode: deck.deliveryMode } : {}),
    slide,
    nextSlideIndex: nextIndex,
    nextSlideTitle: nextSummary?.title ?? null,
    nextSlideBudgetSec: nextSummary?.budgetSec ?? 0,
    slides,
    pace: paceSt.phase === 'off' ? null : paceSt,
    paceSettings: paceSettings(),
    shortcuts: shortcutBindings(),
  };
}

let hudStatusQueued = false;
function pushHudStatusNow() {
  hudStatusQueued = false;
  if (quitting) return;
  follower.sync(followTarget());
  sendTo(cardsHud, 'hud-status', hudStatus());
  if (stage.active || presenterWin.visible) {
    presenterWin.sendState(presenterState());
  }
}

function pushHudStatus() {
  if (quitting || hudStatusQueued) return;
  hudStatusQueued = true;
  queueMicrotask(pushHudStatusNow);
}

// The prep window's sidebar and the mini controller stay synced on live HUD & PPT state.
function pushLiveState() {
  const state = liveState();
  sendTo(prepWindow, 'live-state', state);
  sendTo(miniWindow, 'live-state', state);
}

function liveState(): LiveState {
  const { ctx, resolved } = currentVisibility();
  const effectiveUserHidden = ctx.presentation.active
    ? !(runtimeState.sessionPrompterVisible ?? false)
    : !runtimeState.idleHudOpen;
  const miniTheme = hudAppearance().style === 'light' ? 'light' : 'dark';
  return {
    ppt,
    mode,
    mini: resolved.showMiniController,
    stageActive: stage.active,
    stageBlackout: Boolean(stage.stageState()?.blackout),
    presenterAvailable:
      stage.active && ctx.display.topology === 'dual-extended' && !ctx.display.mirrorFused,
    presenterOpen: resolved.showPresenterConsole,
    prompterActive: resolved.prompterActive,
    activePrompterSurface: resolved.activePrompterSurface,
    sessionDualSurface: runtimeState.sessionDualSurface,
    displayTopology: ctx.display.topology,
    statusCode: resolved.statusCode,
    miniTheme,
    hudClickThrough: runtimeState.hudClickThrough,
    hasStoredConsolePrefs: hasStoredConsolePrefs(),
    hud: {
      stealth,
      hidden: !resolved.prompterActive,
      userHidden: effectiveUserHidden,
      recording: meeting.isRecording,
      mirrorFused,
      screen: hudScreen(),
    },
  };
}

function setPresenterPreferHud(preferHud: boolean) {
  runtimeState = applySetDualSurface(runtimeState, preferHud ? 'hud' : 'console');
  if (preferHud) {
    resetHudCrashBreaker();
  }
  placeHuds();
  if (!miniDrag) placeMiniWindow();
  applyVisibility(true);
  pushHudStatus();
  pushLiveState();
}

async function swapPresenterDisplays() {
  const { ctx } = currentVisibility();
  if (!stage.active || ctx.display.topology !== 'dual-extended') return;
  runtimeState = applySwapDisplays(runtimeState);
  await stage.relocateDisplay();
  placeHuds();
  if (!miniDrag) placeMiniWindow();
  applyVisibility(true);
  pushHudStatus();
  pushLiveState();
}

function togglePrompter() {
  const { ctx } = currentVisibility();
  runtimeState = applyTogglePrompter(runtimeState, ctx.presentation.active);
  const { resolved } = currentVisibility();
  if (resolved.showFloatingHud) {
    resetHudCrashBreaker();
  }
  placeHuds();
  if (!miniDrag) placeMiniWindow();
  applyVisibility(true);
  pushHudStatus();
  pushLiveState();
}

function setCardsHidden(hidden: boolean) {
  const { ctx } = currentVisibility();
  runtimeState = applySetPrompterVisible(runtimeState, !hidden, ctx.presentation.active);
  const { resolved } = currentVisibility();
  if (resolved.showFloatingHud) {
    resetHudCrashBreaker();
  }
  placeHuds();
  if (!miniDrag) placeMiniWindow();
  applyVisibility(true);
  pushHudStatus();
  pushLiveState();
}

function collapseToMini() {
  if (mirrorFused) {
    prep.pushNotice('warning', tr('检测到屏幕镜像，为防投屏泄露已暂停浮窗与小窗'));
    pushLiveState();
    return;
  }
  resetMiniCrashBreaker();
  runtimeState = applyCollapseToMini(runtimeState, currentVisibility().ctx.presentation.active);
  hidePrepWindowSafely();
  if (!miniWindow || miniWindow.isDestroyed()) createMiniWindow();
  applyVisibility(true);
  pushLiveState();
}

function expandFromMini() {
  if (quitting) return;
  resetMiniCrashBreaker();
  resetPrepCrashBreaker();
  runtimeState = applyExpandFromMini(runtimeState);
  applyVisibility();
  showPrepWindow();
  prepWindow?.focus();
  pushLiveState();
}

function setMode(next: CardMode) {
  if (next !== 'guidance' && next !== 'verbatim') return;
  const changed = mode !== next;
  mode = next;
  hudHeight = Math.min(hudHeight, hudMaxHeight());
  placeHuds();
  pushHudStatus();
  pushLiveState();
  if (changed || prompterSettings().mode !== next) {
    void updateSettings({ prompter: { mode: next } })
      .then(() => prep.settingsChanged())
      .catch((err) => {
        console.warn('[prompter] failed to persist mode:', err);
      });
  }
}

let displayCheckTimer: NodeJS.Timeout | undefined;
let displayCheckSeq = 0;
// Start in probing state when mirror fuse is enabled so overlays never flash onto a mirrored
// projector if PowerPoint is already presenting before the initial async mirror probe completes.
let optimisticHideActive = mirrorFuseEnabled;
let pendingDisplayChange: { kind: DisplayChangeKind; changedMetrics?: readonly string[] } = { kind: 'startup' };

function handleDisplayAdded() {
  pendingDisplayChange = { kind: 'display-added' };
  onDisplaysChanged();
}

function handleDisplayRemoved() {
  pendingDisplayChange = { kind: 'display-removed' };
  onDisplaysChanged();
}

function handleDisplayMetricsChanged(_event: Electron.Event, _display: Display, changedMetrics?: string[]) {
  pendingDisplayChange = { kind: 'display-metrics-changed', changedMetrics };
  onDisplaysChanged();
}

function onDisplaysChanged() {
  if (quitting) return;
  const change = pendingDisplayChange;
  pendingDisplayChange = { kind: 'display-added' };
  const action = classifyDisplayChange(change.kind, change.changedMetrics);
  const shouldOptimisticHide =
    mirrorFuseEnabled && !mirrorFused && (action.optimisticHide || change.kind === 'startup');
  const effectiveDebounceMs = shouldOptimisticHide || optimisticHideActive ? 0 : action.debounceMs;

  clearTimeout(displayCheckTimer);
  displayCheckTimer = undefined;
  const seq = ++displayCheckSeq;

  // Optimistically hide stealth windows on topology / bounds / scale changes regardless of logical
  // display count — macOS mirroring and Windows Duplicate merge screens into 1 logical display.
  if (shouldOptimisticHide) {
    optimisticHideActive = true;
    drag = null;
    dragTarget = null;
    miniDrag = null;
    presenterWin.hide();
    if (cardsHud && !cardsHud.isDestroyed() && cardsHud.isVisible()) cardsHud.hide();
    if (miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()) miniWindow.hide();
  }

  const runCheck = () => {
    void (async () => {
      try {
        if (quitting || seq !== displayCheckSeq) return;
        placeHuds();
        if (!miniDrag) placeMiniWindow();
        const displaysNow = screen.getAllDisplays();
        const suspectMirrored = hasOverlappingDisplayBounds(displaysNow);
        const probe = mirrorFuseEnabled
          ? await probeDisplayMirroring().catch((): DisplayMirrorProbe => 'unknown')
          : 'extended';
        if (quitting || seq !== displayCheckSeq) return;
        const prevMirrorFused = mirrorFused;
        mirrorFused = resolveMirrorFuseState(mirrorFuseEnabled, mirrorFused, probe, suspectMirrored);
        // Relocate active Stage first while optimisticHideActive still guards overlays from flashing
        // via stage's `shown` event, preserving the user's swapped display choice.
        if (stage.active && typeof stage.relocateDisplay === 'function') {
          await stage.relocateDisplay().catch((err) => {
            console.warn('[display] stage.relocateDisplay failed:', err);
          });
          if (quitting || seq !== displayCheckSeq) return;
        }
        optimisticHideActive = false;
        const recovery = applyMirrorFusedRecovery(
          runtimeState,
          currentVisibility().ctx.presentation.active,
          mirrorFused,
        );
        runtimeState = recovery.state;
        placeHuds();
        if (!miniDrag) placeMiniWindow();
        console.log(`[display] ${Date.now()} probe=${probe} mirrorFused=${mirrorFused} bounds=${JSON.stringify(hudBounds())}`);
        applyVisibility();
        if (recovery.restorePrep) {
          showPrepWindow();
        }
        if (!prevMirrorFused && mirrorFused) {
          prep.pushNotice('warning', tr('检测到屏幕镜像，已自动隐藏提词窗口与放映小窗以防投屏泄露'));
          try {
            if (typeof Notification?.isSupported === 'function' && Notification.isSupported()) {
              new Notification({
                title: tr('Auro 已启用镜像防泄露保护'),
                body: tr('检测到屏幕镜像，已自动隐藏提词窗口与放映小窗'),
                silent: true,
              }).show();
            }
          } catch {
            // Notification delivery is best-effort
          }
        }
        pushHudStatus();
        pushLiveState();
      } catch (err) {
        if (seq === displayCheckSeq) {
          optimisticHideActive = false;
          applyVisibility();
        }
        console.warn('[display] check failed:', err);
      }
    })();
  };

  if (effectiveDebounceMs > 0) {
    displayCheckTimer = setTimeout(() => {
      displayCheckTimer = undefined;
      runCheck();
    }, effectiveDebounceMs);
  } else {
    runCheck();
  }
}

let shortcutsSuspended = false;

function shortcutHandlers(): Record<ShortcutActionId, () => void | Promise<void>> {
  return {
    'hud.modeGuidance': () => setMode('guidance'),
    'hud.modeVerbatim': () => setMode('verbatim'),
    'hud.scrollUp': () => {
      const { resolved } = currentVisibility();
      if (resolved.activePrompterSurface === 'console') {
        presenterWin.sendScroll(-160);
      } else if (cardsHud && !cardsHud.isDestroyed()) {
        sendTo(cardsHud, 'hud-scroll', -160);
      }
    },
    'hud.scrollDown': () => {
      const { resolved } = currentVisibility();
      if (resolved.activePrompterSurface === 'console') {
        presenterWin.sendScroll(160);
      } else if (cardsHud && !cardsHud.isDestroyed()) {
        sendTo(cardsHud, 'hud-scroll', 160);
      }
    },
    'qa.toggle': async () => {
      await meeting.toggleRecording();
      pushLiveState();
    },
    'hud.toggle': () => {
      togglePrompter();
    },
    'hud.dragToggle': () => {
      if (drag) onHudDrag('end'); // locked mid-drag: land where it is heading
      runtimeState = applyToggleClickThrough(runtimeState);
      if (cardsHud && !cardsHud.isDestroyed()) cardsHud.setIgnoreMouseEvents(runtimeState.hudClickThrough);
      pushHudStatus();
      pushLiveState();
    },
    'pace.toggle': () => pacer.toggle(),
  };
}

function registerShortcuts(): ShortcutStatusMap {
  globalShortcut.unregisterAll();
  if (quitting) {
    const disabled = createDefaultShortcutStatus();
    setShortcutStatus(disabled);
    return disabled;
  }
  const bindings = shortcutBindings();
  const handlers = shortcutHandlers();
  const status = createDefaultShortcutStatus();
  const seenPlatformAccelerators = new Set<string>();
  for (const id of SHORTCUT_ACTION_IDS) {
    const accelerator = bindings[id];
    if (!accelerator) {
      status[id] = 'disabled';
      continue;
    }
    const platformAccelerator = toPlatformAccelerator(accelerator);
    if (seenPlatformAccelerators.has(platformAccelerator)) {
      status[id] = 'conflict';
      continue;
    }
    seenPlatformAccelerators.add(platformAccelerator);
    let ok = false;
    try {
      ok = globalShortcut.register(platformAccelerator, () => {
        void Promise.resolve()
          .then(() => handlers[id]())
          .catch((err) => {
            console.error(`[shortcuts] handler ${id} failed:`, err);
          });
      });
    } catch {
      ok = false;
    }
    status[id] = ok ? 'ok' : 'conflict';
    if (!ok) {
      console.warn(
        `[shortcuts] failed to register ${id} (${platformAccelerator}) — may be occupied by ${process.platform === 'darwin' ? 'macOS' : 'the OS'} or another app`,
      );
    }
  }
  setShortcutStatus(status);
  return status;
}

function suspendShortcuts(active: boolean) {
  if (quitting && !active) return;
  if (shortcutsSuspended === active) return;
  shortcutsSuspended = active;
  if (active) {
    globalShortcut.unregisterAll();
  } else {
    registerShortcuts();
    prep.settingsChanged();
  }
}

// ⌥⌘M unlocked: the window follows the pointer, then snaps to the middle of the nearest edge when let go.
let drag: { pointer: { x: number; y: number }; window: { x: number; y: number }; screenId: number } | null = null;
let dragTarget: string | null = null;

// The pointer is read here rather than from the page, whose screen coordinates lag behind the moving window.
function onHudDrag(phase: 'start' | 'move' | 'end') {
  const win = cardsHud;
  if (!win || win.isDestroyed() || runtimeState.hudClickThrough) return;
  const { x, y } = screen.getCursorScreenPoint();
  if (phase === 'start') {
    if (drag) return;
    const [wx, wy] = win.getPosition();
    drag = { pointer: { x, y }, window: { x: wx, y: wy }, screenId: hudPlacement().display.id };
    return;
  }
  if (!drag) return;
  if (phase === 'move') {
    let nextX = Math.round(drag.window.x + x - drag.pointer.x);
    let nextY = Math.round(drag.window.y + y - drag.pointer.y);
    const { ctx, resolved } = currentVisibility();
    if (resolved.safeOverlayDisplayId !== null) {
      const displays = screen.getAllDisplays();
      const internal = findInternalDisplay();
      const cursorDisplay = screen.getDisplayNearestPoint({ x, y });
      const safeDisplay = resolveSafeOverlayDisplay(cursorDisplay, displays, internal, ctx, resolved);
      const area = safeDisplay.workArea;
      const winBounds = win.getBounds();
      const maxX = Math.max(area.x, area.x + area.width - winBounds.width);
      const maxY = Math.max(area.y, area.y + area.height - winBounds.height);
      nextX = Math.max(area.x, Math.min(maxX, nextX));
      nextY = Math.max(area.y, Math.min(maxY, nextY));
    }
    win.setPosition(nextX, nextY);
    const { display, dock } = dragLanding();
    const target = uiLocale() === 'en' ? `${screenName(display)} · ${DOCK_NAMES[dock]}` : `${screenName(display)}${DOCK_NAMES[dock]}`;
    if (target !== dragTarget) {
      dragTarget = target;
      pushHudStatus();
    }
    return;
  }
  const { display, dock } = dragLanding();
  drag = null;
  dragTarget = null;
  landHud(display, dock);
}

function onMiniDrag(phase: 'start' | 'move' | 'end') {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  const cursor = screen.getCursorScreenPoint();
  if (phase === 'start') {
    const [wx, wy] = miniWindow.getPosition();
    miniDrag = { pointer: cursor, window: { x: wx, y: wy } };
    return;
  }
  if (!miniDrag) return;
  const displays = screen.getAllDisplays();
  const internal = findInternalDisplay();
  const { ctx, resolved } = currentVisibility();
  const cursorDisplay = screen.getDisplayNearestPoint(cursor);
  const safeDisplay = resolveSafeOverlayDisplay(cursorDisplay, displays, internal, ctx, resolved);
  const bounds = dragMiniBounds(miniDrag, cursor, miniHeight, safeDisplay.workArea);
  miniCustomPos = { x: bounds.x, y: bounds.y };
  miniWindow.setBounds(bounds);
  if (phase === 'end') {
    miniDrag = null;
    clearMiniPosSaveTimer();
    persistMiniCustomPosNow(miniCustomPos);
  } else {
    scheduleSaveMiniCustomPos(miniCustomPos);
  }
}

type IpcSenderPolicy =
  | 'prep'
  | 'prep-or-mini'
  | 'prep-or-presenter'
  | 'mini-or-presenter'
  | 'prep-mini-presenter'
  | 'prep-mini-presenter-stage'
  | 'stage'
  | 'stage-or-presenter'
  | 'presenter'
  | 'any-app';

function isPrepSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return Boolean(prepWindow && !prepWindow.isDestroyed() && event.sender === prepWindow.webContents && isTrustedAppFrame(event.senderFrame));
}

function isMiniSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return Boolean(miniWindow && !miniWindow.isDestroyed() && event.sender === miniWindow.webContents && isTrustedAppFrame(event.senderFrame));
}

function isPresenterSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return presenterWin.isSender(event.sender) && isTrustedAppFrame(event.senderFrame);
}

function isCardsHudEvent(event: Electron.IpcMainEvent): boolean {
  return isCardsHudSender(event.sender) && isTrustedAppFrame(event.senderFrame);
}

function isStageEvent(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return stage.isStageSender(event.sender) && isTrustedAppFrame(event.senderFrame);
}

function isStageControlEvent(event: Electron.IpcMainEvent): boolean {
  return isStageEvent(event) || isPresenterSender(event);
}

function isStageBlackoutEvent(event: Electron.IpcMainEvent): boolean {
  return isStageControlEvent(event) || isMiniSender(event);
}

function isStageCloseEvent(event: Electron.IpcMainEvent): boolean {
  return isStageEvent(event) || isPresenterSender(event) || isPrepSender(event) || isMiniSender(event);
}

function isFollowerEvent(event: Electron.IpcMainEvent): boolean {
  return follower.isListener(event.sender) && isTrustedAppFrame(event.senderFrame);
}

function isMeetingListenerEvent(event: Electron.IpcMainEvent): boolean {
  return meeting.isListener(event.sender) && isTrustedAppFrame(event.senderFrame);
}

function assertIpcSender(event: Electron.IpcMainInvokeEvent, policy: IpcSenderPolicy, channel: string): void {
  if (!isTrustedAppFrame(event.senderFrame)) {
    console.warn(`[security] blocked IPC ${channel} from untrusted frame: ${event.senderFrame?.url ?? 'unknown'}`);
    throw new Error(`Unauthorized IPC frame for ${channel}`);
  }
  const allowed =
    policy === 'prep'
      ? isPrepSender(event)
      : policy === 'prep-or-mini'
        ? isPrepSender(event) || isMiniSender(event)
        : policy === 'prep-or-presenter'
          ? isPrepSender(event) || isPresenterSender(event)
          : policy === 'mini-or-presenter'
            ? isMiniSender(event) || isPresenterSender(event)
            : policy === 'prep-mini-presenter'
              ? isPrepSender(event) || isMiniSender(event) || isPresenterSender(event)
              : policy === 'prep-mini-presenter-stage'
                ? isPrepSender(event) || isMiniSender(event) || isPresenterSender(event) || isStageEvent(event)
                : policy === 'stage'
              ? isStageEvent(event)
              : policy === 'stage-or-presenter'
                ? isStageEvent(event) || isPresenterSender(event)
                : policy === 'presenter'
                  ? isPresenterSender(event)
                  : isKnownAppWebContents(event.sender);
  if (!allowed) {
    console.warn(`[security] blocked IPC ${channel} from unauthorized window`);
    throw new Error(`Unauthorized IPC sender for ${channel}`);
  }
}

function handleIpc<Args extends unknown[], R>(
  policy: IpcSenderPolicy,
  channel: string,
  handler: (event: Electron.IpcMainInvokeEvent, ...args: Args) => R,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertIpcSender(event, policy, channel);
    return handler(event, ...(args as Args));
  });
}

function registerIpc() {
  handleIpc('any-app', 'ui:locale', () => uiLocale());
  ipcMain.on('hud:resize', (event, height: number) => {
    if (!isCardsHudEvent(event)) return;
    if (typeof height !== 'number' || !Number.isFinite(height)) return;
    hudHeight = Math.max(HUD_MIN_HEIGHT, Math.min(hudMaxHeight(), Math.ceil(height)));
    placeHuds();
  });
  ipcMain.on('hud:drag', (event, phase: 'start' | 'move' | 'end') => {
    if (isCardsHudEvent(event)) onHudDrag(phase);
  });
  ipcMain.on('mini:resize', (event, height: number) => {
    if (!isMiniSender(event)) return;
    if (typeof height !== 'number' || !Number.isFinite(height)) return;
    const next = clampMiniHeight(height, miniHeight);
    if (next === miniHeight) return;
    miniHeight = next;
    if (miniDrag) {
      const cursor = screen.getCursorScreenPoint();
      const displays = screen.getAllDisplays();
      const internal = findInternalDisplay();
      const { ctx, resolved } = currentVisibility();
      const cursorDisplay = screen.getDisplayNearestPoint(cursor);
      const safeDisplay = resolveSafeOverlayDisplay(cursorDisplay, displays, internal, ctx, resolved);
      const bounds = dragMiniBounds(miniDrag, cursor, miniHeight, safeDisplay.workArea);
      miniCustomPos = { x: bounds.x, y: bounds.y };
      miniWindow!.setBounds(bounds);
    } else {
      placeMiniWindow();
    }
  });
  ipcMain.on('mini:drag', (event, phase: 'start' | 'move' | 'end') => {
    if (!isMiniSender(event)) return;
    onMiniDrag(phase);
  });
  handleIpc('prep-or-mini', 'prep:get-state', () => prep.state());
  handleIpc('prep', 'prep:refresh-presentations', () => prep.refreshPresentations());
  handleIpc('prep', 'prep:list-decks', () => listDecks());
  handleIpc('prep', 'prep:open-deck', (_event, id: string) => prep.openDeck(id));
  handleIpc('prep', 'prep:choose-file', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('选择演示文稿'),
      buttonLabel: tr('选择'),
      properties: ['openFile'],
      filters: [{ name: tr('演示文稿 (.pptx, .pdf)'), extensions: ['pptx', 'pdf'] }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.on('prep:select-slide', (event, index: number) => {
    if (!isPrepSender(event)) return;
    if (typeof index === 'number' && Number.isFinite(index)) {
      pdfSlide = Math.max(1, Math.round(index));
      syncEffectivePpt();
    }
  });
  handleIpc('prep', 'prep:open-in-powerpoint', async (_event, sourcePath: string) => {
    await openInPowerPoint(sourcePath);
    await prep.refreshPresentations();
  });
  handleIpc(
    'prep',
    'prep:start-slideshow',
    async (_event, sourcePath: string, slide?: number, options?: { player?: 'stage' | 'powerpoint' }) => {
      const preferPowerPoint = options?.player === 'powerpoint';
      if (!preferPowerPoint) {
        const deck =
          prep.deck && samePresentation(prep.deck.sourcePath, sourcePath)
            ? prep.deck
            : await findDeckFor(path.basename(sourcePath), sourcePath);
        if (canPresentInStage(sourcePath, deck)) {
          const seq = ++deckLookupSeq;
          await runStageWithLiveDeck(seq, deck ?? null, false, () => stage.start(sourcePath, deck, slide ?? 1));
          return;
        }
      }
      stage.close();
      const useDualExtended = !mirrorFused && !optimisticHideActive && screen.getAllDisplays().length > 1;
      await startSlideShow(sourcePath, slide, useDualExtended);
      await prep.refreshPresentations();
    },
  );
  handleIpc('prep', 'prep:delete-deck', async (_event, id: string) => {
    pacer.forget(id);
    stage.closeIfMatching({ deckId: id });
    const ok = await prep.deleteDeck(id);
    // The floating window may be showing that deck's cards and timing it.
    if (ok && liveDeck?.id === id) setLiveDeck(null);
    if (ok) {
      deckScript.onDeckDeleted(id);
      pacer.forget(id);
      syncEffectivePpt();
      syncMeetingContext();
      pacer.sync();
      pushHudStatus();
    }
    return ok;
  });
  handleIpc(
    'prep',
    'prep:prepare',
    (_event, sourcePath: string, talkSec: number, qaSec: number, wikiId?: string, options?: DeckPrepareOptions) =>
      prep.prepare(sourcePath, talkSec, qaSec, wikiId, options),
  );
  handleIpc('prep', 'prep:sync', (_event, pictures: boolean) => prep.sync(pictures !== false));
  handleIpc('prep', 'prep:regenerate-slide', (_event, index: number, instruction: string) => prep.regenerateSlide(index, instruction));
  handleIpc('prep', 'prep:stop', () => deckScript.stop());
  handleIpc('prep', 'prep:update-cards', (_event, index: number, cards: SlideCards, expectedDeckId?: string) =>
    prep.updateCards(index, cards, expectedDeckId),
  );
  handleIpc('prep', 'prep:generate-trims', () => prep.generateTrims());
  handleIpc('prep', 'prep:set-trim', (_event, index: number, trim: SlideTrim, expectedDeckId?: string) =>
    prep.setTrim(index, trim, expectedDeckId),
  );
  handleIpc('prep', 'prep:read-pdf', (_event, id?: string) => prep.readPdf(id));
  handleIpc('prep', 'prep:set-timing', (_event, talkSec: number, qaSec: number, fresh?: boolean) => prep.setTiming(talkSec, qaSec, fresh));
  handleIpc('prep', 'prep:rewrite-scripts', (_event, indices?: number[]) => prep.rewriteScripts(indices));
  handleIpc('prep', 'prep:apply-rehearsal', (_event, id: string | null) => prep.applyRehearsal(id));
  handleIpc('prep', 'prep:script-state', () => deckScript.getState());
  handleIpc('prep', 'prep:send-script-chat', (_event, params: DeckScriptSendChatParams) => deckScript.sendChat(params));
  handleIpc('prep', 'prep:interject-script-chat', (_event, params: DeckScriptInterjectParams) => deckScript.interject(params));
  handleIpc('prep', 'prep:stop-script-chat', () => deckScript.stop());
  handleIpc('prep', 'prep:new-script-session', (_event, title?: string) => deckScript.createChatSession(title));
  handleIpc('prep', 'prep:switch-script-session', (_event, sessionId: string) => deckScript.switchChatSession(sessionId));
  handleIpc('prep', 'prep:delete-script-session', (_event, sessionId: string) => deckScript.deleteChatSession(sessionId));
  handleIpc('prep', 'prep:undo-script-turn', (_event, messageId: string) => deckScript.undoTurn(messageId));
  handleIpc('prep', 'prep:get-script-revision', (_event, slideId: string, revisionId: string) =>
    deckScript.getScriptRevision(slideId, revisionId),
  );
  handleIpc('prep', 'prep:restore-script-revision', (_event, slideId: string, revisionId: string) =>
    deckScript.restoreScriptRevision(slideId, revisionId),
  );
  handleIpc(
    'prep',
    'prep:rewrite-slide-cards',
    (_event, slideIndex: number, action: StudioScriptRewriteAction, customInstruction?: string) =>
      deckScript.rewriteSlideCards(slideIndex, action, customInstruction),
  );
  handleIpc('prep', 'prep:generate-deck-scripts', (_event, opts?: StudioGenerateScriptsOptions) =>
    deckScript.generateDeckScripts(opts),
  );
  handleIpc('prep', 'rehearsal:list', (_event, deckId: string) => (isSafeDeckId(deckId) ? listRehearsals(deckId) : []));
  handleIpc('prep', 'rehearsal:delete', (_event, deckId: string, id: string) => isSafeDeckId(deckId) && removeRehearsal(deckId, id));
  handleIpc('prep', 'prep:set-budget', (_event, index: number, budgetSec: number | null, expectedDeckId?: string) =>
    prep.setBudget(index, budgetSec, expectedDeckId),
  );
  handleIpc('prep', 'prep:set-brief', (_event, brief: DeckBrief) => prep.setBrief(brief));
  handleIpc('prep', 'prep:set-wiki', (_event, wikiId: string | null) => prep.setDeckWiki(wikiId));
  handleIpc('prep', 'prep:assign-deck-wiki', (_event, deckId: string, wikiId: string | null) =>
    prep.assignDeckWiki(deckId, wikiId),
  );
  handleIpc('prep', 'prep:choose-brief-files', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('导入项目背景资料'),
      buttonLabel: tr('导入'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: tr('项目文档与资料'), extensions: BRIEF_EXTENSIONS }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : prep.readBriefFiles(result.filePaths);
  });

  handleIpc('prep-or-mini', 'pace:get', () => pacer.state());
  handleIpc('prep-mini-presenter', 'pace:toggle', () => pacer.toggle());
  handleIpc('prep-or-mini', 'pace:advance', () => pacer.advance());
  handleIpc('prep', 'pace:reset', () => pacer.reset());

  handleIpc('prep-or-mini', 'live:get', () => liveState());
  handleIpc('prep-mini-presenter-stage', 'live:set-mode', (_event, next: CardMode) => setMode(next));
  handleIpc('prep-or-mini', 'live:set-hud-hidden', (_event, hidden: boolean) => setCardsHidden(Boolean(hidden)));
  handleIpc('prep-mini-presenter', 'prompter:toggle', () => togglePrompter());
  handleIpc('prep', 'live:collapse-mini', () => collapseToMini());
  handleIpc('prep-or-mini', 'live:expand-mini', () => expandFromMini());
  handleIpc('prep-or-mini', 'clipboard:write-text', (_event, text: string) => {
    if (typeof text !== 'string') throw new Error('Clipboard text must be a string');
    clipboard.writeText(text);
  });
  handleIpc('prep', 'shell:open-external', async (_event, rawUrl: string): Promise<boolean> => {
    const safeUrl = parseAllowedExternalUrl(rawUrl);
    if (!safeUrl) {
      console.warn('[security] blocked shell:open-external for disallowed URL');
      return false;
    }
    await shell.openExternal(safeUrl);
    return true;
  });

  // The hidden recorder windows: Follower (?follow=1) and MeetingService (?mode=online|offline).
  ipcMain.on('listen:voice', (event, mic: boolean, system: boolean) => {
    if (isFollowerEvent(event)) follower.onVoice(mic);
    if (isMeetingListenerEvent(event)) meeting.onVoice(mic, system);
  });
  ipcMain.on('listen:error', (event, message: string) => {
    if (isFollowerEvent(event)) follower.onListenerError(message);
    if (isMeetingListenerEvent(event)) meeting.onListenerError(message);
  });
  ipcMain.on('listen:clip', (event, clip: AudioClip) => {
    if (isFollowerEvent(event)) follower.onClip(clip);
    if (isMeetingListenerEvent(event)) meeting.onClip(clip);
  });
  ipcMain.on('listen:ready', (event) => {
    if (isFollowerEvent(event)) follower.onListenerReady();
    if (isMeetingListenerEvent(event)) meeting.onListenerReady();
  });
  ipcMain.on('listen:system-audio', (event, problem: string | null) => isMeetingListenerEvent(event) && meeting.onSystemAudio(problem));
  ipcMain.on('listen:level', (event, level: number) => isMeetingListenerEvent(event) && sendLevel(level));
  ipcMain.on('listen:pcm', (event, chunk: PcmChunkPayload) => isMeetingListenerEvent(event) && meeting.onPcmChunk(chunk));

  // 会议助手 (Meeting Assistant & Project Memory)
  handleIpc('prep-or-mini', 'meeting:get-state', () => meeting.state());
  handleIpc('prep', 'meeting:get', (_event, id: string) => meeting.peekMeeting(id));
  handleIpc('prep', 'meeting:open', (_event, id: string | null) => meeting.openMeeting(id));
  handleIpc('prep-or-mini', 'meeting:start', (_event, opts: { mode: 'online' | 'offline'; projectId?: string | null; title?: string }) =>
    meeting.startRecording(opts),
  );
  handleIpc('prep-or-mini', 'meeting:stop', () => meeting.stopRecording());
  handleIpc('prep-or-mini', 'meeting:pause', () => meeting.pauseRecording());
  handleIpc('prep-or-mini', 'meeting:resume', () => meeting.resumeRecording());
  handleIpc('prep-or-mini', 'meeting:discard', () => meeting.discardRecording());
  handleIpc('prep', 'meeting:toggle', (_event, opts?: { mode?: 'online' | 'offline'; projectId?: string | null; title?: string }) =>
    meeting.toggleRecording(opts),
  );
  handleIpc('prep', 'meeting:bookmark', (_event, note?: string) => meeting.addBookmark(note));
  handleIpc('prep', 'meeting:choose-import', async (_event, opts?: { projectId?: string | null }) => {
    const exts = [...SUPPORTED_IMPORT_AUDIO_EXTS].map((e) => e.replace(/^\./, ''));
    const options: Electron.OpenDialogOptions = {
      title: tr('导入会议录音文件'),
      buttonLabel: tr('导入并转写'),
      properties: ['openFile'],
      filters: [{ name: tr('音频文件'), extensions: exts }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    return meeting.importAudioFile(result.filePaths[0], { projectId: opts?.projectId ?? null });
  });
  handleIpc('prep', 'meeting:import', (_event, filePath: string, opts?: { projectId?: string | null; title?: string }) =>
    meeting.importAudioFile(filePath, opts),
  );
  handleIpc('prep', 'meeting:retranscribe', (_event, meetingId: string, options?: { onlyFailed?: boolean }) =>
    meeting.retranscribe(meetingId, options),
  );
  handleIpc('prep', 'meeting:reprocess', (_event, meetingId: string) => meeting.reprocess(meetingId));
  handleIpc('prep', 'meeting:update-meta', (_event, meetingId: string, patch: { title?: string; projectId?: string | null }) =>
    meeting.updateMeta(meetingId, patch),
  );
  handleIpc('prep', 'meeting:update-candidate', (_event, meetingId: string, candidateId: string, patch: Partial<MemoryCandidate>) =>
    meeting.updateCandidate(meetingId, candidateId, patch),
  );
  handleIpc(
    'prep',
    'meeting:commit-memories',
    (_event, meetingId: string, payload: { projectId: string; candidateIds: string[]; includeFullTranscript?: boolean }) =>
      meeting.commitMemories(meetingId, payload),
  );
  handleIpc('prep', 'meeting:delete', (_event, meetingId: string) => meeting.deleteMeeting(meetingId));
  handleIpc('prep', 'meeting:export-markdown', async (_event, meetingId: string) => {
    const target = meeting.state().activeMeeting?.id === meetingId ? meeting.state().activeMeeting : await meeting.openMeeting(meetingId);
    if (!target) return null;
    return meeting.exportMarkdown(target);
  });

  // The settings page records a few seconds and checks the transcription settings with them.
  handleIpc('prep', 'coach:test-clip', async (_event, clip: AudioClip) => {
    const rawPcm: unknown = clip && typeof clip === 'object' ? (clip as unknown as Record<string, unknown>).pcm : null;
    if (
      !clip ||
      typeof clip !== 'object' ||
      !(rawPcm instanceof ArrayBuffer || ArrayBuffer.isView(rawPcm)) ||
      typeof clip.sampleRate !== 'number' ||
      !Number.isFinite(clip.sampleRate) ||
      clip.sampleRate < 8000 ||
      clip.sampleRate > 192000
    ) {
      throw new Error(tr('录音测试片段格式无效'));
    }
    const pcmBuf: ArrayBuffer =
      rawPcm instanceof ArrayBuffer
        ? rawPcm
        : (rawPcm.buffer.slice(rawPcm.byteOffset, rawPcm.byteOffset + rawPcm.byteLength) as ArrayBuffer);
    if (pcmBuf.byteLength === 0 || pcmBuf.byteLength > 20 * 1024 * 1024) {
      throw new Error(tr('录音测试片段长度异常'));
    }
    const started = Date.now();
    const text = await transcribe(encodeWav(pcmBuf, clip.sampleRate), { terms: [], previous: '' });
    return { text, ms: Date.now() - started };
  });

  handleIpc('prep', 'shortcuts:set-recording', (_event, active: boolean) => {
    suspendShortcuts(Boolean(active));
  });

  handleIpc('prep', 'settings:update', async (_event, patch: SettingsPatch) => {
    const prevMode = mode;
    await updateSettings(patch);
    if (patch.shortcuts) {
      shortcutsSuspended = false;
      registerShortcuts();
    }
    const nextPrompter = prompterSettings();
    if (patch.prompter?.mode !== undefined && nextPrompter.mode !== prevMode) {
      mode = nextPrompter.mode;
      hudHeight = Math.min(hudHeight, hudMaxHeight());
    }
    prep.settingsChanged();
    if (
      patch.llm ||
      patch.apiKey !== undefined ||
      patch.model !== undefined ||
      patch.activeLlmProfileId !== undefined ||
      patch.upsertLlmProfile !== undefined ||
      patch.deleteLlmProfileId !== undefined ||
      patch.assetAutoTag !== undefined
    ) {
      syncAssetVisionConfig();
    }
    if (patch.coach || patch.pace || patch.llm || patch.shortcuts || patch.console || patch.prompter) {
      pushHudStatus();
    }
    if (patch.hud || patch.prompter || patch.console) {
      placeHuds();
      if (!miniDrag) placeMiniWindow();
      pushHudStatus();
      pushLiveState();
    }
  });
  handleIpc('any-app', 'window:is-fullscreen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && !win.isDestroyed() ? win.isFullScreen() : false;
  });
  handleIpc('prep-or-presenter', 'window:is-maximized', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && !win.isDestroyed() ? win.isMaximized() : false;
  });
  handleIpc('prep-or-presenter', 'window:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.minimize();
  });
  handleIpc('prep-or-presenter', 'window:toggle-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  handleIpc('prep-or-presenter', 'window:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.close();
  });
  handleIpc(
    'prep',
    'window:set-titlebar-overlay',
    (
      event,
      opts: { color?: string; symbolColor?: string; height?: number; backgroundColor?: string } | undefined,
    ) => {
      if (process.platform === 'darwin') return false;
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) return false;
      const hexRe = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
      if (typeof win.setTitleBarOverlay === 'function' && opts) {
        const next: Electron.TitleBarOverlayOptions = {};
        if (typeof opts.color === 'string' && hexRe.test(opts.color)) next.color = opts.color;
        if (typeof opts.symbolColor === 'string' && hexRe.test(opts.symbolColor)) next.symbolColor = opts.symbolColor;
        if (typeof opts.height === 'number' && Number.isFinite(opts.height)) {
          next.height = Math.max(32, Math.min(72, Math.round(opts.height)));
        }
        try {
          win.setTitleBarOverlay(next);
        } catch {
          /* ignore on platforms without native overlay support */
        }
      }
      if (typeof opts?.backgroundColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(opts.backgroundColor)) {
        try {
          win.setBackgroundColor(opts.backgroundColor);
        } catch {
          /* ignore */
        }
      }
      return true;
    },
  );
  // A key or endpoint typed into the form can be checked before it is saved.
  handleIpc('prep', 'settings:list-models', (_event, check?: string | LlmCheckOptions) =>
    listModels(typeof check === 'string' ? { apiKey: check } : check),
  );
  handleIpc('prep', 'settings:ping-model', (_event, model: string, check?: string | LlmCheckOptions) =>
    pingModel(model, typeof check === 'string' ? { apiKey: check } : check),
  );
  handleIpc(
    'prep',
    'settings:test-image-gen',
    (
      _event,
      opts?: {
        provider?: ImageGenProvider;
        codexBin?: string;
        geminiModel?: string;
        openaiBaseUrl?: string;
        openaiModel?: string;
        apiKey?: string;
      },
    ) => testImageGenChannel(opts),
  );
  handleIpc(
    'prep',
    'settings:test-tts',
    (
      _event,
      opts?: {
        provider?: import('./types').TtsProvider;
        model?: string;
        baseUrl?: string;
        voice?: string;
        apiKey?: string;
      },
    ) => testTtsChannel(opts),
  );
  handleIpc(
    'prep',
    'tts:list-voices',
    (_event, provider?: import('./types').TtsProvider, model?: string) =>
      listTtsVoicesAsync(provider, model ? { model } : undefined),
  );
  handleIpc('prep', 'tts:synthesize', (_event, req: import('./types').TtsSynthesizeRequest) =>
    synthesizeScriptSpeech(req),
  );
  const dataManagerOpts = (): DataManagerOptions => ({
    guards: {
      meetingsBusy: () => meeting.isBusy,
      decksBusy: () => prep.isRunning || deckScript.isBusy,
      studioBusy: () => studio.isBusy,
      wikisBusy: () => wiki.isBusy,
      assetsBusy: () => assets.isBusy(),
    },
    hooks: {
      onMeetingsChanged: () => meeting.reloadAfterStorageCleanup(),
      onDecksChanged: async () => {
        stage.close();
        const idsToForget = new Set<string>();
        if (liveDeck?.id) idsToForget.add(liveDeck.id);
        if (prep.deck?.id) idsToForget.add(prep.deck.id);
        if (pacer.boundDeckId) idsToForget.add(pacer.boundDeckId);
        for (const id of idsToForget) {
          pacer.forget(id);
        }
        if (liveDeck) {
          setLiveDeck(null);
        }
        await prep.reloadAfterStorageCleanup();
        deckScript.reloadAfterStorageCleanup();
        syncEffectivePpt();
        syncMeetingContext();
        pacer.sync();
        pushHudStatus();
        pushLiveState();
      },
      onStudioChanged: async () => {
        const idsToForget = new Set<string>();
        const stageSt = stage.stageState();
        if (stageSt?.studioId && stageSt.deckId) idsToForget.add(stageSt.deckId);
        if (liveDeck && (isStudioLivePreviewDeck(liveDeck) || liveDeck.studio?.studioId)) {
          idsToForget.add(liveDeck.id);
        }
        if (studio.project?.id) {
          try {
            idsToForget.add(deckIdFor(studioDeckHtmlPath(studio.project.id)));
          } catch {
            // ignore invalid studio id
          }
        }
        stage.closeIfStudio();
        if (liveDeck && (isStudioLivePreviewDeck(liveDeck) || liveDeck.studio?.studioId)) {
          setLiveDeck(null);
        }
        for (const id of idsToForget) {
          pacer.forget(id);
        }
        if (pacer.boundDeckId) {
          const existingDecks = await listDecks().catch(() => []);
          if (!existingDecks.some((d) => d.id === pacer.boundDeckId)) {
            pacer.forget(pacer.boundDeckId);
          }
        }
        await studio.reloadAfterStorageCleanup();
        syncLiveDeckWithBridge();
        syncEffectivePpt();
        syncMeetingContext();
        pacer.sync();
        pushHudStatus();
        pushLiveState();
      },
      onWikisChanged: () => wiki.reloadAfterStorageCleanup(),
      onCustomStylesChanged: async () => {
        invalidateStyleCache();
        await studio.reloadAfterStorageCleanup();
      },
      onAssetsChanged: () => assets.reloadFromDisk().then(() => undefined),
    },
  });
  handleIpc('prep', 'data:get-storage', () => getStorageOverview(dataManagerOpts()));
  handleIpc('prep', 'data:clear-storage', (_event, category: import('./types').StorageCleanupCategory | 'allCaches') =>
    clearStorageCategory(category, dataManagerOpts()),
  );
  handleIpc('prep', 'data:open-dir', () => openAppDataDirectory());
  handleIpc(
    'prep',
    'settings:test-studio-agent',
    (
      _event,
      opts?: {
        engine?: StudioAgentEngine;
        cliBin?: string;
        codexModel?: string;
        codexEffort?: '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
        claudeBin?: string;
        claudeModel?: string;
        agyBin?: string;
        agyModel?: string;
        agyEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      },
    ) => testStudioAgentChannel(opts),
  );
  handleIpc(
    'prep',
    'settings:list-studio-agent-models',
    (
      _event,
      opts?: {
        engine?: StudioAgentEngine;
        cliBin?: string;
        agyBin?: string;
      },
    ) => listStudioAgentModels(opts),
  );

  // Built-in fullscreen stage player & Dual-Screen Presenter Console IPC.
  handleIpc('stage', 'stage:get-state', () => stage.stageState());
  handleIpc('stage-or-presenter', 'stage:read-pdf', () => stage.readPdf());
  ipcMain.on('stage:goto', (event, slide: number) => isStageControlEvent(event) && stage.goTo(slide));
  ipcMain.on('stage:step', (event, delta: number) => isStageControlEvent(event) && stage.step(delta));
  ipcMain.on('stage:set-blackout', (event, blackout: boolean) => {
    if (!isStageBlackoutEvent(event)) return;
    stage.setBlackout(Boolean(blackout));
    pushLiveState();
  });
  ipcMain.on('stage:close', (event) => isStageCloseEvent(event) && stage.close());

  handleIpc('presenter', 'presenter:get-state', () => presenterState());
  handleIpc('prep-mini-presenter', 'presenter:set-prefer-hud', (_event, prefer: boolean) => setPresenterPreferHud(Boolean(prefer)));
  handleIpc('mini-or-presenter', 'presenter:swap-displays', () => swapPresenterDisplays());
  handleIpc('presenter', 'presenter:update-prefs', async (_event, rawPatch: unknown) => {
    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) return;
    const obj = rawPatch as Record<string, unknown>;
    const safePatch: SettingsPatch = {};
    if (obj.console && typeof obj.console === 'object' && !Array.isArray(obj.console)) {
      const c = obj.console as Record<string, unknown>;
      const safeConsole: Partial<ConsoleSettings> = {};
      if (c.theme === 'dark' || c.theme === 'light') {
        safeConsole.theme = c.theme;
      }
      if (typeof c.fontSize === 'number' && Number.isFinite(c.fontSize)) {
        safeConsole.fontSize = Math.max(16, Math.min(30, Math.round(c.fontSize)));
      }
      if (Object.keys(safeConsole).length > 0) {
        safePatch.console = safeConsole;
      }
    }
    if (obj.prompter && typeof obj.prompter === 'object' && !Array.isArray(obj.prompter)) {
      const p = obj.prompter as Record<string, unknown>;
      if (p.scriptLayout === 'beats' || p.scriptLayout === 'paragraph') {
        safePatch.prompter = { scriptLayout: p.scriptLayout };
      }
    }
    if (!safePatch.console && !safePatch.prompter) return;
    await updateSettings(safePatch);
    prep.settingsChanged();
    pushHudStatus();
    pushLiveState();
  });

  // PPT 创作坊 (HTML Deck Studio) IPC.
  handleIpc('prep', 'studio:get-state', () => studio.state());
  handleIpc('prep', 'studio:pick-hub-files', async (_event, kind: 'any' | 'doc' | 'image' | 'video') => {
    const options: Electron.OpenDialogOptions = {
      title:
        kind === 'image'
          ? tr('添加参考图片或品牌标识')
          : kind === 'video'
            ? tr('添加演示视频（支持 MP4 / WebM / MOV / M4V）')
            : kind === 'doc'
              ? tr('添加汇报参考文档')
              : tr('添加参考文档、图片或演示视频'),
      buttonLabel: tr('添加'),
      properties: ['openFile', 'multiSelections'],
      filters:
        kind === 'image'
          ? [{ name: tr('图片与标识 (.png, .jpg, .webp, .gif, .svg, .avif)'), extensions: HUB_IMAGE_EXTENSIONS }]
          : kind === 'video'
            ? [{ name: tr('演示视频 (.mp4, .webm, .mov, .m4v)'), extensions: HUB_VIDEO_EXTENSIONS }]
            : kind === 'doc'
              ? [{ name: tr('方案文档与资料 (.pdf, .docx, .md, .html, .csv, .json, .txt)'), extensions: HUB_DOC_EXTENSIONS }]
              : [
                  { name: tr('全部支持的文件（文档 / 图片 / 视频）'), extensions: HUB_ALL_EXTENSIONS },
                  { name: tr('参考文档 (.pdf, .docx, .md, .html, .csv, .json, .txt)'), extensions: HUB_DOC_EXTENSIONS },
                  { name: tr('图片与标识 (.png, .jpg, .webp, .gif, .svg, .avif)'), extensions: HUB_IMAGE_EXTENSIONS },
                  { name: tr('演示视频 (.mp4, .webm, .mov, .m4v)'), extensions: HUB_VIDEO_EXTENSIONS },
                ],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return [];
    return studio.inspectHubPaths(result.filePaths);
  });
  handleIpc('prep', 'studio:inspect-hub-paths', (_event, filePaths: string[]) => studio.inspectHubPaths(filePaths));
  handleIpc('prep', 'studio:start-from-hub', (_event, params: StudioStartFromHubParams) => studio.startFromHub(params));
  handleIpc(
    'prep',
    'studio:choose-import-pptx',
    async (
      _event,
      opts?: StudioImportPptxOptions,
    ) => {
      studio.validatePlaybookSelection(opts?.playbookId);
      const options: Electron.OpenDialogOptions = {
        title: tr('选择要翻新的 PPTX 演示文稿'),
        buttonLabel: tr('导入翻新'),
        properties: ['openFile'],
        filters: [{ name: tr('PowerPoint 演示文稿 (.pptx)'), extensions: ['pptx'] }],
      };
      const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths[0]) return null;
      return studio.importPptxForRedesign(result.filePaths[0], opts);
    },
  );
  handleIpc(
    'prep',
    'studio:import-pptx',
    (
      _event,
      pptxPath: string,
      opts?: StudioImportPptxOptions,
    ) => studio.importPptxForRedesign(pptxPath, opts),
  );
  handleIpc('prep', 'studio:rename-project', (_event, id: string, title: string) => studio.renameProject(id, title));
  handleIpc('prep', 'studio:start-project-show', async (_event, id: string, fromSlide?: number) => {
    let project: StudioProject | null = null;
    if (studio.project?.id !== id && !studio.isRunning) {
      await studio.openProject(id);
      project = studio.project?.id === id ? studio.project : null;
    } else {
      project = studio.project?.id === id ? studio.project : await loadStudioProject(id);
    }
    const htmlPath = project ? studioDeckHtmlPath(project.id) : '';
    if (!project || project.slides.length === 0 || !existsSync(htmlPath)) {
      prep.pushNotice('warning', tr('该方案尚未生成可放映的幻灯片'));
      return;
    }
    const seq = ++deckLookupSeq;
    const preview = studio.buildPreviewDeck(project);
    const hiddenSlides = project.slides
      .map((s, idx) => (s.skip ? idx + 1 : 0))
      .filter((n) => n > 0);
    await runStageWithLiveDeck(seq, preview ?? null, Boolean(preview), async () => {
      await stage.startStudioHtml({
        studioId: project.id,
        htmlPath,
        name: project.title,
        total: project.slides.length,
        deckId: preview?.id,
        fromSlide: fromSlide ?? 1,
        ...(hiddenSlides.length ? { hiddenSlides } : {}),
      });
    });
  });
  handleIpc('prep', 'studio:export-project-pdf', async (_event, id: string) => {
    const project = studio.project?.id === id ? studio.project : await loadStudioProject(id);
    if (!project || project.slides.length === 0) {
      prep.pushNotice('warning', tr('该方案尚未生成幻灯片'));
      return;
    }
    const options: Electron.SaveDialogOptions = {
      title: tr('导出 1920×1080 PDF'),
      defaultPath: `${sanitizeDialogFilename(project.title, tr('演示方案'))}.pdf`,
      filters: [{ name: tr('PDF 演示文稿 (.pdf)'), extensions: ['pdf'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (!result.canceled && result.filePath) {
      await studio.exportPdf(result.filePath, project.id);
    }
  });
  handleIpc('prep', 'studio:export-project-pptx', async (_event, id: string) => {
    const project = studio.project?.id === id ? studio.project : await loadStudioProject(id);
    if (!project || project.slides.length === 0) {
      prep.pushNotice('warning', tr('该方案尚未生成幻灯片'));
      return;
    }
    const options: Electron.SaveDialogOptions = {
      title: tr('导出可编辑 PPTX'),
      defaultPath: `${sanitizeDialogFilename(project.title, tr('演示方案'))}.pptx`,
      filters: [{ name: tr('PowerPoint 演示文稿 (.pptx)'), extensions: ['pptx'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (!result.canceled && result.filePath) {
      await studio.exportPptx(result.filePath, project.id);
    }
  });
  handleIpc('prep', 'studio:export-project-html', async (_event, id: string) => {
    const project = studio.project?.id === id ? studio.project : await loadStudioProject(id);
    if (!project || project.slides.length === 0) {
      prep.pushNotice('warning', tr('该方案尚未生成幻灯片'));
      return;
    }
    const options: Electron.SaveDialogOptions = {
      title: tr('导出独立演示 HTML'),
      defaultPath: `${sanitizeDialogFilename(project.title, tr('演示方案'))}.html`,
      filters: [{ name: tr('HTML 独立演示文稿 (.html)'), extensions: ['html'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (!result.canceled && result.filePath) {
      await studio.exportHtml(result.filePath, project.id);
    }
  });
  handleIpc('prep', 'studio:create-project', (_event, title?: string, styleId?: PptStyleId) => studio.createProject(title, styleId));
  handleIpc('prep', 'studio:open-project', (_event, id: string) => studio.openProject(id));
  handleIpc('prep', 'studio:delete-project', async (_event, id: string) => {
    stage.closeIfMatching({ studioId: id });
    const previewDeckId = liveDeck?.studio?.studioId === id ? liveDeck.id : null;
    let derivedPreviewDeckId: string | null = null;
    try {
      derivedPreviewDeckId = deckIdFor(studioDeckHtmlPath(id));
    } catch {
      derivedPreviewDeckId = null;
    }
    await studio.deleteProject(id);
    const studioState = await studio.state();
    const stillExists = studioState.projects.some((p) => p.id === id);
    if (!stillExists) {
      if (liveDeck?.studio?.studioId === id) {
        setLiveDeck(null);
      }
      if (previewDeckId) pacer.forget(previewDeckId);
      if (derivedPreviewDeckId && derivedPreviewDeckId !== previewDeckId) {
        pacer.forget(derivedPreviewDeckId);
      }
      syncEffectivePpt();
      syncMeetingContext();
      pacer.sync();
      pushHudStatus();
      pushLiveState();
    }
  });
  handleIpc('prep', 'studio:get-style-detail', (_event, styleId: PptStyleId) => studio.getStyleDetail(styleId));
  handleIpc(
    'prep',
    'studio:choose-template-sources',
    async (_event, opts?: { prompt?: string; autoRunAgent?: boolean; extractPlaybook?: boolean }) => {
      const options: Electron.OpenDialogOptions = {
        title: tr('选择带有设计或体裁结构的 PDF、HTML 或 PPTX 样稿'),
        buttonLabel: opts?.extractPlaybook ? tr('导入并双提模板与体裁') : tr('导入并提取模板'),
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: tr('设计源与样稿 (.pdf, .html, .dc.html, .pptx)'), extensions: TEMPLATE_SOURCE_EXTENSIONS }],
      };
      const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) return null;
      return studio.startTemplateProject({
        filePaths: result.filePaths,
        prompt: opts?.prompt,
        autoRunAgent: opts?.autoRunAgent,
        extractPlaybook: opts?.extractPlaybook,
      });
    },
  );
  handleIpc(
    'prep',
    'studio:start-template-project',
    (_event, params: { filePaths?: string[]; prompt?: string; autoRunAgent?: boolean; extractPlaybook?: boolean }) =>
      studio.startTemplateProject(params),
  );
  handleIpc('prep', 'studio:choose-design-sources', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('追加设计或体裁参考样稿（PDF / HTML / PPTX）'),
      buttonLabel: tr('导入'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: tr('设计源与样稿 (.pdf, .html, .dc.html, .pptx)'), extensions: TEMPLATE_SOURCE_EXTENSIONS }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (!result.canceled && result.filePaths.length > 0) {
      await studio.attachDesignSourceFiles(result.filePaths);
    }
  });
  handleIpc('prep', 'studio:attach-design-sources', (_event, filePaths: string[]) =>
    studio.attachDesignSourceFiles(filePaths),
  );
  handleIpc('prep', 'studio:publish-template', (_event, projectId?: string) => studio.publishTemplate(projectId));
  handleIpc('prep', 'studio:open-template-workspace', (_event, styleId: PptStyleId) =>
    studio.openTemplateWorkspace(styleId),
  );
  handleIpc('prep', 'studio:fork-style-to-template', (_event, styleId: PptStyleId, customName?: string) =>
    studio.forkStyleToTemplate(styleId, customName),
  );
  handleIpc('prep', 'studio:rename-custom-style', (_event, styleId: PptStyleId, name: string) =>
    studio.renameCustomStyle(styleId, name),
  );
  handleIpc('prep', 'studio:delete-custom-style', (_event, styleId: PptStyleId) => studio.deleteCustomStyle(styleId));
  handleIpc('prep', 'studio:export-custom-style', async (_event, styleId: PptStyleId) => {
    const detail = studio.getStyleDetail(styleId);
    if (!detail || detail.source !== 'custom') {
      throw new Error(tr('暂仅支持导出自定义模板'));
    }
    const safeName = sanitizeDialogFilename(detail.name, tr('自定义模板'));
    const options: Electron.SaveDialogOptions = {
      title: tr('导出模板「{0}」', detail.name),
      defaultPath: `${safeName}.zip`,
      filters: [{ name: tr('Auro 模板包 (.zip)'), extensions: ['zip'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    const outPath = result.filePath.toLowerCase().endsWith('.zip') ? result.filePath : `${result.filePath}.zip`;
    return studio.exportCustomStyle(styleId, outPath);
  });
  handleIpc('prep', 'studio:choose-import-custom-style', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('导入 Auro 模板包 (.zip)'),
      buttonLabel: tr('导入'),
      properties: ['openFile'],
      filters: [{ name: tr('Auro 模板包 (.zip)'), extensions: ['zip'] }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return studio.importCustomStyle(result.filePaths[0], 'ask');
  });
  handleIpc(
    'prep',
    'studio:import-custom-style',
    (_event, filePath: string, conflictStrategy?: 'ask' | 'copy' | 'overwrite') =>
      studio.importCustomStyle(filePath, conflictStrategy ?? 'ask'),
  );
  handleIpc('prep', 'studio:list-playbooks', () => studio.listPlaybooks());
  handleIpc('prep', 'studio:rename-custom-playbook', (_event, playbookId: string, name: string) =>
    studio.renameCustomPlaybook(playbookId, name),
  );
  handleIpc('prep', 'studio:delete-custom-playbook', (_event, playbookId: string) =>
    studio.deleteCustomPlaybook(playbookId),
  );
  handleIpc('prep', 'studio:export-custom-playbook', async (_event, playbookId: string) => {
    const target = studio.listPlaybooks().find((p) => p.id === playbookId && p.source === 'custom');
    if (!target) {
      throw new Error(tr('暂仅支持导出自定义体裁包'));
    }
    const safeName = sanitizeDialogFilename(target.name, tr('自定义体裁包'));
    const options: Electron.SaveDialogOptions = {
      title: tr('导出叙事体裁包「{0}」', target.name),
      defaultPath: `${safeName}.playbook.zip`,
      filters: [{ name: tr('Auro 体裁包 (.zip)'), extensions: ['zip'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    const outPath = result.filePath.toLowerCase().endsWith('.zip') ? result.filePath : `${result.filePath}.zip`;
    return studio.exportCustomPlaybook(playbookId, outPath);
  });
  handleIpc('prep', 'studio:choose-import-custom-playbook', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('导入 Auro 叙事体裁包 (.zip)'),
      buttonLabel: tr('导入'),
      properties: ['openFile'],
      filters: [{ name: tr('Auro 体裁包 (.zip)'), extensions: ['zip'] }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return studio.importCustomPlaybook(result.filePaths[0], 'ask');
  });
  handleIpc(
    'prep',
    'studio:import-custom-playbook',
    (_event, filePath: string, conflictStrategy?: 'ask' | 'copy' | 'overwrite') =>
      studio.importCustomPlaybook(filePath, conflictStrategy ?? 'ask'),
  );
  handleIpc('prep', 'studio:detect-zip-archive-kind', (_event, filePath: string) =>
    studio.detectZipArchiveKind(filePath),
  );
  handleIpc('prep', 'studio:choose-brief-files', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('添加参考文档、图片或演示视频'),
      buttonLabel: tr('导入'),
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: tr('全部支持的文件（文档 / 图片 / 视频）'), extensions: HUB_ALL_EXTENSIONS },
        { name: tr('方案文档与资料 (.pdf, .docx, .md, .html, .csv, .json, .txt)'), extensions: HUB_DOC_EXTENSIONS },
        { name: tr('图片与标识 (.png, .jpg, .webp, .gif, .svg, .avif)'), extensions: HUB_IMAGE_EXTENSIONS },
        { name: tr('演示视频 (.mp4, .webm, .mov, .m4v)'), extensions: HUB_VIDEO_EXTENSIONS },
      ],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (!result.canceled && result.filePaths.length > 0) {
      await studio.attachBriefFiles(result.filePaths);
    }
  });
  handleIpc('prep', 'studio:attach-brief-paths', (_event, filePaths: string[]) => studio.attachBriefFiles(filePaths));
  handleIpc('prep', 'studio:remove-brief-file', (_event, index: number) => studio.removeBriefFile(index));
  handleIpc('prep', 'studio:choose-uploaded-images', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('添加参考图片或品牌 Logo（支持 SVG / PNG / JPG / WEBP / GIF）'),
      buttonLabel: tr('添加'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: tr('图片与 Logo (.svg, .png, .jpg, .webp, .gif, .avif)'), extensions: HUB_IMAGE_EXTENSIONS }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return [];
    return studio.attachUploadedImages(result.filePaths.map((filePath) => ({ filePath })));
  });
  handleIpc(
    'prep',
    'studio:attach-uploaded-images',
    (_event, items: Array<{ filePath?: string; name?: string; dataUrl?: string }>) =>
      studio.attachUploadedImages(items),
  );
  handleIpc('prep', 'studio:remove-uploaded-image', (_event, imageId: string) => studio.removeUploadedImage(imageId));
  handleIpc('prep', 'studio:choose-uploaded-videos', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('添加演示视频（支持 MP4 / WebM / MOV / M4V）'),
      buttonLabel: tr('添加'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: tr('演示视频 (.mp4, .webm, .mov, .m4v)'), extensions: HUB_VIDEO_EXTENSIONS }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return [];
    return studio.attachUploadedVideos(result.filePaths);
  });
  handleIpc('prep', 'studio:attach-uploaded-videos', (_event, filePaths: string[]) =>
    studio.attachUploadedVideos(filePaths),
  );
  handleIpc('prep', 'studio:remove-uploaded-video', (_event, videoId: string) => studio.removeUploadedVideo(videoId));
  handleIpc(
    'prep',
    'studio:save-uploaded-video-poster',
    (_event, videoId: string, posterDataUrl: string, durationSec?: number, expectedProjectId?: string) =>
      studio.saveUploadedVideoPoster(videoId, posterDataUrl, durationSec, expectedProjectId),
  );
  handleIpc(
    'prep',
    'studio:update-brief',
    (_event, patch: { background?: string; notes?: string }, expectedProjectId?: string) =>
      studio.updateBrief(patch, expectedProjectId),
  );
  handleIpc('prep', 'studio:send-chat', (_event, params: StudioSendChatParams) => studio.sendChat(params));
  handleIpc('prep', 'studio:interject', (_event, params: StudioInterjectParams) => studio.interject(params));
  handleIpc('prep', 'studio:new-session', (_event, title?: string, channel?: StudioChatChannel) =>
    studio.createChatSession(title, channel),
  );
  handleIpc('prep', 'studio:switch-session', (_event, sessionId: string, channel?: StudioChatChannel) =>
    studio.switchChatSession(sessionId, channel),
  );
  handleIpc('prep', 'studio:delete-session', (_event, sessionId: string, channel?: StudioChatChannel) =>
    studio.deleteChatSession(sessionId, channel),
  );
  handleIpc('prep', 'studio:save-outline', (_event, outline: StudioOutline, expectedProjectId?: string) =>
    studio.saveOutline(outline, expectedProjectId),
  );
  handleIpc('prep', 'studio:export-outline', async () => {
    const title = sanitizeDialogFilename(studio.project?.title, tr('演示方案'));
    const options: Electron.SaveDialogOptions = {
      title: tr('导出方案大纲 (.md)'),
      defaultPath: tr('{0}-大纲.md', title),
      filters: [{ name: tr('Markdown 文档 (.md)'), extensions: ['md'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (!result.canceled && result.filePath) {
      await studio.exportOutlineMd(result.filePath);
    }
  });
  handleIpc('prep', 'studio:generate-deck', (_event, opts?: { onlyPending?: boolean }) =>
    studio.generateDeck(false, opts),
  );
  handleIpc('prep', 'studio:stop', () => studio.stop());
  handleIpc(
    'prep',
    'studio:update-section',
    (_event, slideIndex: number, sectionHtml: string, reason?: string, expectedProjectId?: string) =>
      studio.updateSectionHtml(slideIndex, sectionHtml, reason, expectedProjectId),
  );
  handleIpc(
    'prep',
    'studio:update-cards',
    (_event, slideIndex: number, cards: SlideCards, expectedProjectId?: string) =>
      studio.updateSlideCards(slideIndex, cards, expectedProjectId),
  );
  handleIpc('prep', 'studio:dismiss-cards-stale', (_event, slideIndex: number) =>
    studio.dismissSlideCardsStale(slideIndex),
  );
  handleIpc('prep', 'studio:update-slide-budget', (_event, slideIndex: number, budgetSec: number) =>
    studio.updateSlideBudget(slideIndex, budgetSec),
  );
  handleIpc(
    'prep',
    'studio:rewrite-slide-cards',
    (_event, slideIndex: number, action: StudioScriptRewriteAction, customInstruction?: string) =>
      studio.rewriteSlideCards(slideIndex, action, customInstruction),
  );
  handleIpc('prep', 'studio:rebalance-scripts', (_event, talkSec: number, rewriteStaleScripts?: boolean) =>
    studio.rebalanceTalkTiming(talkSec, Boolean(rewriteStaleScripts)),
  );
  handleIpc('prep', 'studio:generate-scripts', (_event, opts?: StudioGenerateScriptsOptions) =>
    studio.generateDeckScripts(opts),
  );
  handleIpc(
    'prep',
    'studio:rail-mutate',
    (
      _event,
      sections: string[],
      op?: { op?: string; index?: number; from?: number; to?: number },
      expectedProjectId?: string,
    ) => studio.applyRailMutation(sections, op, expectedProjectId),
  );
  handleIpc('prep', 'studio:switch-layout', (_event, slideIndex: number, layoutId: string) =>
    studio.switchSlideLayout(slideIndex, layoutId),
  );
  handleIpc('prep', 'studio:step-delta', (_event, slideIndex: number, delta: 1 | -1, targetText?: string) =>
    studio.stepGroupDelta(slideIndex, delta, targetText),
  );
  handleIpc(
    'prep',
    'studio:shorten-overflow',
    (_event, slideIndex: number, targetSnippet?: string, issues?: { why: string; text: string }[]) =>
      studio.shortenOverflow(slideIndex, targetSnippet, issues),
  );
  handleIpc('prep', 'studio:restore-revision', (_event, slideId: string, revId: string) =>
    studio.restoreRevision(slideId, revId),
  );
  handleIpc('prep', 'studio:restore-script-revision', (_event, slideId: string, revId: string) =>
    studio.restoreScriptRevision(slideId, revId),
  );
  handleIpc('prep', 'studio:get-script-revision', (_event, slideId: string, revId: string) =>
    studio.getScriptRevision(slideId, revId),
  );
  handleIpc('prep', 'studio:undo-slide', (_event, slideIndex: number) => studio.undoSlide(slideIndex));
  handleIpc('prep', 'studio:redo-slide', (_event, slideIndex: number) => studio.redoSlide(slideIndex));
  handleIpc('prep', 'studio:undo-agent-turn', (_event, messageId: string, channel?: StudioChatChannel) =>
    studio.undoAgentTurn(messageId, channel),
  );
  handleIpc(
    'prep',
    'studio:apply-tweaks',
    (
      _event,
      patch: { styleId?: PptStyleId; brandName?: string; projectName?: string; talkSec?: number; qaSec?: number },
    ) => studio.applyTweaks(patch),
  );
  handleIpc('prep', 'studio:choose-logo', async () => {
    const options: Electron.OpenDialogOptions = {
      title: tr('选择品牌 Logo 图片（支持 SVG / PNG / WEBP / JPG）'),
      buttonLabel: tr('选用'),
      properties: ['openFile'],
      filters: [{ name: tr('图片与 Logo (.svg, .png, .webp, .jpg, .gif, .avif)'), extensions: HUB_IMAGE_EXTENSIONS }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (!result.canceled && result.filePaths[0]) {
      await studio.uploadBrandLogo(result.filePaths[0]);
    }
  });
  handleIpc(
    'prep',
    'studio:save-uploaded-image-to-assets',
    (
      _event,
      imageId: string,
      opts: {
        scope: AssetScope;
        wikiId?: string | null;
        kind?: AssetKind;
        name?: string;
        tags?: string[];
        description?: string;
        logoVariant?: LogoVariant;
        iconColorMode?: IconColorMode;
      },
      expectedStudioId?: string,
    ) => studio.saveUploadedImageToAssets(imageId, opts, expectedStudioId),
  );
  handleIpc(
    'prep',
    'studio:attach-library-assets',
    (_event, assetIds: string[], expectedStudioId?: string) =>
      studio.attachLibraryAssets(assetIds, expectedStudioId),
  );
  handleIpc(
    'prep',
    'studio:apply-asset-to-slot',
    (_event, slotId: string, assetId: string, expectedStudioId?: string) =>
      studio.applyAssetToSlot(slotId, assetId, expectedStudioId),
  );
  handleIpc(
    'prep',
    'studio:apply-asset-as-logo',
    (_event, assetId: string, expectedStudioId?: string) =>
      studio.applyAssetAsLogo(assetId, expectedStudioId),
  );
  handleIpc(
    'prep',
    'studio:replace-slide-icon',
    (
      _event,
      slideIndex: number,
      target: StudioReplaceSlideIconTarget,
      assetId: string,
      expectedStudioId?: string,
    ) => studio.replaceSlideIcon(slideIndex, target, assetId, expectedStudioId),
  );
  handleIpc(
    'prep',
    'studio:check-outdated-assets',
    (_event, expectedStudioId?: string) => studio.checkOutdatedLibraryAssets(expectedStudioId),
  );
  handleIpc(
    'prep',
    'studio:sync-outdated-assets',
    (_event, assetIds?: string[], expectedStudioId?: string) =>
      studio.syncOutdatedLibraryAssets(
        Array.isArray(assetIds) ? assetIds.filter((i): i is string => typeof i === 'string') : undefined,
        expectedStudioId,
      ),
  );
  handleIpc('prep', 'studio:generate-images', (_event, slotIds?: string[], force?: boolean) =>
    studio.generateImages(slotIds, Boolean(force)),
  );
  handleIpc('prep', 'studio:choose-slot-image', async (_event, slotId: string) => {
    const options: Electron.OpenDialogOptions = {
      title: tr('选择配图、矢量图或产品截图'),
      buttonLabel: tr('置入画布'),
      properties: ['openFile'],
      filters: [{ name: tr('图片与矢量图 (.png, .jpg, .webp, .svg, .gif, .avif)'), extensions: HUB_IMAGE_EXTENSIONS }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (!result.canceled && result.filePaths[0]) {
      await studio.setLocalSlotImage(slotId, result.filePaths[0]);
    }
  });
  handleIpc('prep', 'studio:attach-slot-image', (_event, slotId: string, filePath: string) =>
    studio.setLocalSlotImage(slotId, filePath),
  );
  handleIpc('prep', 'studio:choose-slot-video', async (_event, slotId: string) => {
    const options: Electron.OpenDialogOptions = {
      title: tr('选择演示视频（支持 H.264 MP4 / WebM / MOV）'),
      buttonLabel: tr('置入画布'),
      properties: ['openFile'],
      filters: [{ name: tr('视频 (.mp4, .webm, .mov, .m4v)'), extensions: ['mp4', 'webm', 'mov', 'm4v'] }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (!result.canceled && result.filePaths[0]) {
      return await studio.stageSlotVideo(slotId, result.filePaths[0]);
    }
    return null;
  });
  handleIpc('prep', 'studio:stage-slot-video', (_event, slotId: string, filePath: string) =>
    studio.stageSlotVideo(slotId, filePath),
  );
  handleIpc('prep', 'studio:stage-slot-video-bytes', (_event, slotId: string, fileName: string, bytes: Uint8Array) =>
    studio.stageSlotVideoBytes(slotId, fileName, bytes),
  );
  handleIpc(
    'prep',
    'studio:commit-slot-video',
    (_event, slotId: string, expectedProjectId: string, relSrc: string, posterDataUrl?: string, durationSec?: number) =>
      studio.commitSlotVideo(slotId, expectedProjectId, relSrc, posterDataUrl, durationSec),
  );
  handleIpc('prep', 'studio:discard-staged-slot-video', (_event, projectId: string, relSrc: string, copiedFresh: boolean) =>
    studio.discardStagedSlotVideo(projectId, relSrc, copiedFresh),
  );
  handleIpc('prep', 'studio:attach-slot-video', (_event, slotId: string, filePath: string) =>
    studio.setLocalSlotVideo(slotId, filePath),
  );
  handleIpc(
    'prep',
    'studio:save-slot-video-poster',
    (_event, slotId: string, posterDataUrl: string, durationSec?: number, expectedProjectId?: string, expectedSrc?: string) =>
      studio.saveSlotVideoPoster(slotId, posterDataUrl, durationSec, expectedProjectId, expectedSrc),
  );
  handleIpc(
    'prep',
    'studio:update-slot-video-options',
    (_event, slotId: string, options: { autoplay?: boolean; loop?: boolean; muted?: boolean; fit?: 'contain' | 'cover' }) =>
      studio.updateSlotVideoOptions(slotId, options),
  );
  handleIpc(
    'prep',
    'studio:update-slot-prompt',
    (_event, slotId: string, prompt: string, expectedProjectId?: string) =>
      studio.updateSlotPrompt(slotId, prompt, expectedProjectId),
  );
  handleIpc('prep', 'studio:write-sidecar', (_event, fileName: string, content: string, expectedProjectId?: string) =>
    studio.writeSidecar(fileName, content, expectedProjectId),
  );
  handleIpc('prep', 'studio:run-check', () => studio.runLayoutCheck());
  handleIpc('prep', 'studio:export-pdf', async () => {
    const title = sanitizeDialogFilename(studio.project?.title, tr('演示方案'));
    const options: Electron.SaveDialogOptions = {
      title: tr('导出 1920×1080 PDF'),
      defaultPath: `${title}.pdf`,
      filters: [{ name: tr('PDF 演示文稿 (.pdf)'), extensions: ['pdf'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (!result.canceled && result.filePath) {
      await studio.exportPdf(result.filePath);
    }
  });
  handleIpc('prep', 'studio:export-pptx', async () => {
    const title = sanitizeDialogFilename(studio.project?.title, tr('演示方案'));
    const options: Electron.SaveDialogOptions = {
      title: tr('导出可编辑 PPTX'),
      defaultPath: `${title}.pptx`,
      filters: [{ name: tr('PowerPoint 演示文稿 (.pptx)'), extensions: ['pptx'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (!result.canceled && result.filePath) {
      await studio.exportPptx(result.filePath);
    }
  });
  handleIpc('prep', 'studio:export-html', async () => {
    const title = sanitizeDialogFilename(studio.project?.title, tr('演示方案'));
    const options: Electron.SaveDialogOptions = {
      title: tr('导出独立演示 HTML'),
      defaultPath: `${title}.html`,
      filters: [{ name: tr('HTML 独立演示文稿 (.html)'), extensions: ['html'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (!result.canceled && result.filePath) {
      await studio.exportHtml(result.filePath);
    }
  });
  handleIpc('prep', 'studio:preview-sync', (_event, expectedProjectId?: string) =>
    studio.previewSyncToPrep(expectedProjectId),
  );
  handleIpc('prep', 'studio:sync-to-prep', async (_event, keepEditedCards?: boolean, expectedProjectId?: string) => {
    const proj = studio.project;
    if (expectedProjectId !== undefined && (!proj || proj.id !== expectedProjectId)) {
      throw new Error(tr('当前方案已切换，已取消同步'));
    }
    if (proj) {
      if (proj.linkedDeckId) clearDeckDeleted(proj.linkedDeckId);
      clearDeckDeleted(deckIdFor(studioDeckHtmlPath(proj.id)));
    }
    const deckId = await studio.syncToPrep(keepEditedCards !== false, expectedProjectId);
    if (deckId) await prep.openDeck(deckId);
    return deckId ?? null;
  });
  handleIpc('prep', 'studio:set-wiki', (_event, wikiId: string | null) => studio.setProjectWiki(wikiId));
  handleIpc('prep', 'studio:assign-project-wiki', async (_event, studioId: string, wikiId: string | null) => {
    const ok = await studio.assignProjectWiki(studioId, wikiId);
    // If the currently open Prep deck is linked to this studio project, reload it so UI reflects new project badge immediately.
    if (ok && prep.deck?.studio?.studioId === studioId) {
      await prep.openDeck(prep.deck.id);
    }
    return ok;
  });
  handleIpc('prep', 'studio:start-preview-show', async (_event, fromSlide?: number) => {
    const project = studio.project;
    const htmlPath = project ? studioDeckHtmlPath(project.id) : '';
    if (!project || project.slides.length === 0 || !existsSync(htmlPath)) {
      prep.pushNotice('warning', tr('该方案尚未生成可放映的幻灯片'));
      return;
    }
    const seq = ++deckLookupSeq;
    const preview = studio.buildPreviewDeck(project);
    const hiddenSlides = project.slides
      .map((s, idx) => (s.skip ? idx + 1 : 0))
      .filter((n) => n > 0);
    await runStageWithLiveDeck(seq, preview ?? null, Boolean(preview), async () => {
      await stage.startStudioHtml({
        studioId: project.id,
        htmlPath,
        name: project.title,
        total: project.slides.length,
        deckId: preview?.id,
        fromSlide: fromSlide ?? 1,
        ...(hiddenSlides.length ? { hiddenSlides } : {}),
      });
    });
  });

  // Project Knowledge Base (LLM Wiki)
  handleIpc('prep', 'wiki:get-state', () => wiki.state());
  handleIpc('prep', 'wiki:search-knowledge', (_event, query: string) => wiki.searchKnowledge(query));
  handleIpc('prep', 'wiki:open', (_event, id: string | null) => wiki.openWiki(id));
  handleIpc(
    'prep',
    'wiki:create',
    (_event, input: { name: string; description?: string; accentColor?: string; icon?: string; open?: boolean }) =>
      wiki.create(input),
  );
  handleIpc(
    'prep',
    'wiki:update-meta',
    (
      _event,
      id: string,
      patch: { name?: string; description?: string; accentColor?: string; icon?: string; pinned?: boolean; archived?: boolean },
    ) => wiki.updateMeta(id, patch),
  );
  handleIpc('prep', 'wiki:delete', (_event, id: string) => wiki.delete(id));
  handleIpc('prep', 'wiki:update-page', (_event, id: string, slug: WikiPageSlug, markdown: string) =>
    wiki.updatePage(id, slug, markdown),
  );
  handleIpc('prep', 'wiki:choose-files', async (_event, id: string) => {
    const options: Electron.OpenDialogOptions = {
      title: tr('导入项目知识库资料'),
      buttonLabel: tr('导入并编译'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: tr('项目文档与资料'), extensions: BRIEF_EXTENSIONS }],
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return wiki.state().activeWiki;
    return wiki.ingestFiles(id, result.filePaths);
  });
  handleIpc('prep', 'wiki:ingest-paths', (_event, id: string, filePaths: string[]) => wiki.ingestFiles(id, filePaths));
  handleIpc('prep', 'wiki:ingest-note', (_event, id: string, title: string, text: string) =>
    wiki.ingestNote(id, title, text),
  );
  handleIpc('prep', 'wiki:read-raw', (_event, id: string, sourceId: string) => wiki.readRawSource(id, sourceId));
  handleIpc('prep', 'wiki:delete-raw', (_event, id: string, sourceId: string) => wiki.deleteRawSource(id, sourceId));
  handleIpc(
    'prep',
    'wiki:capture-qa',
    async (_event, id: string, drafts: WikiQaDraft[]) => {
      return wiki.captureQa(id, drafts);
    },
  );
  handleIpc(
    'prep',
    'wiki:upsert-qa',
    (
      _event,
      id: string,
      payload: {
        id?: string;
        badge?: string;
        question: string;
        variants?: string[];
        lead: string;
        items: string[];
        note?: string;
        deckName?: string;
      },
    ) => wiki.upsertQaItem(id, payload),
  );
  handleIpc('prep', 'wiki:delete-qa', (_event, id: string, qaId: string) => wiki.deleteQaItem(id, qaId));
  handleIpc('prep', 'wiki:resolve-conflict', (_event, id: string, conflictId: string, choice: 'keep' | 'adopt') =>
    wiki.resolveConflict(id, conflictId, choice),
  );
  handleIpc('prep', 'wiki:detect-similar-qa', (_event, id: string, questions: string[]) =>
    wiki.detectSimilarQa(id, questions),
  );
  handleIpc('prep', 'wiki:open-in-finder', (_event, id: string) => wiki.openInFinder(id));
  handleIpc('prep', 'wiki:get-path', (_event, id: string, target?: WikiPathTarget) => wiki.getPath(id, target));
  handleIpc('prep', 'wiki:get-agent-access', (_event, id: string) => wiki.getAgentAccess(id));
  handleIpc(
    'prep',
    'wiki:chat',
    (
      _event,
      idOrParams: string | WikiChatSendParams,
      prompt?: string,
      scope?: WikiChatScope,
    ) => {
      if (typeof idOrParams === 'string') {
        return wiki.chat(idOrParams, typeof prompt === 'string' ? prompt : '', scope);
      }
      if (!idOrParams || typeof idOrParams !== 'object' || Array.isArray(idOrParams) || typeof idOrParams.wikiId !== 'string') {
        return wiki.state().activeWiki;
      }
      return wiki.chat(idOrParams);
    },
  );
  handleIpc('prep', 'wiki:chat-stop', (_event, wikiId: string) => {
    if (typeof wikiId === 'string') wiki.stopChat(wikiId);
  });
  handleIpc('prep', 'wiki:clear-chat', (_event, id: string) =>
    typeof id === 'string' ? wiki.clearChat(id) : null,
  );
  handleIpc('prep', 'wiki:mark-chat-saved-qa', (_event, id: string, messageId: string) =>
    typeof id === 'string' && typeof messageId === 'string' ? wiki.markChatMessageSavedQa(id, messageId) : null,
  );
  handleIpc('prep', 'wiki:new-chat-session', (_event, wikiId: string, title?: string) =>
    typeof wikiId === 'string' ? wiki.newChatSession(wikiId, typeof title === 'string' ? title : undefined) : null,
  );
  handleIpc('prep', 'wiki:switch-chat-session', (_event, wikiId: string, sessionId: string) =>
    typeof wikiId === 'string' && typeof sessionId === 'string' ? wiki.switchChatSession(wikiId, sessionId) : null,
  );
  handleIpc('prep', 'wiki:delete-chat-session', (_event, wikiId: string, sessionId: string) =>
    typeof wikiId === 'string' && typeof sessionId === 'string' ? wiki.deleteChatSession(wikiId, sessionId) : null,
  );
  handleIpc('prep', 'wiki:rename-chat-session', (_event, wikiId: string, sessionId: string, title: string) =>
    typeof wikiId === 'string' && typeof sessionId === 'string' && typeof title === 'string'
      ? wiki.renameChatSession(wikiId, sessionId, title)
      : null,
  );
  handleIpc('prep', 'wiki:set-chat-model', (_event, wikiId: string, modelSelection: WikiChatModelSelection) =>
    typeof wikiId === 'string' && modelSelection && typeof modelSelection === 'object' && !Array.isArray(modelSelection)
      ? wiki.setChatModelSelection(wikiId, modelSelection)
      : null,
  );
  handleIpc('prep', 'wiki:extract-qa-from-chat', (_event, wikiId: string, messageId: string) =>
    typeof wikiId === 'string' && typeof messageId === 'string' ? wiki.extractQaFromChat(wikiId, messageId) : null,
  );
  handleIpc('prep', 'wiki:pick-chat-files', async (_event, kind?: 'any' | 'doc' | 'image') => {
    const safeKind = kind === 'doc' || kind === 'image' ? kind : 'any';
    const imgExts = [...WIKI_CHAT_IMAGE_EXTENSIONS];
    const filters =
      safeKind === 'image'
        ? [{ name: tr('参考图片'), extensions: imgExts }]
        : safeKind === 'doc'
          ? [{ name: tr('参考文档'), extensions: BRIEF_EXTENSIONS }]
          : [{ name: tr('文档与图片'), extensions: [...BRIEF_EXTENSIONS, ...imgExts] }];
    const options: Electron.OpenDialogOptions = {
      title: safeKind === 'image' ? tr('添加临时参考图片') : tr('添加临时参考附件（仅本轮生效）'),
      buttonLabel: tr('附加到对话'),
      properties: ['openFile', 'multiSelections'],
      filters,
    };
    const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return [];
    return wiki.inspectChatAttachments(result.filePaths);
  });
  handleIpc('prep', 'wiki:inspect-chat-attachments', (_event, filePaths: string[]) => {
    if (!Array.isArray(filePaths)) return [];
    return wiki.inspectChatAttachments(filePaths.filter((p): p is string => typeof p === 'string'));
  });
  handleIpc(
    'prep',
    'wiki:suggest-clusters',
    (
      _event,
      proposals: Array<{ key: string; title: string; sourceKind: 'studio' | 'ppt' | 'pdf'; slideCount: number }>,
    ) => wiki.suggestClusters(proposals),
  );

  // PPT Asset Library (Global & Project Visual Assets)
  const ASSET_PICK_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg'];
  handleIpc('prep', 'assets:get-state', () => assets.getAssetsState());
  handleIpc(
    'prep',
    'assets:pick-files',
    async (
      _event,
      opts?: { scope?: AssetScope; wikiId?: string | null; defaultKind?: AssetKind; tags?: string[] },
    ) => {
      const options: Electron.OpenDialogOptions = {
        title: tr('上传 PPT 资源库素材（支持 PNG / JPG / WebP / GIF / AVIF / SVG）'),
        buttonLabel: tr('导入资源库'),
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: tr('图片与矢量素材 (.png, .jpg, .webp, .gif, .avif, .svg)'),
            extensions: ASSET_PICK_EXTENSIONS,
          },
        ],
      };
      const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) {
        return { added: [], duplicates: [], skipped: [] };
      }
      return assets.pickFiles(result.filePaths, opts);
    },
  );
  handleIpc(
    'prep',
    'assets:ingest-paths',
    (
      _event,
      filePaths: string[],
      opts?: {
        scope?: AssetScope;
        wikiId?: string | null;
        kind?: AssetKind;
        tags?: string[];
        description?: string;
        logoVariant?: LogoVariant;
        iconColorMode?: IconColorMode;
      },
    ) => assets.ingestPaths(Array.isArray(filePaths) ? filePaths.filter((p): p is string => typeof p === 'string') : [], opts),
  );
  handleIpc('prep', 'assets:ingest-bytes', (_event, payload: AssetIngestBytesPayload) => assets.ingestBytes(payload));
  handleIpc('prep', 'assets:update-meta', (_event, id: string, patch: AssetUpdateMetaPatch) =>
    assets.updateMeta(id, patch),
  );
  handleIpc('prep', 'assets:set-brand-default', (_event, id: string, enabled: boolean) =>
    assets.setBrandDefault(id, Boolean(enabled)),
  );
  handleIpc('prep', 'assets:get-usages', (_event, id: string) => assets.getUsages(id));
  handleIpc(
    'prep',
    'assets:get-inline-svg',
    (_event, id: string, opts?: { colorMode?: IconColorMode; stripDimensions?: boolean }) =>
      assets.getInlineSvg(id, opts),
  );
  handleIpc('prep', 'assets:delete', (_event, ids: string[]) =>
    assets.delete(Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string') : []),
  );
  handleIpc('prep', 'assets:open-in-finder', (_event, id?: string) => assets.openInFinder(id));
  handleIpc(
    'prep',
    'assets:analyze',
    (_event, ids: string[], opts?: { force?: boolean }) =>
      assets.analyzeAssets(
        Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string') : [],
        opts,
      ),
  );
  handleIpc(
    'prep',
    'assets:replace-file',
    (_event, id: string, source: AssetReplaceFileSource) => assets.replaceAssetFile(id, source),
  );
  handleIpc(
    'prep',
    'assets:batch-update-meta',
    (_event, ids: string[], patch: AssetBatchUpdatePatch) =>
      assets.batchUpdateMeta(
        Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string') : [],
        patch,
      ),
  );
  handleIpc(
    'prep',
    'assets:pick-import-zip',
    async (
      _event,
      opts?: { scope?: AssetScope; wikiId?: string | null; kind?: AssetKind; tags?: string[] },
    ) => {
      const options: Electron.OpenDialogOptions = {
        title: tr('导入素材包 / 图标包 (.zip)'),
        buttonLabel: tr('导入资源库'),
        properties: ['openFile'],
        filters: [{ name: tr('素材压缩包 (.zip)'), extensions: ['zip'] }],
      };
      const result = prepWindow ? await dialog.showOpenDialog(prepWindow, options) : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) return null;
      return assets.importAssetZip(result.filePaths[0], opts);
    },
  );
  handleIpc(
    'prep',
    'assets:import-zip-path',
    (
      _event,
      zipPath: string,
      opts?: { scope?: AssetScope; wikiId?: string | null; kind?: AssetKind; tags?: string[] },
    ) => assets.importAssetZip(String(zipPath || ''), opts),
  );
  handleIpc('prep', 'assets:export-zip', async (_event, ids?: string[]) => {
    const cleanIds = Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string') : undefined;
    const defaultTitle =
      cleanIds && cleanIds.length === 1
        ? sanitizeDialogFilename(assets.getRecord(cleanIds[0])?.name, 'auro-assets-pack')
        : 'auro-assets-pack';
    const options: Electron.SaveDialogOptions = {
      title: tr('导出 PPT 资源库素材包 (.zip)'),
      defaultPath: `${defaultTitle}.zip`,
      filters: [{ name: tr('Auro 素材包 (.zip)'), extensions: ['zip'] }],
    };
    const result = prepWindow ? await dialog.showSaveDialog(prepWindow, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    const outPath = result.filePath.toLowerCase().endsWith('.zip') ? result.filePath : `${result.filePath}.zip`;
    return assets.exportAssetZip(outPath, cleanIds);
  });
  handleIpc(
    'prep',
    'assets:list-builtin-icons',
    (_event, opts?: { category?: string; query?: string; limit?: number }): BuiltinIconSummary[] => {
      const cleanOpts =
        opts && typeof opts === 'object'
          ? {
              ...(typeof opts.category === 'string' ? { category: opts.category } : {}),
              ...(typeof opts.query === 'string' ? { query: opts.query } : {}),
              ...(typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? { limit: opts.limit } : {}),
            }
          : undefined;
      return listBuiltinIconSummaries(cleanOpts);
    },
  );
}

function isMediaPermittedWebContents(contents: Electron.WebContents | null | undefined): boolean {
  if (!contents || contents.isDestroyed()) return false;
  if (!isTrustedAppFrame(contents.mainFrame)) return false;
  return Boolean(
    (prepWindow && !prepWindow.isDestroyed() && prepWindow.webContents === contents) ||
      follower.isListener(contents) ||
      meeting.isListener(contents),
  );
}

function isDisplayCapturePermittedWebContents(contents: Electron.WebContents | null | undefined): boolean {
  if (!contents || contents.isDestroyed()) return false;
  if (!isTrustedAppFrame(contents.mainFrame)) return false;
  return meeting.isListener(contents) && meeting.state().recording?.mode === 'online';
}

function isClipboardWritePermittedWebContents(contents: Electron.WebContents | null | undefined): boolean {
  if (!contents || contents.isDestroyed()) return false;
  if (!isTrustedAppFrame(contents.mainFrame)) return false;
  return Boolean(prepWindow && !prepWindow.isDestroyed() && prepWindow.webContents === contents);
}

function installApplicationMenu(): void {
  if (process.platform === 'darwin') return;
  if (typeof Menu?.buildFromTemplate !== 'function' || typeof Menu?.setApplicationMenu !== 'function') return;
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: tr('文件'),
      submenu: [
        {
          label: tr('退出 {0}', appName),
          accelerator: 'CmdOrCtrl+Q',
          click: () => app.quit(),
        },
        { role: 'quit', label: tr('关闭应用'), accelerator: 'Alt+F4' },
      ],
    },
    { role: 'editMenu' },
    {
      label: tr('视图'),
      submenu: [
        ...(!app.isPackaged ? ([{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }] as Electron.MenuItemConstructorOptions[]) : []),
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock || quitting) return;
  // Block renderer-initiated browser downloads on defaultSession (all legitimate exports use dialog.showSaveDialog).
  session.defaultSession.on('will-download', (event) => {
    event.preventDefault();
  });
  // Default-deny permissions on the default session; only trusted app main frames may access mic/media
  // or sanitized clipboard writes, and display-capture is strictly limited to the online meeting listener
  // for system-audio loopback.
  session.defaultSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    if (details?.isMainFrame === false) return false;
    if (permission === 'media' && isMediaPermittedWebContents(webContents)) {
      return true;
    }
    if (permission === 'display-capture' && isDisplayCapturePermittedWebContents(webContents)) {
      return true;
    }
    if (permission === 'clipboard-sanitized-write' && isClipboardWritePermittedWebContents(webContents)) {
      return true;
    }
    return false;
  });
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const frameUrl = details?.requestingUrl || webContents.getURL();
    if (details?.isMainFrame !== false && isTrustedAppUrl(frameUrl)) {
      if (permission === 'media' && isMediaPermittedWebContents(webContents)) {
        callback(true);
        return;
      }
      if (permission === 'display-capture' && isDisplayCapturePermittedWebContents(webContents)) {
        callback(true);
        return;
      }
      if (permission === 'clipboard-sanitized-write' && isClipboardWritePermittedWebContents(webContents)) {
        callback(true);
        return;
      }
    }
    callback(false);
  });

  setCustomStylesRoot(path.join(app.getPath('userData'), 'ppt-styles'));
  setCustomPlaybooksRoot(path.join(app.getPath('userData'), 'studio-playbooks'));
  installStudioProtocolHandler();
  installMeetingMediaProtocolHandler();
  await loadSettings();
  if (quitting) return;
  installApplicationMenu();
  subscribeUiLocale(() => {
    invalidateStyleCache();
    installApplicationMenu();
    presenterWin.refreshTitle();
    stage.refreshTitle();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && isKnownAppWebContents(win.webContents)) {
        sendTo(win, 'ui:locale-changed', uiLocale());
      }
    }
    pushHudStatus();
    pushLiveState();
  });
  mode = prompterSettings().mode;
  miniCustomPos = loadSavedMiniCustomPos();
  registerIpc();
  studio.on('changed', (state) => {
    sendTo(prepWindow, 'studio-state', state);
  });
  studio.on('progress', (payload) => {
    sendTo(prepWindow, 'studio-progress', payload);
  });
  studio.on('agent-turn', (payload) => {
    sendTo(prepWindow, 'studio-agent-turn', payload);
  });
  studio.on('focus-slide', (payload) => {
    sendTo(prepWindow, 'studio-focus-slide', payload);
  });
  studio.on('section-updated', (payload) => {
    sendTo(prepWindow, 'studio-section-updated', payload);
  });
  studio.on('rail-reconciled', (payload) => {
    sendTo(prepWindow, 'studio-rail-reconciled', payload);
  });
  studio.on('notice', ({ kind, text }: { kind: 'success' | 'info' | 'warning' | 'error'; text: string }) => {
    prep.pushNotice(kind, text);
  });
  wiki.on('changed', (state) => {
    sendTo(prepWindow, 'wiki-state', state);
  });
  wiki.on('chat-turn', (payload) => {
    sendTo(prepWindow, 'wiki-chat-turn', payload);
  });
  wiki.on('notice', ({ kind, text }: { kind: 'success' | 'info' | 'warning' | 'error'; text: string }) => {
    prep.pushNotice(kind, text);
  });
  assets.on('changed', (state) => {
    sendTo(prepWindow, 'assets-state', state);
  });
  assets.on('notice', ({ kind, text }: { kind: 'success' | 'info' | 'warning' | 'error'; text: string }) => {
    prep.pushNotice(kind, text);
  });
  prep.on('changed', (state) => {
    if ((prep.deck?.id ?? null) !== lastPrepDeckId) {
      lastPrepDeckId = prep.deck?.id ?? null;
      pdfSlide = prep.deck?.slides[0]?.index ?? 1;
    }
    if (liveDeck && !isStudioLivePreviewDeck(liveDeck) && prep.deck?.id === liveDeck.id) {
      setLiveDeck({ ...prep.deck, sourcePath: liveDeck.sourcePath }, false, bridgeDeckLookupPath); // a moved file keeps its new path
    }
    sendTo(prepWindow, 'prep-state', state);
    syncMiniPrepState(state);
    syncEffectivePpt();
    syncMeetingContext();
    pacer.sync();
    pushHudStatus();
  });
  deckScript.on('changed', (state) => {
    sendTo(prepWindow, 'prep-script-state', state);
  });
  deckScript.on('turn', (payload) => {
    sendTo(prepWindow, 'prep-script-turn', payload);
  });
  deckScript.on('focus-slide', (payload) => {
    sendTo(prepWindow, 'prep-focus-slide', payload);
  });
  stage.on('shown', raiseHuds);
  stage.on('closed', ({ path: closedPath, slide }: { path: string; slide: number }) => {
    presenterWin.close();
    if (prep.deck && samePresentation(prep.deck.sourcePath, closedPath)) {
      pdfSlide = slide;
    }
    if (liveDeckIsStudioPreview || (liveDeck && samePresentation(liveDeck.sourcePath, closedPath))) {
      setLiveDeck(null);
    }
    syncLiveDeckWithBridge();
    syncMeetingContext();
    pacer.sync();
    pushHudStatus();
  });
  stage.on('state', () => {
    syncEffectivePpt();
    pushHudStatus();
    pushLiveState();
  });
  follower.on('beat', (beat: number) => sendTo(cardsHud, 'hud-beat-at', beat));
  follower.on('changed', () => sendTo(cardsHud, 'hud-status', hudStatus()));
  meeting.on('changed', (state) => {
    sendTo(prepWindow, 'meeting-state', state);
    sendTo(miniWindow, 'meeting-state', state);
    pushHudStatus();
    pushLiveState();
  });
  meeting.on('notice', ({ kind, text }: { kind: 'success' | 'info' | 'warning' | 'error'; text: string }) => {
    prep.pushNotice(kind, text);
  });
  let wasPaced = false;
  pacer.on('saved', (deckId: string, id: string) => sendTo(prepWindow, 'rehearsal-saved', { deckId, id }));
  pacer.on('changed', (state) => {
    sendTo(prepWindow, 'pace-state', state);
    sendTo(miniWindow, 'pace-state', state);
    if (pacer.paced !== wasPaced) {
      wasPaced = pacer.paced;
      hudHeight = Math.min(hudHeight, hudMaxHeight());
      placeHuds();
    }
    pushHudStatus();
  });
  await prep.init();
  if (quitting) return;
  await studio.init();
  if (quitting) return;
  await Promise.all([
    wiki.init().then(() => {
      wikiInitSucceeded = true;
    }).catch((err) => {
      console.error('[wiki] init failed:', err);
    }),
    meeting.init().catch((err) => {
      console.error('[meeting] init failed:', err);
    }),
  ]);
  if (quitting) return;
  syncAssetVisionConfig();
  await assets.init().catch((err) => {
    console.error('[assets] init failed:', err);
  });
  if (quitting) return;

  createHud();
  createMiniWindow();
  registerShortcuts();
  showPrepWindow();
  // Startup handles the first activation. Later Dock clicks & second-instance launches can now safely open the UI.
  startupReady = true;
  app.on('activate', expandFromMini);
  screen.on('display-added', handleDisplayAdded);
  screen.on('display-removed', handleDisplayRemoved);
  screen.on('display-metrics-changed', handleDisplayMetricsChanged);
  screenListenersAttached = true;
  pendingDisplayChange = { kind: 'startup' };
  onDisplaysChanged();

  bridge.on('state', (state: PptState) => {
    // Timestamped so page-turn latency can be measured from the terminal.
    console.log(`[ppt] ${Date.now()} ${JSON.stringify(state)}`);
    if (state.kind === 'show') stage.close();
    const before = 'path' in bridgePpt ? bridgePpt.path : null;
    const after = 'path' in state ? state : null;
    bridgePpt = state;
    syncEffectivePpt();
    // Another document came to the front (or one was opened or closed): find its cards for the HUD,
    // and refresh the list of open presentations on the home page.
    const pathChanged = (after?.path ?? null) !== before;
    if (pathChanged) {
      void prep.refreshPresentations().catch((err) => {
        console.warn('[ppt] refreshPresentations failed:', err);
      });
    }
    const liveDeckMismatch =
      !stage.isOpeningOrActive &&
      Boolean(after) &&
      (bridgeDeckLookupPath !== after!.path ||
        (liveDeck !== null && (isStudioLivePreviewDeck(liveDeck) || !showsDeck(state, liveDeck))));
    if (pathChanged || liveDeckMismatch) {
      if (!after) {
        ++deckLookupSeq;
        if (!stage.isOpeningOrActive) setLiveDeck(null);
        syncMeetingContext();
        pacer.sync();
        pushHudStatus();
        return;
      }
      syncLiveDeckWithBridge();
    }
  });
  if (quitting) return;
  bridge.start();
}).catch((err) => {
  console.error('[main] startup failed:', err);
  app.exit(1);
});

const QUIT_TEARDOWN_DEADLINE_MS = 5000;

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Stopping writes the recording audio and session metadata; let that finish before quitting.
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  let teardown: Promise<unknown> = Promise.resolve();
  try {
    clearHudRecreateTimer();
    clearMiniRecreateTimer();
    clearMiniPosSaveTimer();
    persistMiniCustomPosNow(miniCustomPos);
    clearPrepRecreateTimer();
    if (displayCheckTimer) clearTimeout(displayCheckTimer);
    displayCheckTimer = undefined;
    optimisticHideActive = false;
    if (typeof app.isReady === 'function' && app.isReady()) {
      try {
        globalShortcut.unregisterAll();
      } catch (err) {
        console.warn('[main] globalShortcut.unregisterAll failed:', err);
      }
    }
    if (screenListenersAttached && typeof app.isReady === 'function' && app.isReady()) {
      screen.removeListener('display-added', handleDisplayAdded);
      screen.removeListener('display-removed', handleDisplayRemoved);
      screen.removeListener('display-metrics-changed', handleDisplayMetricsChanged);
      screenListenersAttached = false;
    }
    bridge.stop();
    stage.close();
    presenterWin.close();
    follower.sync(null);
    prep.stop();
    assets.shutdown();
    teardown = Promise.allSettled([
      meeting.stopRecording({ skipFinalize: true }),
      pacer.close(),
      deckScript.shutdown(),
      studio.suspendSlideJobOnQuit().finally(() => studio.stop()),
      wiki.shutdown(),
      flushSettingsWrites(),
    ]);
  } catch (err) {
    console.error('[main] before-quit sync teardown error:', err);
  } finally {
    const deadline = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, QUIT_TEARDOWN_DEADLINE_MS);
      t.unref?.();
    });
    Promise.race([teardown, deadline]).finally(() => {
      try {
        meeting.shutdown();
      } catch (err) {
        console.error('[main] meeting.shutdown failed:', err);
      }
      // Defer app.quit() to a fresh macrotask so macOS AppKit finishes unwinding the cancelled
      // `[NSApplication terminate:]` turn from `event.preventDefault()`; calling `app.quit()` in
      // the same microtask causes Cocoa to silently drop it, forcing a second Cmd+Q press.
      setTimeout(() => {
        app.quit();
      }, 0);
    });
  }
});

app.on('will-quit', () => {
  clearHudRecreateTimer();
  clearMiniRecreateTimer();
  clearMiniPosSaveTimer();
  clearPrepRecreateTimer();
  if (displayCheckTimer) clearTimeout(displayCheckTimer);
  displayCheckTimer = undefined;
  optimisticHideActive = false;
  if (typeof app.isReady === 'function' && app.isReady()) {
    try {
      globalShortcut.unregisterAll();
    } catch (err) {
      console.warn('[main] globalShortcut.unregisterAll failed:', err);
    }
  }
  bridge.stop();
  reapActiveCliProcesses();
});
