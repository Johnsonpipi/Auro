// Base stylesheet first, then shared design tokens, then component modules, and unified theme overrides last.
import { tr, subscribeUiLocale } from '../../electron/i18n';
import { displayStyle, displayPlaybook, hasStudioEnglish, registerStudioEnglish } from '../../electron/studio-locale';
import './prep.css';
import './studio/studio-tokens.css';

import { RiLoader4Line } from '@remixicon/react';
import { App as AntApp, Button, ConfigProvider, Tooltip } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { useUiLocale } from '../shared/useUiLocale';
import type {
  AssetSummary,
  DeckSummary,
  FactSurface,
  LiveState,
  MeetingState,
  PresentationInfo,
  PrepState,
  SettingsView,
  StudioProjectSummary,
  StyleCatalog,
  WikiSearchHit,
  WikiState,
} from '../../electron/types';
import { mergeProjectProposals } from '../../electron/project-proposals';
import {
  api,
  fetchStudioStateShared,
  initUiLocale,
  initUiLocaleSync,
  invalidateStudioStateCache,
  registerLocaleAddonLoader,
} from '../api';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import { hasBlockingOverlayOpen, isOverlayElementVisible } from '../shared/overlayGuard';
import { AssetLibraryProvider, useAssetLibraryContext } from './assets/AssetLibraryContext';
import type { AssetsFocusRequest } from './assets/AssetsPage';
import { detectAppPlatform, formatShortcutLabel, isWindowsChrome } from '../shared/platform';
import { deckTitle, isPdfPath, showsDeck } from '../../electron/deck-match';
import type { DeckWorkbenchHandle } from './DeckWorkbenchPage';
import type { SettingsTab } from './SettingsPage';
import { describeMissingEngine } from './shared/ApiKeyNotice';
import { isChannelModelReady, resolveEffectiveChannelModel } from './studio/channelModel';
import { Sidebar, type Page, type SideProjectNode, type SideProposal, type StatusSummary } from './Sidebar';
import { SidebarIcon } from './SidebarIcon';
import { TopbarMiniButton } from './TopbarMiniButton';
import { WindowControls } from './WindowControls';
import {
  clearDeckPersistence,
  clearPersistenceForStorageCategory,
  clearStudioProjectPersistence,
  getSession,
  oneOf,
  PERSIST_KEYS,
  readLru,
  SESSION_KEYS,
  setSession,
  studioHubDraftKey,
  usePersistedState,
  writeLocal,
  writeLru,
} from './statePersist';
import { clearPdfCoverCache } from './pdf';
import { deckStatus, hudStatus, StatusPanel } from './StatusPanel';
import { STUDIO_THEMES, StudioThemeProvider, useStudioTheme } from './studio/studioTheme';
import { type LengthAsk, LengthDialog, type ScriptOps } from './Timing';

import './app-theme.css';
import './shared/overview.css';

import type { DesignLibraryTab } from './DesignLibraryPage';

const StudioPage = lazy(() => import('./studio/StudioHubRoute').then((m) => ({ default: m.StudioHubRoute })));
const GlobalSearch = lazy(() => import('./GlobalSearch').then((m) => ({ default: m.GlobalSearch })));
const DesignLibraryPage = lazy(() => import('./DesignLibraryPage').then((m) => ({ default: m.DesignLibraryPage })));
const LivePage = lazy(() => import('./LivePage').then((m) => ({ default: m.LivePage })));
const WikiPage = lazy(() => import('./WikiPage').then((m) => ({ default: m.WikiPage })));
const DeckWorkbenchPage = lazy(() => import('./DeckWorkbenchPage').then((m) => ({ default: m.DeckWorkbenchPage })));
const PrepWait = lazy(() => import('./PrepWait').then((m) => ({ default: m.PrepWait })));
const SettingsModal = lazy(() => import('./SettingsPage').then((m) => ({ default: m.SettingsModal })));

let loadedAntdEnUS: typeof zhCN | null = null;
registerLocaleAddonLoader(async (loc) => {
  if (loc !== 'en') return;
  const tasks: Array<Promise<void>> = [];
  if (!hasStudioEnglish()) {
    tasks.push(
      import('../../electron/locales/studio-en')
        .then((mod) => {
          registerStudioEnglish({ styles: mod.styles, layouts: mod.layouts, playbooks: mod.playbooks });
        })
        .catch((err) => {
          console.error('[i18n] failed to load studio English catalog:', err);
        }),
    );
  }
  if (!loadedAntdEnUS) {
    tasks.push(
      import('antd/locale/en_US')
        .then((mod) => {
          loadedAntdEnUS = mod.default;
        })
        .catch((err) => {
          console.error('[i18n] failed to load AntD en_US locale:', err);
        }),
    );
  }
  if (tasks.length > 0) await Promise.all(tasks);
});

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(objB, k) || !deepEqual(objA[k], objB[k])) return false;
  }
  return true;
}

// Isolates AssetLibraryContext subscription inside GlobalSearch so root Prep never re-renders on asset updates.
function GlobalSearchHost(props: Omit<ComponentProps<typeof GlobalSearch>, 'assets'>) {
  const { assets } = useAssetLibraryContext();
  return (
    <Suspense fallback={null}>
      <GlobalSearch {...props} assets={assets} />
    </Suspense>
  );
}

// Isolates AssetLibraryContext.refresh inside the mounted SettingsModal so root Prep stays unsubscribed.
function SettingsModalHost(
  props: Omit<ComponentProps<typeof SettingsModal>, 'onDataChanged'> & {
    onDataChanged(cat: import('../../electron/types').StorageCleanupCategory | 'allCaches', refreshAssets: () => Promise<void>): void;
  },
) {
  const { refresh } = useAssetLibraryContext();
  const { onDataChanged, ...rest } = props;
  const handleDataChanged = useCallback(
    (cat: import('../../electron/types').StorageCleanupCategory | 'allCaches') => {
      onDataChanged(cat, refresh);
    },
    [onDataChanged, refresh],
  );
  return <SettingsModal {...rest} onDataChanged={handleDataChanged} />;
}

function cleanPrepError(err: unknown): string {
  return String(err instanceof Error ? err.message : err ?? tr('操作失败')).replace(
    /^Error invoking remote method '[^']+': (\w*Error: )?/,
    '',
  );
}

class SettingsErrorBoundary extends Component<
  { resetKey: string; onClose: () => void; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  private unsubLocale?: () => void;

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidMount() {
    this.unsubLocale = subscribeUiLocale(() => this.forceUpdate());
  }

  componentWillUnmount() {
    this.unsubLocale?.();
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary:设置面板]', error, info.componentStack);
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        className="settings-modal-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) this.props.onClose();
        }}
      >
        <div
          role="alertdialog"
          aria-modal="true"
          aria-label={tr('设置面板渲染异常')}
          style={{
            maxWidth: 420,
            padding: '20px 24px',
            borderRadius: 12,
            border: '1px solid var(--border, rgba(128,128,128,0.24))',
            background: 'var(--card, #ffffff)',
            color: 'var(--foreground, #18181b)',
            boxShadow: '0 12px 36px rgba(0,0,0,0.18)',
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>{tr('「设置面板」渲染遇到异常')}</div>
          <div style={{ fontSize: 12, opacity: 0.72, marginBottom: 16, wordBreak: 'break-word', lineHeight: 1.5 }}>
            {error.message || tr('未知错误')}
          </div>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
            <Button type="primary" size="small" onClick={() => this.setState({ error: null })}>
              {tr('重试')}
            </Button>
            <Button size="small" onClick={this.props.onClose}>
              {tr('关闭设置')}
            </Button>
            <Button size="small" onClick={() => window.location.reload()}>
              {tr('刷新窗口')}
            </Button>
          </div>
        </div>
      </div>
    );
  }
}

function PageFallback() {
  return (
    <div className="page" aria-busy="true" aria-label={tr('页面加载中')}>
      <div className="page__inner" style={{ alignItems: 'center', justifyContent: 'center', minHeight: 240 }}>
        <RiLoader4Line size={18} className="spin" style={{ color: 'var(--text-tertiary)' }} />
      </div>
    </div>
  );
}

// Isolates meeting state updates from the top-level Prep shell.
function LivePageContainer({
  wikis,
  wikisLoaded,
  settings,
  hasKey,
  inShow,
  sidebarCollapsed,
  onOpenWiki,
  onOpenSettings,
  onCollapseMini,
}: {
  wikis: WikiState['wikis'];
  wikisLoaded: boolean;
  settings: SettingsView;
  hasKey: boolean;
  inShow?: boolean;
  sidebarCollapsed: boolean;
  onOpenWiki(wikiId?: string): void;
  onOpenSettings(tab?: SettingsTab): void;
  onCollapseMini?(): void;
}) {
  const [meetingState, setMeetingState] = useState<MeetingState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let gotPush = false;
    setLoadError(null);
    const off = api.onMeetingState((next) => {
      gotPush = true;
      setLoadError(null);
      setMeetingState(next);
    });
    api
      .getMeetingState()
      .then((initial) => {
        if (!cancelled && !gotPush) {
          setLoadError(null);
          setMeetingState(initial);
        }
      })
      .catch((err) => {
        if (!cancelled && !gotPush) {
          setLoadError(cleanPrepError(err));
        }
      });
    return () => {
      cancelled = true;
      off();
    };
  }, [retrySeq]);

  if (!meetingState) {
    if (loadError) {
      return (
        <div className="page" role="alert">
          <div
            className="page__inner"
            style={{ alignItems: 'center', justifyContent: 'center', minHeight: 280, textAlign: 'center', gap: 12 }}
          >
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>{tr('会议助手状态加载失败')}</div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', maxWidth: 420, wordBreak: 'break-word' }}>
              {loadError}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button type="primary" size="small" onClick={() => setRetrySeq((n) => n + 1)}>
                {tr('重试')}
              </Button>
              <Button size="small" onClick={() => window.location.reload()}>
                {tr('刷新窗口')}
              </Button>
            </div>
          </div>
        </div>
      );
    }
    return <PageFallback />;
  }

  return (
    <LivePage
      meetingState={meetingState}
      wikis={wikis}
      wikisLoaded={wikisLoaded}
      settings={settings}
      hasKey={hasKey}
      inShow={inShow}
      sidebarCollapsed={sidebarCollapsed}
      onOpenWiki={onOpenWiki}
      onOpenSettings={onOpenSettings}
      onCollapseMini={onCollapseMini}
    />
  );
}

const SETTINGS_TABS = ['appearance', 'hud', 'pace', 'keys', 'ai', 'agent', 'image', 'playbooks', 'asr', 'tts', 'voice', 'data'] as const satisfies readonly SettingsTab[];
const isSettingsTab = oneOf(SETTINGS_TABS);
const ENGINE_SETTINGS_TABS = ['agent', 'ai'] as const;
const isEngineSettingsTab = oneOf(ENGINE_SETTINGS_TABS);

function isIntNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

