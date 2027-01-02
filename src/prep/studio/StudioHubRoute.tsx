import { tr } from '../../../electron/i18n';
import { Button } from 'antd';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type {
  ImageGenSettingsView,
  LlmProfileView,
  LlmSettingsView,
  PptStyleId,
  ScriptStyleSettings,
  ShortcutBindings,
  SpeakingTone,
  StudioAgentSettingsView,
  StudioState,
  TtsSettingsView,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { isNonEmptyString, PERSIST_KEYS, usePersistedState } from '../statePersist';
import { StudioHub } from './StudioHub';
import { useStudioTheme } from './studioTheme';
import { useStudioState } from './useStudioState';

const LazyStudioWorkspace = lazy(() =>
  import('../StudioPage').then((m) => ({ default: m.StudioWorkspace })),
);

export interface StudioPageProps {
  hasKey: boolean;
  wikis?: WikiSummary[];
  wikisLoaded?: boolean;
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
  speechRate: number;
  speakingTone?: SpeakingTone;
  scriptStyle?: ScriptStyleSettings;
  ttsSettings?: TtsSettingsView;
  imageGen: ImageGenSettingsView;
  shortcuts?: ShortcutBindings;
  inShow?: boolean;
  sidebarCollapsed?: boolean;
  hubTrigger?: number;
  openInWorkbench?: boolean;
  openWorkbenchTrigger?: number;
  launchRequest?: { projectId: string; seq: number } | null;
  onConsumeLaunchRequest?(seq: number): void;
  returnProject?: WikiSummary | null;
  onReturnToProject?(): void;
  onOpenTemplates?(): void;
  onOpenSearch?(): void;
  onViewChange?(inWorkbench: boolean): void;
  onCollapseMini?(): void;
  onOpenSettings(): void;
  onOpenEngineSettings(preferredTab?: 'agent' | 'ai'): void;
  onOpenTtsSettings?(): void;
  onSyncedToPrep(deckId: string): void;
}

// Lightweight default Studio route: renders StudioHub directly on first paint and lazy-loads the
// heavy StudioWorkspace (+ studio.css / studio-theme.css / OutlineEditor / ImageCenter) only when
// entering a project workbench.
export function StudioHubRoute(props: StudioPageProps) {
  const { studio, error, retry } = useStudioState();
  if (error && !studio) {
    return (
      <div className="studio-loading">
        <span>{tr('打开 PPT 创作坊失败：{0}', error)}</span>
        <Button size="small" type="primary" onClick={retry} style={{ marginLeft: 12 }}>
          {tr('重试')}
        </Button>
      </div>
    );
  }
  if (!studio) return <div className="studio-loading">{tr('正在打开 PPT 创作坊…')}</div>;
  return <StudioHubRouteInner studio={studio} {...props} />;
}

function StudioHubRouteInner({
  studio,
  hubTrigger,
  openInWorkbench,
  openWorkbenchTrigger = 0,
  launchRequest = null,
  onConsumeLaunchRequest,
  returnProject,
  onReturnToProject,
  onOpenTemplates,
  onViewChange,
  ...rest
}: StudioPageProps & { studio: StudioState }) {
  const studioTheme = useStudioTheme();
  const [preferredStyle, setPreferredStyle] = usePersistedState<PptStyleId>(
    PERSIST_KEYS.studioPreferredStyle,
    'cobalt-white',
    { validate: isNonEmptyString },
  );
  const [view, setView] = useState<'hub' | 'workbench'>(() =>
    studio.running || openInWorkbench || Boolean(launchRequest) ? 'workbench' : 'hub',
  );
  const [pendingLaunch, setPendingLaunch] = useState<{ projectId: string; key: string } | null>(() =>
    launchRequest ? { projectId: launchRequest.projectId, key: `ext:${launchRequest.seq}` } : null,
  );
  const localLaunchSeqRef = useRef(0);
  const openProjectSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const consumedExternalSeqRef = useRef(0);
  const handledLaunchKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const consumePendingLaunch = useCallback((key: string) => {
    handledLaunchKeysRef.current.add(key);
    setPendingLaunch((cur) => (cur?.key === key ? null : cur));
  }, []);

  useEffect(() => {
    if (studio.catalogs.length === 0) return;
    if (!studio.catalogs.some((c) => c.id === preferredStyle)) {
      setPreferredStyle(studio.catalogs[0].id);
    }
  }, [studio.catalogs, preferredStyle, setPreferredStyle]);

  const prevHubTrigger = useRef(hubTrigger);
  useEffect(() => {
    if (hubTrigger !== prevHubTrigger.current) {
      prevHubTrigger.current = hubTrigger;
      openProjectSeqRef.current += 1;
      setPendingLaunch(null);
      setView('hub');
    }
  }, [hubTrigger]);

  const prevWorkbenchTrigger = useRef(openWorkbenchTrigger);
  useEffect(() => {
    if (openWorkbenchTrigger !== prevWorkbenchTrigger.current) {
      prevWorkbenchTrigger.current = openWorkbenchTrigger;
      openProjectSeqRef.current += 1;
      setPendingLaunch(null);
      setView('workbench');
    }
  }, [openWorkbenchTrigger]);

  useEffect(() => {
    if (!launchRequest || launchRequest.seq === consumedExternalSeqRef.current) return;
    consumedExternalSeqRef.current = launchRequest.seq;
    openProjectSeqRef.current += 1;
    const tokenKey = `ext:${launchRequest.seq}`;
    onConsumeLaunchRequest?.(launchRequest.seq);
    if (!handledLaunchKeysRef.current.has(tokenKey)) {
      setPendingLaunch({ projectId: launchRequest.projectId, key: tokenKey });
    }
    setView('workbench');
  }, [launchRequest, onConsumeLaunchRequest]);

  useEffect(() => {
    onViewChange?.(view === 'workbench');
  }, [view, onViewChange]);

  const activeLaunchKey =
    pendingLaunch && studio.project?.id === pendingLaunch.projectId ? pendingLaunch.key : null;

  return view === 'hub' ? (
    <StudioHub
      projects={studio.projects}
      catalogs={studio.catalogs}
      playbooks={studio.playbooks}
      wikis={rest.wikis}
      wikisLoaded={rest.wikisLoaded}
      preferredStyle={preferredStyle}
      hasKey={rest.hasKey}
      llmModel={rest.llmModel}
      llmSettings={rest.llmSettings}
      llmProfiles={rest.llmProfiles}
      activeLlmProfileId={rest.activeLlmProfileId}
      studioAgent={rest.studioAgent}
      inShow={rest.inShow}
      sidebarCollapsed={Boolean(rest.sidebarCollapsed)}
      running={studio.running}
      runningTitle={studio.project?.title}
      studioTheme={studioTheme}
      onPreferredStyleChange={setPreferredStyle}
      onCollapseMini={rest.onCollapseMini}
      onOpenSettings={rest.onOpenEngineSettings}
      onOpenTemplates={onOpenTemplates}
      onStartedFromHub={(projectId) => {
        openProjectSeqRef.current += 1;
        const key = `hub:${++localLaunchSeqRef.current}`;
        setPendingLaunch({ projectId, key });
        setView('workbench');
      }}
      onOpenProject={async (id) => {
        setPendingLaunch(null);
        const seq = ++openProjectSeqRef.current;
        const opened = await api.studioOpenProject(id);
        if (!mountedRef.current || seq !== openProjectSeqRef.current) return;
        if (opened === false) return;
        setView('workbench');
      }}
      onResumeRunning={() => {
        openProjectSeqRef.current += 1;
        setPendingLaunch(null);
        setView('workbench');
      }}
    />
  ) : (
    <Suspense fallback={<div className="studio-loading">{tr('正在打开 PPT 创作坊…')}</div>}>
      <LazyStudioWorkspace
        key={studio.project?.id ?? 'empty'}
        studio={studio}
        preferredStyle={preferredStyle}
        launchTokenKey={activeLaunchKey}
        onConsumeLaunchToken={consumePendingLaunch}
        studioTheme={studioTheme}
        returnProject={returnProject}
        onPreferredStyleChange={setPreferredStyle}
        onOpenTemplates={onOpenTemplates}
        onBackToHub={() => {
          setPendingLaunch(null);
          if (studio.project?.kind === 'template' && onOpenTemplates) {
            onOpenTemplates();
            return;
          }
          if (onReturnToProject) onReturnToProject();
          else setView('hub');
        }}
        {...rest}
      />
    </Suspense>
  );
}