// Small per-window preferences; storage can be unavailable, so every access is guarded.
function usePref(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [value, setValue] = useState(() => {
    try {
      const saved = localStorage.getItem(key);
      return saved === null ? initial : saved === '1';
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (v: boolean) => {
      setValue(v);
      try {
        localStorage.setItem(key, v ? '1' : '0');
      } catch {
        /* not remembered, still works */
      }
    },
    [key],
  );
  return [value, set];
}

// A sidebar with every menu and every presentation; beside it one page: a deck's workbench, the deck list, or a settings page.
function Prep() {
  const { message, modal } = AntApp.useApp();
  const studioTheme = useStudioTheme();
  const appPlatform = useMemo(() => detectAppPlatform(), []);
  const winChrome = isWindowsChrome(appPlatform);

  useEffect(() => {
    if (!winChrome) return;
    const meta = STUDIO_THEMES.find((t) => t.id === studioTheme.themeId) ?? STUDIO_THEMES[0];
    const palette = studioTheme.appearance === 'dark' ? meta.dark : meta.light;
    void api.setTitleBarOverlay?.({
      backgroundColor: palette.bg,
    });
  }, [winChrome, studioTheme.appearance, studioTheme.themeId]);

  const [state, setState] = useState<PrepState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveState>({
    ppt: { kind: 'none' },
    mode: 'guidance',
    stageActive: false,
    hud: { stealth: true, hidden: true, userHidden: true, mirrorFused: false, screen: { internal: true, name: tr('笔记本屏幕') } },
  });
  const [page, setPage] = useState<Page>('studio');
  const [designLibraryTab, setDesignLibraryTab] = usePersistedState<DesignLibraryTab>(
    PERSIST_KEYS.designLibraryTab,
    'templates',
    { validate: (v): v is DesignLibraryTab => v === 'templates' || v === 'assets' },
  );
  useEffect(() => {
    if (page === 'templates' || page === 'assets') {
      setDesignLibraryTab(page);
    }
  }, [page, setDesignLibraryTab]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [knowledgeTarget, setKnowledgeTarget] = useState<WikiSearchHit | null>(null);
  const [meetingOpenSeq, setMeetingOpenSeq] = useState(0);
  const [assetFocusRequest, setAssetFocusRequest] = useState<AssetsFocusRequest | null>(null);
  const assetFocusSeqRef = useRef(0);
  const consumeAssetFocusRequest = useCallback((seq: number) => {
    setAssetFocusRequest((cur) => (cur?.seq === seq ? null : cur));
  }, []);
  const searchMeetings = useRef<MeetingState['meetings']>([]);
  const openSearch = useCallback(() => {
    if (hasBlockingOverlayOpen() || document.querySelector('.studio-slide-item[data-sorting]')) return;
    setSearchOpen(true);
  }, []);
  const [lengthAsk, setLengthAsk] = useState<LengthAsk | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = usePersistedState<SettingsTab>(PERSIST_KEYS.settingsLastTab, 'appearance', {
    validate: isSettingsTab,
  }); // the gear reopens the tab seen last across sessions and restarts
  const [selected, setSelected] = useState<number | null>(null);
  const [deckEditing, setDeckEditing] = useState(false);
  const deckWorkbenchRef = useRef<DeckWorkbenchHandle>(null);
  const wikiEditDirtyRef = useRef(false);
  const [stopping, setStopping] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [decks, setDecks] = useState<DeckSummary[] | null>(null);
  const decksReqSeqRef = useRef(0);
  const navReqSeqRef = useRef(0);
  // Keep only a boolean listening flag at the shell level so high-frequency transcript / 1Hz pace updates
  // never re-render the entire app tree.
  const [coachListening, setCoachListening] = useState(false);
  const [wikiState, setWikiState] = useState<WikiState>({ wikis: [], activeWiki: null, busy: null });
  const [wikisLoaded, setWikisLoaded] = useState(false);
  // Keep lightweight Studio summary list in sync without re-rendering Prep on every streaming delta.
  const [studioRunning, setStudioRunning] = useState(false);
  const [activeStudioId, setActiveStudioId] = useState<string | null>(null);
  const [studioProjects, setStudioProjects] = useState<StudioProjectSummary[]>([]);
  const language = useUiLocale();
  const [rawCatalogs, setStudioCatalogs] = useState<StyleCatalog[]>([]);
  const [rawPlaybooks, setStudioPlaybooks] = useState<import('../../electron/types').DeckPlaybookCatalogItem[]>([]);
  const studioCatalogs = useMemo(() => rawCatalogs.map(item => displayStyle(item, language)), [rawCatalogs, language]);
  const studioPlaybooks = useMemo(() => rawPlaybooks.map(item => displayPlaybook(item, language)), [rawPlaybooks, language]);
  const studioProjectsSigRef = useRef('');
  const studioCatalogsSigRef = useRef('');
  const studioPlaybooksSigRef = useRef('');
  const [studioHubTrigger, setStudioHubTrigger] = useState(0);
  const [studioOpenInWorkbench, setStudioOpenInWorkbench] = useState(false);
  const [studioWorkbenchTrigger, setStudioWorkbenchTrigger] = useState(0);
  const [studioLaunchRequest, setStudioLaunchRequest] = useState<{ projectId: string; seq: number } | null>(null);
  const studioLaunchSeqRef = useRef(0);
  const consumeStudioLaunchRequest = useCallback((seq: number) => {
    setStudioLaunchRequest((cur) => (cur?.seq === seq ? null : cur));
  }, []);
  const [studioReturnProjectId, setStudioReturnProjectId] = useState<string | null>(null);
  const [wikiNewPptRequest, setWikiNewPptRequest] = useState<{ projectId: string; seq: number } | null>(null);
  const wikiNewPptSeqRef = useRef(0);
  const consumeWikiNewPptRequest = useCallback((seq: number) => {
    setWikiNewPptRequest((cur) => (cur?.seq === seq ? null : cur));
  }, []);
  const [collapsed, setCollapsed] = usePref('prep.sidebarCollapsed', false);
  const appRef = useRef<HTMLDivElement>(null);
  const sidebarAnimTimerRef = useRef<number | null>(null);
  const toggleSidebar = useCallback(() => {
    const el = appRef.current;
    if (el) {
      el.classList.add('app--sidebar-animating');
      if (sidebarAnimTimerRef.current !== null) window.clearTimeout(sidebarAnimTimerRef.current);
      sidebarAnimTimerRef.current = window.setTimeout(() => {
        el.classList.remove('app--sidebar-animating');
        sidebarAnimTimerRef.current = null;
      }, 300);
    }
    setCollapsed(!collapsed);
  }, [collapsed, setCollapsed]);
  useEffect(
    () => () => {
      if (sidebarAnimTimerRef.current !== null) window.clearTimeout(sidebarAnimTimerRef.current);
    },
    [],
  );
  const [isFullScreen, setIsFullScreen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const lastNotice = useRef<number | null>(null);

  const fetchDecks = useCallback(() => {
    const seq = ++decksReqSeqRef.current;
    void api
      .listDecks()
      .then((list) => {
        if (decksReqSeqRef.current === seq) setDecks(list);
      })
      .catch(() => {});
  }, []);

  const syncStudioMeta = useCallback(
    (
      projects: StudioProjectSummary[],
      catalogs: StyleCatalog[],
      playbooks?: import('../../electron/types').DeckPlaybookCatalogItem[],
    ) => {
      const sig = projects
        .map((p) => `${p.id}|${p.kind ?? 'deck'}|${p.title}|${p.phase}|${p.slideCount}|${p.wikiId ?? ''}|${p.linkedDeckId ?? ''}|${p.templatePublished ? '1' : '0'}|${p.updatedAt}`)
        .join('\n');
      if (sig !== studioProjectsSigRef.current) {
        studioProjectsSigRef.current = sig;
        setStudioProjects(projects);
      }
      const catSig = catalogs
        .map((c) => `${c.id}|${c.name}|${c.source}|${c.accentColor}|${c.layouts.length}|${c.defaultPlaybookId ?? ''}|${c.updatedAt ?? ''}`)
        .join('\n');
      if (catSig !== studioCatalogsSigRef.current) {
        studioCatalogsSigRef.current = catSig;
        setStudioCatalogs(catalogs);
      }
      if (playbooks) {
        const pbSig = playbooks
          .map((pb) => `${pb.id}|${pb.name}|${pb.source}|${pb.version}|${pb.pairedStyleId ?? ''}|${pb.updatedAt ?? ''}`)
          .join('\n');
        if (pbSig !== studioPlaybooksSigRef.current) {
          studioPlaybooksSigRef.current = pbSig;
          setStudioPlaybooks(playbooks);
        }
      }
    },
    [],
  );

  const refreshStudioPlaybooks = useCallback(() => {
    void api
      .studioListPlaybooks()
      .then((list) => {
        const pbSig = list
          .map((pb) => `${pb.id}|${pb.name}|${pb.source}|${pb.version}|${pb.pairedStyleId ?? ''}|${pb.updatedAt ?? ''}`)
          .join('\n');
        if (pbSig !== studioPlaybooksSigRef.current) {
          studioPlaybooksSigRef.current = pbSig;
          setStudioPlaybooks(list);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    let gotPrep = false;
    let gotLive = false;
    let gotMeeting = false;
    let gotStudio = false;
    let gotWiki = false;

    const updateListening = (m: MeetingState | null) => {
      searchMeetings.current = m?.meetings ?? [];
      const next = Boolean(m?.recording);
      setCoachListening((prev) => (prev === next ? prev : next));
    };

    const applyLive = (next: LiveState) => {
      setLive((prev) => (deepEqual(prev, next) ? prev : next));
    };

    const offPrep = api.onPrepState((next) => {
      gotPrep = true;
      setLoadError(null);
      setState(next);
    });
    const offAppNotice = api.onAppNotice?.((notice) => {
      if (!notice || typeof notice.seq !== 'number') return;
      if (lastNotice.current === null) lastNotice.current = 0;
      if (notice.seq <= lastNotice.current) return;
      lastNotice.current = notice.seq;
      message.open({ type: notice.kind, content: notice.text, duration: notice.kind === 'error' ? 6 : 3 });
    });
    const offLive = api.onLiveState((next) => {
      gotLive = true;
      applyLive(next);
    });
    const offMeeting = api.onMeetingState((next) => {
      gotMeeting = true;
      updateListening(next);
    });
    const offStudioProgress = api.onStudioProgress((p) => setStudioRunning(p.running));
    const offStudioState = api.onStudioState((st) => {
      gotStudio = true;
      invalidateStudioStateCache();
      setStudioRunning(st.running);
      setActiveStudioId(st.project?.id ?? null);
      syncStudioMeta(st.projects, st.catalogs, st.playbooks);
    });
    const offWiki = api.onWikiState((next) => {
      gotWiki = true;
      setWikiState(next);
      setWikisLoaded(true);
    });
    const offFullscreen = api.onWindowFullscreen?.((next) => setIsFullScreen(Boolean(next)));
    api
      .getWindowFullscreen?.()
      .then((next) => {
        if (!cancelled) setIsFullScreen(Boolean(next));
      })
      .catch(() => {});
    const offMaximized = api.onWindowMaximized?.((next) => setIsMaximized(Boolean(next)));
    api
      .getWindowMaximized?.()
      .then((next) => {
        if (!cancelled) setIsMaximized(Boolean(next));
      })
      .catch(() => {});

    api
      .getPrepState()
      .then((next) => {
        if (!cancelled && !gotPrep) {
          setLoadError(null);
          setState(next);
        }
      })
      .catch((err) => {
        if (!cancelled && !gotPrep) {
          setLoadError(cleanPrepError(err));
        }
      });
    api
      .getLiveState()
      .then((next) => {
        if (!cancelled && !gotLive) applyLive(next);
      })
      .catch(() => {});
    void api.refreshPresentations().catch(() => {});
    api
      .getMeetingState()
      .then((next) => {
        if (!cancelled && !gotMeeting) updateListening(next);
      })
      .catch(() => {});
    fetchStudioStateShared()
      .then((st) => {
        if (cancelled || gotStudio) return;
        setStudioRunning(st.running);
        setActiveStudioId(st.project?.id ?? null);
        syncStudioMeta(st.projects, st.catalogs, st.playbooks);
      })
      .catch(() => {});
    api
      .getWikiState()
      .then((next) => {
        if (!cancelled && !gotWiki) {
          setWikiState(next);
          setWikisLoaded(true);
        }
      })
      .catch(() => {});

    // Coming back from PowerPoint (after opening or saving a file) should show it straight away.
    const onFocus = () => void api.refreshPresentations().catch(() => {});
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      offPrep();
      offAppNotice?.();
      offLive();
      offMeeting();
      offStudioProgress();
      offStudioState();
      offWiki();
      offFullscreen?.();
      offMaximized?.();
      window.removeEventListener('focus', onFocus);
    };
  }, [syncStudioMeta, message]);

  // Each notice from the main process shows once as a toast; the one present at startup is old news.
  useEffect(() => {
    const notice = state?.notice;
    if (!state) return;
    if (lastNotice.current === null) {
      lastNotice.current = notice?.seq ?? 0;
      return;
    }
    if (notice && notice.seq > lastNotice.current) {
      lastNotice.current = notice.seq;
      message.open({ type: notice.kind, content: notice.text, duration: notice.kind === 'error' ? 6 : 3 });
    }
  }, [state, message]);

  const deck = state?.deck ?? null;
  const progress = state?.progress ?? null;
  const running = Boolean(state?.running);
  const drift = state?.drift ?? null;
  const preparing = Boolean(running && progress?.scope === 'deck');
  const preparingDeckId = preparing ? (progress?.deckId ?? null) : null;

  // The saved decks feed both the sidebar and the deck list; debounce during active batch generation.
  useEffect(() => {
    if (!running) {
      fetchDecks();
      return;
    }
    const timer = window.setTimeout(fetchDecks, 250);
    return () => window.clearTimeout(timer);
  }, [running, studioRunning, deck?.id, deck?.updatedAt, fetchDecks]);

  // A new run opens its workbench; when it ends, stay there unless it imported no slides (failed early).
  const wasPreparing = useRef(false);
  useEffect(() => {
    if (preparing && !wasPreparing.current) {
      setPage('deck');
      setDeckEditing(false);
    }
    if (wasPreparing.current && !preparing) {
      setStopping(false);
      if (!deck?.slides.length) setPage((p) => (p === 'deck' ? 'wiki' : p));
    }
    wasPreparing.current = preparing;
  }, [preparing, deck?.slides.length]);

  const livePptRef = useRef(live.ppt);
  livePptRef.current = live.ppt;
  const deckIdRef = useRef<string | null>(deck?.id ?? null);
  deckIdRef.current = deck?.id ?? null;

  const setSelectedAndPersist = useCallback((index: number) => {
    setSelected(index);
    const id = deckIdRef.current;
    if (id) {
      writeLru(PERSIST_KEYS.deskLastSlideByDeck, id, index);
    }
  }, []);
  const setSelectedAndPersistRef = useRef(setSelectedAndPersist);
  setSelectedAndPersistRef.current = setSelectedAndPersist;

  useEffect(() => {
    if (!deck) {
      setSelected(null);
    } else {
      const curPpt = livePptRef.current;
      const showingNow = curPpt.kind === 'show' && showsDeck(curPpt, deck);
      const pptSlideNow = (curPpt.kind === 'show' || curPpt.kind === 'edit') && showsDeck(curPpt, deck) ? curPpt.slide : null;
      const preferPptSlide =
        pptSlideNow !== null &&
        (!isPdfPath(deck.sourcePath) || showingNow) &&
        deck.slides.some((s) => s.index === pptSlideNow);
      if (preferPptSlide) {
        setSelected(pptSlideNow);
      } else {
        const saved = readLru<number>(PERSIST_KEYS.deskLastSlideByDeck, deck.id, isIntNumber);
        const validSaved = saved !== undefined && deck.slides.some((s) => s.index === saved) ? saved : null;
        setSelected(validSaved ?? deck.slides[0]?.index ?? null);
      }
    }
    setDeckEditing(false);
  }, [deck?.id]);

  // Leaving a deck flushes any inline script edit before executing navigation;
  // leaving a Wiki Markdown section (or an unflushed deck edit) with unsaved edits asks first.
  const confirmLeave = useCallback(
    (go: () => void, onCancel?: () => void) => {
      if (page === 'deck' && deckWorkbenchRef.current) {
        void deckWorkbenchRef.current
          .flushDirtyScripts()
          .catch(() => {})
          .finally(() => {
            go();
          });
        return;
      }
      if (page === 'deck' && deckEditing) {
        modal.confirm({
          title: tr('放弃未保存的讲稿修改？'),
          content: tr('当前讲稿编辑尚未保存，离开后修改内容将会丢失。'),
          okText: tr('放弃并离开'),
          okButtonProps: { danger: true },
          cancelText: tr('继续编辑'),
          centered: true,
          onOk: () => {
            setDeckEditing(false);
            go();
          },
          onCancel: () => {
            onCancel?.();
          },
        });
        return;
      }
      if (page === 'wiki' && wikiEditDirtyRef.current) {
        modal.confirm({
          title: tr('放弃未保存的知识库修改？'),
          content: tr('当前正文编辑尚未保存，离开后修改内容将会丢失。'),
          okText: tr('放弃并离开'),
          okButtonProps: { danger: true },
          cancelText: tr('继续编辑'),
          centered: true,
          onOk: () => {
            wikiEditDirtyRef.current = false;
            go();
          },
          onCancel: () => {
            onCancel?.();
          },
        });
        return;
      }
      return go();
    },
    [page, deckEditing, modal],
  );

  // Async pre-flight leave confirmation for modal actions (e.g. Settings -> extract playbook from sample)
  // that open a native file chooser before switching pages: cancels cleanly without clearing dirty flags
  // until navigation actually commits.
  const confirmLeaveAsync = useCallback(
    (): Promise<boolean> =>
      new Promise((resolve) => {
        if (page === 'deck' && deckWorkbenchRef.current) {
          void deckWorkbenchRef.current
            .flushDirtyScripts()
            .catch(() => {})
            .finally(() => {
              resolve(true);
            });
          return;
        }
        if (page === 'deck' && deckEditing) {
          modal.confirm({
            title: tr('放弃未保存的讲稿修改？'),
            content: tr('当前讲稿编辑尚未保存，离开后修改内容将会丢失。'),
            okText: tr('放弃并离开'),
            okButtonProps: { danger: true },
            cancelText: tr('继续编辑'),
            centered: true,
            className: 'settings-portal-scope',
            onOk: () => resolve(true),
            onCancel: () => resolve(false),
          });
          return;
        }
        if (page === 'wiki' && wikiEditDirtyRef.current) {
          modal.confirm({
            title: tr('放弃未保存的知识库修改？'),
            content: tr('当前正文编辑尚未保存，离开后修改内容将会丢失。'),
            okText: tr('放弃并离开'),
            okButtonProps: { danger: true },
            cancelText: tr('继续编辑'),
            centered: true,
            className: 'settings-portal-scope',
            onOk: () => resolve(true),
            onCancel: () => resolve(false),
          });
          return;
        }
        resolve(true);
      }),
    [page, deckEditing, modal],
  );

  const commitOpenTemplateWorkbench = useCallback((projectId: string, autoStarted?: boolean) => {
    wikiEditDirtyRef.current = false;
    setDeckEditing(false);
    navReqSeqRef.current += 1;
    setSettingsOpen(false);
    setActiveStudioId(projectId);
    setStudioReturnProjectId(null);
    setStudioOpenInWorkbench(true);
    if (autoStarted) {
      const seq = ++studioLaunchSeqRef.current;
      setStudioLaunchRequest({ projectId, seq });
    } else {
      setStudioLaunchRequest(null);
      setStudioWorkbenchTrigger((n) => n + 1);
    }
    setPage('studio');
  }, []);

  const openTemplateWorkbench = useCallback(
    (projectId: string, autoStarted?: boolean, opts?: { leaveConfirmed?: boolean }) => {
      if (opts?.leaveConfirmed) {
        if (page === 'deck' && deckWorkbenchRef.current) {
          void deckWorkbenchRef.current
            .flushDirtyScripts()
            .catch(() => {})
            .finally(() => commitOpenTemplateWorkbench(projectId, autoStarted));
          return;
        }
        commitOpenTemplateWorkbench(projectId, autoStarted);
        return;
      }
      confirmLeave(() => commitOpenTemplateWorkbench(projectId, autoStarted));
    },
    [page, confirmLeave, commitOpenTemplateWorkbench],
  );

  const select = useCallback(
    (index: number) => {
      if (index === selected) return;
      setSelectedAndPersist(index);
    },
    [selected, setSelectedAndPersist],
  );

  // While PowerPoint or the built-in PDF stage shows this deck, follow its current slide (but never out of an active inline edit).
  const ppt = live.ppt;
  const isPdfDeck = Boolean(deck && isPdfPath(deck.sourcePath));
  const showingDeck = ppt.kind === 'show' && showsDeck(ppt, deck);
  const pptSlide = (ppt.kind === 'show' || ppt.kind === 'edit') && showsDeck(ppt, deck) ? ppt.slide : null;
  const wasShowingDeck = useRef(false);
  useEffect(() => {
    const justLeftShow = wasShowingDeck.current && !showingDeck;
    wasShowingDeck.current = showingDeck;
    if (pptSlide === null || deckEditing) return;
    if (!isPdfDeck || showingDeck || justLeftShow) {
      setSelectedAndPersist(pptSlide);
    }
  }, [pptSlide, showingDeck, isPdfDeck, deckEditing, setSelectedAndPersist]);

  // For PDF decks, keep the main process informed of the selected slide in the workbench so HUD previews it live.
  useEffect(() => {
    if (isPdfDeck && !showingDeck && selected !== null) {
      api.selectSlide(selected);
    }
  }, [isPdfDeck, showingDeck, selected]);

  const toggleHud = useCallback(
    (visible: boolean) => {
      setLive((l) => {
        const nextActive = visible && !l.hud.mirrorFused;
        const canConsole = Boolean(
          l.stageActive &&
            l.sessionDualSurface !== 'hud' &&
            l.effectivePrompterMode !== 'hud' &&
            l.effectivePrompterMode !== 'none' &&
            (l.resolvedStageDisplayId != null && l.resolvedPrompterDisplayId != null
              ? l.resolvedStageDisplayId !== l.resolvedPrompterDisplayId
              : l.displayTopology === 'dual-extended' ||
                l.displayTopology === 'multi-extended' ||
                l.displayTopology === 'partial-mirrored'),
        );
        const nextSurface: LiveState['activePrompterSurface'] = !nextActive
          ? 'none'
          : canConsole
            ? 'console'
            : 'hud';
        const isMirrorOverride = Boolean(
          l.prompterSafety?.warnOnly ||
            l.prompterSafety?.overrideActive ||
            l.statusCode === 'mirror-override',
        );
        const isPartialSafe = Boolean(
          l.prompterSafety?.reason === 'partial-mirrored-safe' ||
            (l.displayTopology === 'partial-mirrored' && !l.hud.mirrorFused),
        );
        const nextStatusCode: LiveState['statusCode'] = l.hud.mirrorFused
          ? 'mirror-fused'
          : isMirrorOverride
            ? 'mirror-override'
            : !l.hud.stealth
              ? 'no-stealth'
              : nextSurface === 'console'
                ? 'console-live'
                : nextSurface === 'hud'
                  ? 'hud-live'
                  : isPartialSafe
                    ? 'partial-mirrored-safe'
                    : 'ready';
        return {
          ...l,
          prompterActive: nextActive,
          activePrompterSurface: nextSurface,
          statusCode: nextStatusCode,
          hud: { ...l.hud, userHidden: !visible, hidden: !nextActive },
        };
      });
      void api.setHudHidden(!visible).catch((err) => {
        message.error(cleanPrepError(err));
        void api.getLiveState().then((fresh) => setLive(fresh)).catch(() => {});
      });
    },
    [message],
  );

  const collapseToMini = useCallback(() => {
    void api.collapseToMini().catch((err) => message.error(cleanPrepError(err)));
  }, [message]);

  // During a run the deck in state can still be the previous one until the new slides are read.
  const deckReady = deck !== null && (!preparing || deck.id === preparingDeckId);
  const inDeck = page === 'deck' && deckReady;
  const slide = deck?.slides.find((s) => s.index === selected) ?? deck?.slides[0] ?? null;

  const retryLoadPrep = useCallback(() => {
    setLoadError(null);
    api
      .getPrepState()
      .then((next) => {
        setLoadError(null);
        setState(next);
      })
      .catch((err) => {
        setLoadError(cleanPrepError(err));
      });
  }, []);

  // Starts the built-in fullscreen stage by default (Studio HTML, PDF, or prepared .pptx cached PDF);
  // PowerPoint remains available as an explicit fallback for decks relying on native PowerPoint animations/video.
  const startShow = useCallback(
    (sourcePath: string, from = 1, player: 'stage' | 'powerpoint' = 'stage') => {
      if (running) return message.info(tr('正在生成，等这份做完再放映'));
      const key = 'slideshow';
      const loadingText =
        player === 'powerpoint'
          ? tr('正在打开 PowerPoint 放映…')
          : from > 1
            ? tr('正在从第 {0} 页开始放映…', from)
            : tr('正在进入应用内放映…');
      message.open({ key, type: 'loading', content: loadingText, duration: 0 });
      api
        .startSlideShow(sourcePath, from, { player })
        .then(() => message.destroy(key))
        .catch((err) => message.open({ key, type: 'error', content: String(err.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') }));
    },
    [running, message],
  );
  const startShowRef = useRef(startShow);
  startShowRef.current = startShow;

  useEffect(() => {
    if (searchOpen || settingsOpen || lengthAsk) return;
    const onSearchKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      if (!e.repeat) openSearch();
    };
    window.addEventListener('keydown', onSearchKey);
    return () => window.removeEventListener('keydown', onSearchKey);
  }, [searchOpen, settingsOpen, lengthAsk, openSearch]);

  // ← → (or ↑ ↓) move between slides; ⌘↩ shows from the selected slide and ⇧⌘↩ from the start; Escape closes Stage.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === ',') {
        if (lengthAsk) return;
        if (settingsOpen) {
          const hasNestedModal = Array.from(
            document.querySelectorAll(
              '.global-search[open], .tpl-modal-backdrop, .ast-modal-backdrop, .wk-ed-sheet-backdrop, .ant-modal-wrap:not([style*="display: none"]), .ant-modal-root .ant-modal, .ant-drawer-open',
            ),
          ).some((el) => isOverlayElementVisible(el));
          if (hasNestedModal) return;
        } else if (hasBlockingOverlayOpen({ includePopups: false })) {
          return;
        }
        e.preventDefault();
        setSettingsOpen((prev) => !prev);
        return;
      }
      if (settingsOpen) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input, textarea, [contenteditable], .ant-select, .ant-popover, .ant-modal, .ant-dropdown, .ant-drawer')) return;
      // Not while editing a script inline, where ⌘↩ / Ctrl+Enter saves.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === 'Enter' && inDeck && deck && !deckEditing) {
        if (hasBlockingOverlayOpen()) return;
        e.preventDefault();
        const fromSlide = e.shiftKey ? 1 : (slide?.index ?? 1);
        void deckWorkbenchRef.current?.flushDirtyScripts().finally(() => {
          startShowRef.current(deck.sourcePath, fromSlide);
        });
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (live.stageActive && e.key === 'Escape' && !e.defaultPrevented && !hasBlockingOverlayOpen()) {
        e.preventDefault();
        api.closeStage();
        return;
      }
      if (!inDeck || !deck || !slide || deckEditing) return;
      if (hasBlockingOverlayOpen()) return;
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (step) {
        e.preventDefault();
        const indexes = deck.slides.map((s) => s.index);
        const at = indexes.indexOf(slide.index);
        setSelectedAndPersistRef.current(indexes[Math.max(0, Math.min(indexes.length - 1, at + step))]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [inDeck, deck, slide, deckEditing, settingsOpen, lengthAsk, live.stageActive]);

  const presentations = state?.presentations ?? [];
  const { sideProjectNodes, uncategorizedSideProposals, allProposals } = useMemo(
    () =>
      buildSidebarTree({
        wikis: wikiState.wikis,
        busyWikiId: wikiState.busy?.wikiId ?? null,
        studioProjects,
        decks: decks ?? [],
        preparingDeckId,
        runningStudioId: studioRunning ? activeStudioId : null,
      }),
    [wikiState.wikis, wikiState.busy?.wikiId, studioProjects, decks, preparingDeckId, studioRunning, activeStudioId],
  );
  const returnProject = useMemo(
    () => (studioReturnProjectId ? wikiState.wikis.find((w) => w.id === studioReturnProjectId) ?? null : null),
    [studioReturnProjectId, wikiState.wikis],
  );
  const nonTemplateStudioProjects = useMemo(
    () => studioProjects.filter((p) => p.kind !== 'template'),
    [studioProjects],
  );

  const settings = state?.settings ?? null;
  const hasKey = settings ? settings.apiKeySource !== 'none' : false;
  const studioHasKey = settings
    ? settings.studioAgent?.engine === 'codex-cli'
      ? Boolean(settings.studioAgent.codexDetected)
      : settings.studioAgent?.engine === 'claude-cli'
        ? Boolean(settings.studioAgent.claudeDetected)
        : settings.studioAgent?.engine === 'antigravity-cli'
          ? Boolean(settings.studioAgent.agyDetected)
          : hasKey
    : false;
  const openInfo = useMemo(
    () => (deck ? presentations.find((p) => p.path === deck.sourcePath) : undefined),
    [deck, presentations],
  );

  const openSettings = useCallback(
    (nextTab?: SettingsTab) => {
      if (isSettingsTab(nextTab)) setSettingsTab(nextTab);
      else if (!hasKey) setSettingsTab('ai');
      setSettingsOpen(true);
    },
    [hasKey, setSettingsTab],
  );
  const handleSettingsTab = useCallback(
    (nextTab: SettingsTab) => {
      if (isSettingsTab(nextTab)) setSettingsTab(nextTab);
    },
    [setSettingsTab],
  );
  const openAiSettings = useCallback(() => openSettings('ai'), [openSettings]);
  const engineTab: 'agent' | 'ai' = describeMissingEngine(settings?.studioAgent).isCli ? 'agent' : 'ai';
  const openEngineSettings = useCallback(
    (preferredTab?: 'agent' | 'ai') => openSettings(isEngineSettingsTab(preferredTab) ? preferredTab : engineTab),
    [openSettings, engineTab],
  );
  const openStyleSettings = useCallback(() => openSettings('pace'), [openSettings]);
  const openTtsSettings = useCallback(() => openSettings('tts'), [openSettings]);
  const openSidebarSettings = useCallback(
    () => openSettings(hasKey ? settingsTab : 'ai'),
    [openSettings, hasKey, settingsTab],
  );

  const navigate = useCallback(
    (next: Page) =>
      confirmLeave(() => {
        navReqSeqRef.current += 1;
        setSettingsOpen(false);
        setWikiNewPptRequest(null);
        setStudioLaunchRequest(null);
        if (next === 'studio') {
          setStudioReturnProjectId(null);
          setStudioOpenInWorkbench(false);
          setStudioHubTrigger((n) => n + 1);
        } else if (next === 'wiki') {
          void api.wikiOpen(null).catch((err) => message.error(cleanPrepError(err)));
        }
        setPage(next);
      }),
    [confirmLeave, message],
  );

  const openProjectSpace = useCallback(
    (projectId: string) => {
      if (page === 'wiki' && wikiState.activeWiki?.id === projectId) {
        setSettingsOpen(false);
        return;
      }
      confirmLeave(() => {
        navReqSeqRef.current += 1;
        setSettingsOpen(false);
        setWikiNewPptRequest(null);
        setStudioLaunchRequest(null);
        void api.wikiOpen(projectId).catch((err) => message.error(cleanPrepError(err)));
        setPage('wiki');
      });
    },
    [page, wikiState.activeWiki?.id, confirmLeave, message],
  );

  const openSearchMeeting = useCallback((id: string) => {
    confirmLeave(async () => {
      const seq = ++navReqSeqRef.current;
      try {
        const meeting = await api.openMeeting(id);
        if (seq !== navReqSeqRef.current) return;
        if (meeting?.id !== id) return void message.warning(tr('未找到该会议'));
        setSession(SESSION_KEYS.liveNav, { inDetail: true, meetingId: id });
        // Also restore detail when searching from the already mounted meeting list.
        setMeetingOpenSeq(seq);
        setPage('live');
      } catch (err) {
        if (seq === navReqSeqRef.current) message.error(cleanPrepError(err));
      }
    });
  }, [confirmLeave, message]);

  const openSearchKnowledge = useCallback((hit: WikiSearchHit) => {
    confirmLeave(async () => {
      const seq = ++navReqSeqRef.current;
      try {
        const wiki = await api.wikiOpen(hit.wikiId);
        if (seq !== navReqSeqRef.current) return;
        if (wiki?.id !== hit.wikiId) return void message.warning(tr('未找到该项目'));
        setKnowledgeTarget(hit);
        setPage('wiki');
      } catch (err) {
        if (seq === navReqSeqRef.current) message.error(cleanPrepError(err));
      }
    });
  }, [confirmLeave, message]);

  const openAssetLibrary = useCallback(
    (wikiId?: string | null, assetId?: string) =>
      confirmLeave(() => {
        navReqSeqRef.current += 1;
        setSettingsOpen(false);
        const seq = ++assetFocusSeqRef.current;
        setAssetFocusRequest({
          ...(assetId ? { assetId } : {}),
          ...(wikiId !== undefined ? { wikiId } : {}),
          seq,
        });
        setPage('assets');
      }),
    [confirmLeave],
  );

  const openSearchAsset = useCallback(
    (asset: AssetSummary) => {
      openAssetLibrary(asset.scope === 'project' ? (asset.wikiId ?? null) : null, asset.id);
    },
    [openAssetLibrary],
  );

  const createPptInProject = useCallback(
    (projectId: string, initialPrompt?: string) =>
      confirmLeave(() => {
        navReqSeqRef.current += 1;
        setSettingsOpen(false);
        setWikiNewPptRequest(null);
        setStudioLaunchRequest(null);
        writeLocal(PERSIST_KEYS.studioHubWikiId, projectId);
        setSession(SESSION_KEYS.studioHubMode, 'deck');
        if (initialPrompt && initialPrompt.trim()) {
          setSession(studioHubDraftKey(projectId), {
            prompt: initialPrompt.trim(),
            attachments: [],
          });
        }
        setStudioReturnProjectId(projectId);
        setStudioOpenInWorkbench(false);
        setStudioHubTrigger((n) => n + 1);
        setPage('studio');
      }),
    [confirmLeave],
  );

  const quickCreateProject = useCallback(
    (name: string): Promise<boolean> =>
      new Promise((resolve) => {
        confirmLeave(
          async () => {
            navReqSeqRef.current += 1;
            try {
              const created = await api.wikiCreate({ name });
              setSettingsOpen(false);
              setWikiNewPptRequest(null);
              await api.wikiOpen(created.id);
              setPage('wiki');
              resolve(true);
            } catch (err) {
              message.error(cleanPrepError(err));
              resolve(false);
            }
          },
          () => resolve(false),
        );
      }),
    [confirmLeave, message],
  );

  const scriptChannelReady = useMemo(
    () =>
      isChannelModelReady('script', {
        studioAgent: settings?.studioAgent,
        llmSettings: settings?.llm,
        llmModel: settings?.model,
        llmProfiles: settings?.llmProfiles,
        activeLlmProfileId: settings?.activeLlmProfileId,
        fallbackHasKey: studioHasKey,
      }),
    [
      settings?.studioAgent,
      settings?.llm,
      settings?.model,
      settings?.llmProfiles,
      settings?.activeLlmProfileId,
      studioHasKey,
    ],
  );

  const scriptUsesUpload = useMemo(() => {
    if (!settings) return false;
    const eff = resolveEffectiveChannelModel('script', {
      studioAgent: settings.studioAgent,
      llmSettings: settings.llm,
      llmModel: settings.model,
      llmProfiles: settings.llmProfiles,
      activeLlmProfileId: settings.activeLlmProfileId,
    });
    if (eff.engine !== 'builtin') return false;
    const profiles = settings.llmProfiles ?? [];
    const target =
      (eff.profileId ? profiles.find((p) => p.id === eff.profileId) : undefined) ??
      profiles.find((p) => p.id === settings.activeLlmProfileId) ??
      profiles.find((p) => p.isActive);
    return (target?.provider ?? settings.llm.provider) === 'gemini';
  }, [settings]);

  const requireKey = useCallback(() => {
    if (scriptChannelReady) return true;
    const missing = describeMissingEngine(settings?.studioAgent, {
      channel: 'script',
      llmProfiles: settings?.llmProfiles,
      activeLlmProfileId: settings?.activeLlmProfileId,
    });
    message.warning(missing.toastText);
    openEngineSettings(missing.isCli ? 'agent' : 'ai');
    return false;
  }, [
    scriptChannelReady,
    settings?.studioAgent,
    settings?.llmProfiles,
    settings?.activeLlmProfileId,
    message,
    openEngineSettings,
  ]);

  const speechRate = settings?.pace.speechRate ?? 240;
  const scripts = useMemo<ScriptOps>(
    () => ({
      rate: speechRate,
      busy: running,
      rewrite: (indices) => {
        if (requireKey()) void api.rewriteScripts(indices).catch((err) => message.error(cleanPrepError(err)));
      },
    }),
    [speechRate, running, requireKey, message],
  );

  // Text and notes come from the saved file, the images from what PowerPoint shows now.
  // Choosing a presentation asks how long the talk is first: user may auto-generate full scripts or import pages only.
  const prepare = useCallback(
    (
      sourcePath: string,
      info?: PresentationInfo,
      extra: Pick<LengthAsk, 'note' | 'danger' | 'allowSkipGenerate'> = {},
      targetWikiId?: string | null,
    ) => {
      if (extra.allowSkipGenerate === false && !requireKey()) return;
      const matchedDeck =
        deck?.sourcePath === sourcePath
          ? deck
          : decks?.find((d) => d.sourcePath === sourcePath);
      const known = matchedDeck?.timing;
      const ask = () =>
        setLengthAsk({
          // Handles both POSIX `/` and Windows `\` separators (keeps release-deck-studio.test.ts regex intact).
          name: info?.name ?? matchedDeck?.name ?? sourcePath.split('/').pop()?.split('\\').pop() ?? sourcePath,
          slideCount: info?.slideCount ?? (deck?.sourcePath === sourcePath ? deck.slides.length : undefined),
          talkSec: known?.talkSec,
          qaSec: known?.qaSec,
          ...extra,
          start: (talkSec, qaSec, options) => {
            if (!options?.skipGenerate && !requireKey()) return;
            void api
              .prepare(sourcePath, talkSec, qaSec, targetWikiId ?? undefined, options)
              .catch((err) => message.error(cleanPrepError(err)));
          },
        });
      if (info && !info.saved) {
        modal.confirm({
          title: tr('PowerPoint 里有未保存的修改'),
          content: tr('页面文字和备注是从已保存的文件里读的，没保存的修改不会算进去。建议先在 PowerPoint 里按 {0} 保存。', formatShortcutLabel('⌘S')),
          okText: tr('仍然开始'),
          cancelText: tr('先去保存'),
          onOk: ask,
        });
        return;
      }
      ask();
    },
    [requireKey, deck, decks, modal, message],
  );

  const generateAll = useCallback(
    () =>
      confirmLeave(() => {
        setStatusOpen(false);
        if (!deck || !requireKey()) return;
        if (deck.studio?.studioId) {
          const visibleCount = deck.slides.filter((s) => !s.hidden).length || deck.slides.length;
          const edited = deck.slides.filter((s) => !s.hidden && s.edited).length;
          setLengthAsk({
            name: deck.name,
            slideCount: visibleCount,
            talkSec: deck.timing?.talkSec,
            qaSec: deck.timing?.qaSec,
            note: edited
              ? tr('有 {0} 页你手改过，重新生成会覆盖这些修改。', edited)
              : tr('会重新写全部 {0} 页，大约需要几分钟。', visibleCount),
            danger: edited > 0,
            allowSkipGenerate: false,
            start: (talkSec, qaSec) => {
              if (!requireKey()) return;
              void (async () => {
                await api.setTiming(talkSec, qaSec);
                await api.prepGenerateDeckScripts({
                  mode: 'all',
                  preserveEdited: false,
                  talkSec,
                });
              })().catch((err) => message.error(cleanPrepError(err)));
            },
          });
          return;
        }
        const edited = deck.slides.filter((s) => s.edited).length;
        prepare(deck.sourcePath, openInfo, {
          note: edited ? tr('有 {0} 页你手改过，重新生成会覆盖这些修改。', edited) : tr('会重新写全部 {0} 页，大约需要几分钟。', deck.slides.length),
          danger: edited > 0,
          allowSkipGenerate: false,
        });
      }),
    [confirmLeave, deck, requireKey, prepare, openInfo, message],
  );

  // Deletes the prepared cards and records (to the Trash); the presentation file is left alone.
  const deleteDeck = useCallback(
    (d: { id: string; name: string }) => {
      if (running) return message.info(tr('正在生成，等这份做完再删除'));
      confirmLeave(() => {
        modal.confirm({
          title: tr('删除「{0}」的提词卡？', deckTitle(d.name)),
          content: tr('会删掉这份演示文稿的提词卡、每页时间、排练和答辩记录，移到废纸篓，需要时可以找回。演示文稿原文件本身不会动，之后还能重新准备。'),
          okText: tr('删除'),
          okButtonProps: { danger: true },
          cancelText: tr('取消'),
          onOk: async () => {
            try {
              const ok = await api.deleteDeck(d.id);
              if (!ok) return;
              clearDeckPersistence(d.id);
              if (deck?.id === d.id) {
                navReqSeqRef.current += 1;
                setDeckEditing(false);
                setPage('wiki');
              }
              fetchDecks();
            } catch (err) {
              message.error(cleanPrepError(err));
            }
          },
        });
      });
    },
    [running, message, confirmLeave, modal, deck?.id, fetchDecks],
  );

  const openDeck = useCallback(
    (id: string, opts?: { slideIndex?: number; editPrompt?: string }) =>
      confirmLeave(async () => {
        const seq = ++navReqSeqRef.current;
        if (opts?.slideIndex && opts.slideIndex >= 1) {
          writeLru(PERSIST_KEYS.deskLastSlideByDeck, id, opts.slideIndex);
        }
        if (opts?.editPrompt?.trim()) {
          setSession(`${SESSION_KEYS.deckComposerDraftPrefix}:${id}:script`, {
            text: opts.editPrompt.trim(),
            attachments: [],
          });
        }
        try {
          await api.openDeck(id);
          if (seq !== navReqSeqRef.current) return;
          if (opts?.slideIndex && opts.slideIndex >= 1 && deckIdRef.current === id) {
            setSelectedAndPersist(opts.slideIndex);
          }
          setPage('deck');
        } catch (err) {
          if (seq === navReqSeqRef.current) {
            message.error(err instanceof Error ? err.message : String(err));
          }
        }
      }),
    [confirmLeave, message, setSelectedAndPersist],
  );

  const openFilePath = useCallback(
    async (file: string, targetProjectId?: string | null) => {
      if (running) return message.info(tr('正在生成，等这份做完再打开别的'));
      const known = decks?.find((d) => d.sourcePath === file && d.slideCount > 0);
      if (known) {
        if (targetProjectId && known.wikiId !== targetProjectId) {
          try {
            await api.assignDeckWiki(known.id, targetProjectId);
            fetchDecks();
          } catch (err) {
            message.error(cleanPrepError(err));
          }
        }
        openDeck(known.id);
      } else {
        confirmLeave(() => prepare(file, undefined, {}, targetProjectId));
      }
    },
    [running, message, decks, fetchDecks, openDeck, confirmLeave, prepare],
  );

  const chooseFile = useCallback(
    async (targetProjectId?: string | null) => {
      if (running) return message.info(tr('正在生成，等这份做完再打开别的'));
      try {
        const file = await api.chooseFile();
        if (!file) return;
        await openFilePath(file, targetProjectId);
      } catch (err) {
        message.error(cleanPrepError(err));
      }
    },
    [running, message, openFilePath],
  );

  const handleOpenFile = useCallback(() => {
    void chooseFile();
  }, [chooseFile]);

  const handleImportInProject = useCallback(
    (projectId: string) => {
      void chooseFile(projectId);
    },
    [chooseFile],
  );

  const handleTogglePinProject = useCallback(
    (projectId: string, nextPinned: boolean) => {
      void api
        .wikiUpdateMeta(projectId, { pinned: nextPinned })
        .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
    },
    [message],
  );

  const handleArchiveProject = useCallback(
    (projectId: string) => {
      void api
        .wikiUpdateMeta(projectId, { archived: true })
        .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
    },
    [message],
  );

  const refreshAllLists = useCallback(() => {
    fetchDecks();
    fetchStudioStateShared({ force: true })
      .then((st) => {
        setStudioRunning(st.running);
        syncStudioMeta(st.projects, st.catalogs, st.playbooks);
      })
      .catch(() => {});
  }, [fetchDecks, syncStudioMeta]);

  const redesignPptx = useCallback(
    async (sourcePath: string) => {
      if (running || studioRunning) return message.info(tr('当前有任务正在执行，请稍后再试'));
      const existingWikiId = decks?.find((d) => d.sourcePath === sourcePath)?.wikiId ?? null;
      const key = 'studio-import-pptx';
      message.open({ key, type: 'loading', content: tr('正在提取 PPT 内容与图片…'), duration: 0 });
      try {
        const res = await api.studioImportPptx(sourcePath, {
          autoRunAgent: studioHasKey,
          ...(existingWikiId ? { wikiId: existingWikiId } : {}),
        });
        message.destroy(key);
        if (res?.projectId) {
          setStudioLaunchRequest(null);
          setStudioReturnProjectId(existingWikiId);
          setStudioOpenInWorkbench(true);
          setPage('studio');
        }
      } catch (err) {
        message.open({
          key,
          type: 'error',
          content: String(err instanceof Error ? err.message : err).replace(
            /^Error invoking remote method '[^']+': (Error: )?/,
            '',
          ),
        });
      }
    },
    [running, studioRunning, message, decks, studioHasKey],
  );

  const openStudioProposal = useCallback(
    (
      studioId: string,
      fromProjectId: string | null,
      opts?: { slideIndex?: number; surface?: FactSurface; editPrompt?: string },
    ) =>
      confirmLeave(async () => {
        const seq = ++navReqSeqRef.current;
        if (opts?.slideIndex && opts.slideIndex >= 1) {
          const step = opts.surface === 'script' ? 'script' : 'slides';
          writeLru(PERSIST_KEYS.studioProjectState, studioId, {
            activeSlideIndex: opts.slideIndex - 1,
            step,
          });
        }
        if (opts?.editPrompt?.trim()) {
          const channel = opts.surface === 'script' ? 'script' : 'deck';
          setSession(`${SESSION_KEYS.studioComposerDraftPrefix}:${studioId}:${channel}`, {
            text: opts.editPrompt.trim(),
            attachments: [],
          });
          const uiKey = `${SESSION_KEYS.studioProjectUiPrefix}:${studioId}`;
          const prevUi = getSession<Record<string, unknown> | null>(uiKey, null);
          setSession(uiKey, { ...(prevUi ?? {}), rightTab: 'chat' });
        }
        try {
          const opened = await api.studioOpenProject(studioId);
          if (seq !== navReqSeqRef.current || opened === false) return;
          setSettingsOpen(false);
          setActiveStudioId(studioId);
          setStudioLaunchRequest(null);
          setStudioReturnProjectId(fromProjectId);
          setStudioOpenInWorkbench(true);
          setStudioWorkbenchTrigger((n) => n + 1);
          setPage('studio');
        } catch (err) {
          if (seq === navReqSeqRef.current) {
            message.error(err instanceof Error ? err.message : String(err));
          }
        }
      }),
    [confirmLeave, message],
  );

  const openSideProposal = useCallback(
    (item: SideProposal, forcedSurface?: 'studio' | 'deck') => {
      if (forcedSurface === 'studio' && item.studioId) {
        void openStudioProposal(item.studioId, item.projectId);
        return;
      }
      if (forcedSurface === 'deck' && item.deckId) {
        openDeck(item.deckId);
        return;
      }
      // Default click behavior (matches prototype): Studio proposals open in Studio (with built-in script workbench);
      // external PPTX / PDF open in Prep Deck (or prepare if open in PowerPoint and not yet prepared).
      if (item.studioId) {
        void openStudioProposal(item.studioId, item.projectId);
        return;
      }
      if (item.state === 'running' || (page !== 'deck' && item.deckId && deck?.id === item.deckId && !running)) {
        navigate('deck');
        return;
      }
      if (running) {
        message.info(tr('正在生成，等这份做完再切换'));
        return;
      }
      if (item.state === 'unsaved') {
        message.info(tr('这份演示文稿还没保存过，先在 PowerPoint 里按 {0} 保存', formatShortcutLabel('⌘S')));
        return;
      }
      if (item.deckId && item.slideCount > 0) {
        openDeck(item.deckId);
        return;
      }
      if (item.sourcePath) {
        prepare(item.sourcePath, item.openInfo, {}, item.projectId);
      }
    },
    [openStudioProposal, openDeck, page, deck?.id, running, navigate, message, prepare],
  );

  const playSideProposal = useCallback(
    async (item: SideProposal) => {
      if (running || studioRunning) {
        message.info(tr('当前有任务正在执行，请稍后再试'));
        return;
      }
      try {
        if (item.studioId) {
          await api.studioStartProjectShow(item.studioId, 1);
          return;
        }
        if (item.deckId && item.sourcePath) {
          startShow(item.sourcePath, 1);
        }
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      }
    },
    [running, studioRunning, message, startShow],
  );

  const handlePlayProposal = useCallback(
    (item: SideProposal) => {
      void playSideProposal(item);
    },
    [playSideProposal],
  );

  const moveSideProposal = useCallback(
    async (item: SideProposal, targetProjectId: string | null) => {
      if (!item.canMove || item.projectId === targetProjectId) return;
      try {
        let ok = false;
        if (item.studioId) {
          ok = await api.studioAssignProjectWiki(item.studioId, targetProjectId);
        } else if (item.deckId) {
          ok = await api.assignDeckWiki(item.deckId, targetProjectId);
        } else {
          return;
        }
        refreshAllLists();
        if (!ok) {
          message.warning(tr('「{0}」正在生成中或已不存在，暂无法更改项目归属', item.title));
          return;
        }
        const target = targetProjectId ? wikiState.wikis.find((w) => w.id === targetProjectId) : null;
        message.success(target ? tr('已将「{0}」归入「{1}」', item.title, target.name) : tr('已将「{0}」移至未归类文稿', item.title));
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      }
    },
    [refreshAllLists, message, wikiState.wikis],
  );

  const handleMoveProposal = useCallback(
    (item: SideProposal, targetProjectId: string | null) => {
      void moveSideProposal(item, targetProjectId);
    },
    [moveSideProposal],
  );

  const deleteSideProposal = useCallback(
    (item: SideProposal) => {
      if (item.studioId) {
        modal.confirm({
          title: tr('删除方案「{0}」？', item.title),
          content: tr('该方案的大纲与 HTML 画布文件将移入废纸篓；如已同步到项目，提词卡可独立保留或另行删除。'),
          okText: tr('删除方案'),
          okButtonProps: { danger: true },
          cancelText: tr('取消'),
          onOk: async () => {
            try {
              await api.studioDeleteProject(item.studioId!);
              clearStudioProjectPersistence(item.studioId!);
              if (activeStudioId === item.studioId && page === 'studio') {
                setStudioOpenInWorkbench(false);
                setStudioHubTrigger((n) => n + 1);
              }
              refreshAllLists();
            } catch (err) {
              message.error(err instanceof Error ? err.message : String(err));
            }
          },
        });
        return;
      }
      if (item.deckId) {
        deleteDeck({ id: item.deckId, name: item.title });
      }
    },
    [modal, activeStudioId, page, refreshAllLists, message, deleteDeck],
  );

  const stop = useCallback(() => {
    setStopping(true);
    void api.stop().catch((err) => {
      setStopping(false);
      message.error(cleanPrepError(err));
    });
  }, [message]);

  const activeDeckWikiId = deck?.wikiId ?? null;
  const handleDeckOpenInStudio = useCallback(
    (studioId: string) => {
      void openStudioProposal(studioId, activeDeckWikiId);
    },
    [openStudioProposal, activeDeckWikiId],
  );

  const handleDeckRedesignPptx = useCallback(
    (sourcePath: string) => {
      void redesignPptx(sourcePath);
    },
    [redesignPptx],
  );

  const handleOpenTemplates = useCallback(() => navigate('templates'), [navigate]);

  const handleDesignLibraryTabChange = useCallback(
    (nextTab: DesignLibraryTab) => {
      setDesignLibraryTab(nextTab);
      setPage(nextTab);
    },
    [setDesignLibraryTab],
  );

  const handleUseStyleForNewPpt = useCallback((styleId: import('../../electron/types').PptStyleId) => {
    writeLocal(PERSIST_KEYS.studioPreferredStyle, styleId);
    setStudioLaunchRequest(null);
    setStudioReturnProjectId(null);
    setStudioOpenInWorkbench(false);
    setStudioHubTrigger((n) => n + 1);
    setPage('studio');
  }, []);

  const handleOpenDesignStudioProject = useCallback(
    (studioId: string, wikiId?: string | null) => {
      void openStudioProposal(studioId, wikiId ?? null);
    },
    [openStudioProposal],
  );

  const handleStatusAdjustHud = useCallback(() => {
    setStatusOpen(false);
    openSettings('hud');
  }, [openSettings]);

  const handleStatusJumpTo = useCallback(
    (index: number) => {
      setStatusOpen(false);
      confirmLeave(() => {
        setPage('deck');
        setSelectedAndPersist(index);
      });
    },
    [confirmLeave, setSelectedAndPersist],
  );

  const handleCloseSearch = useCallback(() => setSearchOpen(false), []);
  const handleCloseSettings = useCallback(() => setSettingsOpen(false), []);

  const handleSettingsDataChanged = useCallback(
    (cat: import('../../electron/types').StorageCleanupCategory | 'allCaches', refreshAssets: () => Promise<void>) => {
      clearPersistenceForStorageCategory(cat);
      if (cat === 'decks' || cat === 'allCaches') {
        clearPdfCoverCache();
      }
      if (cat === 'decks' && page === 'deck') {
        setDeckEditing(false);
        setPage('wiki');
      }
      if (cat === 'decks' || cat === 'studio' || cat === 'wikis' || cat === 'customStyles' || cat === 'meetings') {
        refreshAllLists();
      }
      if (cat === 'assetLibrary' || cat === 'wikis' || cat === 'allCaches') {
        void refreshAssets();
      }
    },
    [page, refreshAllLists],
  );

  const statusDeck = deckReady ? deck : null;
  const statusPanelElement = useMemo(
    () =>
      settings ? (
        <StatusPanel
          live={live}
          settings={settings}
          deck={statusDeck}
          progress={progress}
          preparing={preparing}
          stopping={stopping}
          onToggleHud={toggleHud}
          onAdjustHud={handleStatusAdjustHud}
          onStop={stop}
          onJumpTo={handleStatusJumpTo}
        />
      ) : null,
    [
      live,
      settings,
      statusDeck,
      progress,
      preparing,
      stopping,
      toggleHud,
      handleStatusAdjustHud,
      stop,
      handleStatusJumpTo,
    ],
  );

  // The bottom of the sidebar: calm truthful prompter & topology status (spinner only while generating).
  const status = useMemo<StatusSummary>(() => {
    if (!settings) return { tone: 'ok', code: 'ready', detail: '', title: '' };
    const hud = hudStatus(live, settings.shortcuts, settings.prompter?.autoShowOnPresent !== false);
    const deckLine = deckStatus(deckReady ? deck : null, progress, preparing, openInfo);
    return deckLine?.tone === 'busy'
      ? { ...hud, tone: 'busy', detail: deckLine.detail }
      : hud;
  }, [language, live, settings, deckReady, deck, progress, preparing, openInfo]);

  if (!state || !settings) {
    if (loadError) {
      return (
        <div
          className="page"
          role="alert"
          style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        >
          <div style={{ textAlign: 'center', maxWidth: 420, padding: '24px 28px' }}>
            <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 8, color: 'var(--text-primary)' }}>
              {tr('应用状态加载失败')}
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 18, wordBreak: 'break-word', lineHeight: 1.55 }}>
              {loadError}
            </div>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
              <Button type="primary" size="small" onClick={retryLoadPrep}>
                {tr('重试')}
              </Button>
              <Button size="small" onClick={() => window.location.reload()}>
                {tr('刷新窗口')}
              </Button>
            </div>
          </div>
        </div>
      );
    }
    return <PageFallback />;
  }

  let body;
  let head: { title: string; meta?: string; tip?: string } = { title: '' };
  let pageScope: 'studio' | 'workspace' | 'live' | 'wiki' = 'wiki';
  if (page === 'templates' || page === 'assets') {
    pageScope = 'studio';
    body = (
      <div
        className="studio-theme-scope"
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={{ height: '100%', ...studioTheme.contrastStyle }}
      >
        <DesignLibraryPage
          activeTab={page}
          onTabChange={handleDesignLibraryTabChange}
          catalogs={studioCatalogs}
          projects={studioProjects}
          hasKey={studioHasKey}
          studioAgent={settings?.studioAgent}
          extractPlaybookWithTemplate={Boolean(settings?.extractPlaybookWithTemplate)}
          running={studioRunning}
          inShow={ppt.kind === 'show'}
          sidebarCollapsed={collapsed}
          onCollapseMini={collapseToMini}
          onOpenSettings={openEngineSettings}
          onPlaybooksChanged={refreshStudioPlaybooks}
          onUseStyleForNewPpt={handleUseStyleForNewPpt}
          onOpenTemplateWorkbench={openTemplateWorkbench}
          wikis={wikiState.wikis}
          focusRequest={assetFocusRequest}
          onConsumeFocusRequest={consumeAssetFocusRequest}
          onOpenStudioProject={handleOpenDesignStudioProject}
        />
      </div>
    );
  } else if (page === 'studio') {
    pageScope = 'studio';
    body = (
      <StudioPage
        hasKey={studioHasKey}
        wikis={wikiState.wikis}
        wikisLoaded={wikisLoaded}
        llmModel={settings.model}
        llmSettings={settings.llm}
        llmProfiles={settings.llmProfiles}
        activeLlmProfileId={settings.activeLlmProfileId}
        studioAgent={settings.studioAgent}
        speechRate={settings.pace.speechRate}
        speakingTone={settings.tone}
        scriptStyle={settings.scriptStyle}
        ttsSettings={settings.tts}
        imageGen={settings.imageGen}
        shortcuts={settings.shortcuts}
        inShow={ppt.kind === 'show'}
        sidebarCollapsed={collapsed}
        hubTrigger={studioHubTrigger}
        openInWorkbench={studioOpenInWorkbench}
        openWorkbenchTrigger={studioWorkbenchTrigger}
        launchRequest={studioLaunchRequest}
        onConsumeLaunchRequest={consumeStudioLaunchRequest}
        returnProject={returnProject}
        onOpenTemplates={handleOpenTemplates}
        onOpenSearch={openSearch}
        onReturnToProject={
          returnProject
            ? () => {
                const pid = returnProject.id;
                setStudioReturnProjectId(null);
                openProjectSpace(pid);
              }
            : undefined
        }
        onViewChange={setStudioOpenInWorkbench}
        onCollapseMini={collapseToMini}
        onOpenSettings={openAiSettings}
        onOpenEngineSettings={openEngineSettings}
        onOpenTtsSettings={openTtsSettings}
        onSyncedToPrep={() => {
          refreshAllLists();
          setPage('deck');
        }}
      />
    );
  } else if (page === 'deck' && preparing && progress && !deckReady) {
    pageScope = 'workspace';
    head = { title: deckTitle(progress.name), meta: tr('正在准备') };
    body = <PrepWait progress={progress} stopping={stopping} usesUpload={scriptUsesUpload} onStop={stop} />;
  } else if (page === 'deck' && deck && slide) {
    pageScope = 'studio';
    body = (
      <DeckWorkbenchPage
        key={deck.id}
        ref={deckWorkbenchRef}
        deck={deck}
        selected={slide}
        pptSlide={pptSlide}
        showing={showingDeck}
        inShow={ppt.kind === 'show'}
        stageActive={Boolean(live.stageActive)}
        running={running}
        progress={progress}
        scripts={scripts}
        hasKey={hasKey}
        studioHasKey={studioHasKey}
        open={openInfo}
        drift={drift}
        wikis={wikiState.wikis}
        llmModel={settings.model}
        llmSettings={settings.llm}
        llmProfiles={settings.llmProfiles}
        activeLlmProfileId={settings.activeLlmProfileId}
        studioAgent={settings.studioAgent}
        speechRate={settings.pace.speechRate}
        speakingTone={settings.tone}
        scriptStyle={settings.scriptStyle}
        ttsSettings={settings.tts}
        shortcuts={settings.shortcuts}
        sidebarCollapsed={collapsed}
        onCollapseMini={collapseToMini}
        onSelectSlide={select}
        onStartShow={startShow}
        onGenerateAll={generateAll}
        onDeleteDeck={deleteDeck}
        onRedesignPptx={handleDeckRedesignPptx}
        onOpenSettings={openAiSettings}
        onOpenEngineSettings={openEngineSettings}
        onOpenStyleSettings={openStyleSettings}
        onOpenTtsSettings={openTtsSettings}
        onOpenInStudio={handleDeckOpenInStudio}
        onRefreshLists={refreshAllLists}
        onEditingChange={setDeckEditing}
      />
    );
  } else if (page === 'live') {
    pageScope = 'live';
    head = { title: tr('会议助手') };
    body = (
      <LivePageContainer
        key={meetingOpenSeq}
        wikis={wikiState.wikis}
        wikisLoaded={wikisLoaded}
        settings={settings}
        hasKey={hasKey}
        inShow={ppt.kind === 'show'}
        sidebarCollapsed={collapsed}
        onOpenWiki={(wikiId) => {
          if (wikiId) openProjectSpace(wikiId);
          else navigate('wiki');
        }}
        onOpenSettings={(tab) => openSettings(isSettingsTab(tab) ? tab : 'voice')}
        onCollapseMini={collapseToMini}
      />
    );
  } else {
    pageScope = 'wiki';
    head = { title: tr('项目空间') };
    body = (
      <WikiPage
        wikiState={wikiState}
        searchTarget={knowledgeTarget}
        onSearchHandled={() => setKnowledgeTarget(null)}
        wikisLoaded={wikisLoaded}
        decks={decks}
        apiKeySource={settings.apiKeySource}
        llmModel={settings.model}
        llmSettings={settings.llm}
        llmProfiles={settings.llmProfiles}
        activeLlmProfileId={settings.activeLlmProfileId}
        studioAgent={settings.studioAgent}
        wikiCompilerModel={settings.wikiCompilerModel}
        studioProjects={nonTemplateStudioProjects}
        studioCatalogs={studioCatalogs}
        studioRunning={studioRunning}
        studioHasKey={studioHasKey}
        prepRunning={running}
        inShow={ppt.kind === 'show'}
        sidebarCollapsed={collapsed}
        newPptRequest={wikiNewPptRequest}
        onConsumeNewPptRequest={consumeWikiNewPptRequest}
        onGoLive={() => navigate('live')}
        onOpenSettings={() => openSettings('ai')}
        onOpenStudio={() => navigate('studio')}
        onOpenStudioForProject={createPptInProject}
        onOpenStudioProject={(studioId, fromProjectId) => void openStudioProposal(studioId, fromProjectId)}
        onOpenStudioProjectAtSlide={(studioId, fromProjectId, opts) =>
          void openStudioProposal(studioId, fromProjectId, opts)
        }
        onOpenAssetLibrary={openAssetLibrary}
        onStartedStudioFromProject={(projectId, studioId) => {
          setActiveStudioId(studioId);
          setStudioReturnProjectId(projectId);
          setStudioOpenInWorkbench(true);
          const seq = ++studioLaunchSeqRef.current;
          setStudioLaunchRequest({ projectId: studioId, seq });
          setPage('studio');
        }}
        onDropFile={(filePath, targetProjectId) => void openFilePath(filePath, targetProjectId)}
        onRedesignPptx={(sourcePath) => void redesignPptx(sourcePath)}
        onOpenDeck={openDeck}
        onOpenDeckAtSlide={openDeck}
        onStartDeckShow={(sourcePath) => startShow(sourcePath, 1)}
        onImportDeckInProject={(projectId) => void chooseFile(projectId)}
        onDeleteDeck={deleteDeck}
        onRefreshLists={refreshAllLists}
        onCollapseMini={collapseToMini}
        onEditDirtyChange={(dirty) => {
          wikiEditDirtyRef.current = dirty;
        }}
      />
    );
  }

  const mainInner = (
    <>
      {pageScope !== 'studio' && pageScope !== 'live' && pageScope !== 'wiki' && (
        <ErrorBoundary label={tr('顶部工具栏')} compact resetKey={`${page}:${deck?.id ?? ''}`}>
        <header className="topbar drag">
          <h1 title={head.tip ?? head.title}>{head.title}</h1>
          {head.meta && <span className="topbar__meta">{head.meta}</span>}
          <span className="topbar__spacer" />
          {/* Sidebar footer already hosts the persistent 小窗 button; only show topbar fallback when sidebar is collapsed. */}
          <TopbarMiniButton
            sidebarCollapsed={collapsed}
            inShow={ppt.kind === 'show'}
            onCollapseMini={collapseToMini}
          />
        </header>
        </ErrorBoundary>
      )}
      <ErrorBoundary label={tr('当前工作区')} resetKey={`${page}:${activeStudioId ?? ''}:${deck?.id ?? ''}:${wikiState.activeWiki?.id ?? ''}`}>
        <Suspense fallback={<PageFallback />}>{body}</Suspense>
      </ErrorBoundary>
    </>
  );

  const mainScopeClass =
    pageScope === 'studio'
      ? 'app__main'
      : `app__main studio-theme-scope ${pageScope}-theme-scope`;

  return (
    <div
      ref={appRef}
      data-platform={appPlatform}
      className={`app ${winChrome ? 'app--win' : ''} ${collapsed ? 'app--collapsed' : ''} ${isFullScreen ? 'app--fullscreen' : ''}`}
    >
      <ErrorBoundary label={tr('时长设置')} compact resetKey={lengthAsk?.name ?? ''}>
        <LengthDialog ask={lengthAsk} rate={settings.pace.speechRate} onClose={() => setLengthAsk(null)} />
      </ErrorBoundary>
      {searchOpen && (
        <ErrorBoundary label={tr('全局搜索')} compact onError={() => {
          setSearchOpen(false);
          message.error(tr('暂时无法打开全局搜索，请稍后重试'));
        }}>
          <GlobalSearchHost
            wikis={wikiState.wikis}
            proposals={allProposals}
            meetings={searchMeetings.current}
            onClose={handleCloseSearch}
            onNavigate={navigate}
            onSettings={openSettings}
            onImport={handleOpenFile}
            onProject={openProjectSpace}
            onProposal={openSideProposal}
            onMeeting={openSearchMeeting}
            onKnowledge={openSearchKnowledge}
            onAsset={openSearchAsset}
          />
        </ErrorBoundary>
      )}
      <ErrorBoundary label={tr('侧边栏')} compact resetKey={page}>
      <Sidebar
        collapsed={collapsed}
        showInlineCollapseToggle={winChrome}
        onToggleSidebar={toggleSidebar}
        appearance={studioTheme.appearance}
        themeId={studioTheme.themeId}
        contrastStyle={studioTheme.contrastStyle}
        page={page}
        designLibraryTab={designLibraryTab}
        inStudioWorkbench={studioOpenInWorkbench}
        settingsOpen={settingsOpen}
        projects={sideProjectNodes}
        wikisLoaded={wikisLoaded}
        uncategorizedProposals={uncategorizedSideProposals}
        activeProjectId={wikiState.activeWiki?.id ?? null}
        activeStudioId={activeStudioId}
        activeDeckId={preparing ? preparingDeckId : deck?.id}
        hasKey={hasKey}
        listening={coachListening}
        studioRunning={studioRunning}
        wikiBusy={Boolean(wikiState.busy)}
        inShow={ppt.kind === 'show'}
        status={status}
        statusOpen={statusOpen}
        shortcuts={settings.shortcuts}
        onStatusOpenChange={setStatusOpen}
        onToggleHud={toggleHud}
        onCollapseMini={collapseToMini}
        statusPanel={statusPanelElement}
        onNavigate={navigate}
        onOpenProject={openProjectSpace}
        onQuickCreateProject={quickCreateProject}
        onCreatePptInProject={createPptInProject}
        onImportInProject={handleImportInProject}
        onTogglePinProject={handleTogglePinProject}
        onArchiveProject={handleArchiveProject}
        onOpenProposal={openSideProposal}
        onPlayProposal={handlePlayProposal}
        onMoveProposal={handleMoveProposal}
        onDeleteProposal={deleteSideProposal}
        onOpenSettings={openSidebarSettings}
        onOpenSearch={openSearch}
        onOpenFile={handleOpenFile}
      />
      </ErrorBoundary>
      <div
        className={mainScopeClass}
        data-appearance={pageScope !== 'studio' ? studioTheme.appearance : undefined}
        data-theme-id={pageScope !== 'studio' ? studioTheme.themeId : undefined}
        style={pageScope !== 'studio' ? studioTheme.contrastStyle : undefined}
      >
        {mainInner}
      </div>
      {settingsOpen && (
        <SettingsErrorBoundary resetKey={settingsTab} onClose={handleCloseSettings}>
          <Suspense
            fallback={
              <div
                className="settings-modal-backdrop"
                data-appearance={studioTheme.appearance}
                aria-busy="true"
                aria-label={tr('正在加载设置')}
              >
                <RiLoader4Line size={20} className="spin" style={{ color: 'var(--text-tertiary)' }} />
              </div>
            }
          >
            <SettingsModalHost
              open={settingsOpen}
              settings={settings}
              tab={settingsTab}
              hasKey={hasKey}
              playbooks={studioPlaybooks}
              catalogs={studioCatalogs}
              studioRunning={studioRunning}
              onTab={handleSettingsTab}
              onClose={handleCloseSettings}
              onConfirmLeave={confirmLeaveAsync}
              onOpenTemplateWorkbench={openTemplateWorkbench}
              onPlaybooksChanged={refreshStudioPlaybooks}
              onDataChanged={handleSettingsDataChanged}
              hudScreen={live.hud.screen}
              defaultPrompterSurface={
                live.presenterOpen ||
                live.effectivePrompterMode === 'console' ||
                live.displayTopology === 'dual-extended' ||
                live.displayTopology === 'multi-extended' ||
                (live.displayTopology === 'partial-mirrored' && !live.hud.mirrorFused)
                  ? 'console'
                  : 'hud'
              }
              sample={slide?.cards ?? null}
              mode={live.mode}
            />
          </Suspense>
        </SettingsErrorBoundary>
      )}
      {/* Pinned in the title bar: on macOS it sits right of the traffic lights in both states;
          on Windows (Plan A) the expanded collapse button lives inside the sidebar header so only show the floating toggle when collapsed. */}
      {(!winChrome || collapsed) && (
        <Tooltip title={collapsed ? tr('展开侧边栏') : tr('收起侧边栏')} placement="bottom" mouseEnterDelay={0.35}>
          <button type="button" className="icon-button app__toggle no-drag" aria-label={collapsed ? tr('展开侧边栏') : tr('收起侧边栏')} aria-expanded={!collapsed} onClick={toggleSidebar}>
            <SidebarIcon size={18} />
          </button>
        </Tooltip>
      )}
      {/* Plan B1 compact custom Windows/Linux caption controls pinned in the top-right 52px chrome bar */}
      {winChrome && !isFullScreen && (
        <WindowControls appearance={studioTheme.appearance} maximized={isMaximized} />
      )}
    </div>
  );
}

// Build the unified project tree (each active project + its merged PPT proposals) and bottom uncategorized PPTs.
function buildSidebarTree({
  wikis,
  busyWikiId,
  studioProjects,
  decks,
  preparingDeckId,
  runningStudioId,
}: {
  wikis: WikiState['wikis'];
  busyWikiId: string | null;
  studioProjects: StudioProjectSummary[];
  decks: DeckSummary[];
  preparingDeckId: string | null;
  runningStudioId: string | null;
}): {
  sideProjectNodes: SideProjectNode[];
  uncategorizedSideProposals: SideProposal[];
  allProposals: SideProposal[];
} {
  const merged = mergeProjectProposals(
    studioProjects.filter((p) => p.kind !== 'template'),
    decks,
    wikis,
  );

  const toSideProposal = (prop: (typeof merged)[number]): SideProposal => {
    const { studio, deck } = prop;
    const sourcePath = deck?.sourcePath;

    const isRunningStudio = Boolean(studio && runningStudioId && studio.id === runningStudioId);
    const isRunningDeck = deck?.id === preparingDeckId;

    let state: SideProposal['state'] = 'draft';
    if (isRunningStudio || isRunningDeck) {
      state = 'running';
    } else if (deck?.failedCount) {
      state = 'error';
    } else if (studio) {
      state = studio.phase === 'ready' && studio.slideCount > 0 ? 'ready' : 'draft';
    } else if (deck) {
      state = deck.readyCount === deck.slideCount && deck.slideCount > 0 ? 'ready' : deck.readyCount > 0 ? 'partial' : 'draft';
    }

    const studioReady = Boolean(studio && studio.phase === 'ready' && studio.slideCount > 0);
    return {
      key: prop.key,
      updatedAt: prop.updatedAt,
      title: prop.title,
      projectId: prop.projectId,
      sourceKind: prop.sourceKind,
      studioId: studio?.id,
      deckId: deck?.id,
      sourcePath,
      slideCount: prop.slideCount,
      state,
      canPlay: studioReady || Boolean(deck),
      canDelete: Boolean(studio || deck) && state !== 'running',
      canMove: Boolean(studio || deck),
    };
  };

  const byProject = new Map<string, SideProposal[]>();
  const uncategorized: SideProposal[] = [];

  const allProposals = merged.map(toSideProposal);
  for (const item of allProposals) {
    if (item.projectId) {
      const list = byProject.get(item.projectId) ?? [];
      list.push(item);
      byProject.set(item.projectId, list);
    } else {
      uncategorized.push(item);
    }
  }

  // Keep archived projects out of the primary sidebar tree (their proposals stay accessible in the project overview / archived toggle)
  const activeWikis = wikis.filter((w) => !w.archived);
  const sideProjectNodes: SideProjectNode[] = activeWikis.map((w) => ({
    id: w.id,
    name: w.name,
    icon: w.icon,
    pinned: w.pinned,
    busy: busyWikiId === w.id,
    proposals: byProject.get(w.id) ?? [],
  }));

  return {
    sideProjectNodes,
    uncategorizedSideProposals: uncategorized,
    allProposals,
  };
}

function RootContent() {
  const language = useUiLocale();
  const studioTheme = useStudioTheme();
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.appearance = studioTheme.appearance;
    root.dataset.themeId = studioTheme.themeId;
    const style = studioTheme.contrastStyle as Record<string, string | undefined>;
    for (const key of [
      '--appearance-contrast-base',
      '--appearance-contrast-boost',
      '--appearance-contrast-border-boost',
    ]) {
      const val = style[key];
      if (val) root.style.setProperty(key, val);
      else root.style.removeProperty(key);
    }
  }, [studioTheme.appearance, studioTheme.themeId, studioTheme.contrastStyle]);

  return (
    <ConfigProvider theme={studioTheme.antdTheme} locale={language === 'en' && loadedAntdEnUS ? loadedAntdEnUS : zhCN} button={{ autoInsertSpace: false }}>
      <AntApp>
        <AssetLibraryProvider>
          <Prep />
        </AssetLibraryProvider>
      </AntApp>
    </ConfigProvider>
  );
}

function Root() {
  useUiLocale();
  return (
    <ErrorBoundary label={tr('Auro 主窗口')}>
      <StudioThemeProvider>
        <RootContent />
      </StudioThemeProvider>
    </ErrorBoundary>
  );
}

const mountRoot = () => {
  createRoot(document.getElementById('root')!).render(<Root />);
};
if (initUiLocaleSync()) {
  mountRoot();
} else {
  void initUiLocale()
    .catch(() => {})
    .then(mountRoot);
}
