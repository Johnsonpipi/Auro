import { tr } from '../../electron/i18n';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useUiLocale } from '../shared/useUiLocale';
import type { CardMode, LiveState, MeetingState, PaceState } from '../../electron/types';
import { api, initUiLocale } from '../api';
import { MODES } from '../shared/CardView';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import {
  RiErrorWarningLine,
  RiExpandDiagonalLine,
  RiStopFill,
  RiVoiceprintLine,
} from '../shared/icons';
import './mini.css';

const MINI_MODE_LABELS: Record<CardMode, string> = {
  get guidance() { return tr('指导卡'); },
  get verbatim() { return tr('口播稿'); },
};

export function sameMiniRecording(
  a: MeetingState['recording'] | null | undefined,
  b: MeetingState['recording'] | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.meetingId === b.meetingId &&
    a.mode === b.mode &&
    a.phase === b.phase &&
    a.startedAt === b.startedAt &&
    Boolean(a.paused) === Boolean(b.paused) &&
    (a.pausedAt ?? null) === (b.pausedAt ?? null) &&
    (a.pausedTotalMs ?? 0) === (b.pausedTotalMs ?? 0) &&
    a.error === b.error &&
    a.systemAudioError === b.systemAudioError
  );
}

export function computeMiniElapsedMs(
  rec: MeetingState['recording'] | null | undefined,
  nowMs: number,
): number {
  if (!rec) return 0;
  const effectiveNow = rec.paused && typeof rec.pausedAt === 'number' ? rec.pausedAt : nowMs;
  const pausedTotal = typeof rec.pausedTotalMs === 'number' ? rec.pausedTotalMs : 0;
  return Math.max(0, effectiveNow - rec.startedAt - pausedTotal);
}

export function deriveMiniRecordingView(
  rec: MeetingState['recording'] | null | undefined,
  hudRecording: boolean | undefined,
  togglingRec: boolean,
  actionError: string | null,
): {
  isRecording: boolean;
  isStartingRec: boolean;
  isPaused: boolean;
  switchDisabled: boolean;
  systemAudioWarning: string | null;
  errorBanner: string | null;
} {
  const isRecording = Boolean(rec || hudRecording);
  const isStartingRec = rec?.phase === 'starting' && !rec?.error;
  const isPaused = Boolean(rec?.paused);
  return {
    isRecording,
    isStartingRec,
    isPaused,
    switchDisabled: togglingRec || isStartingRec,
    systemAudioWarning: rec?.systemAudioError || null,
    errorBanner: rec?.error || actionError || null,
  };
}

function sameMiniLive(a: LiveState, b: LiveState): boolean {
  if (a === b) return true;
  if (a.mode !== b.mode) return false;
  if (Boolean(a.stageActive) !== Boolean(b.stageActive)) return false;
  if (Boolean(a.stageBlackout) !== Boolean(b.stageBlackout)) return false;
  if (Boolean(a.presenterAvailable) !== Boolean(b.presenterAvailable)) return false;
  if (Boolean(a.presenterOpen) !== Boolean(b.presenterOpen)) return false;
  if (a.prompterActive !== b.prompterActive) return false;
  if (a.activePrompterSurface !== b.activePrompterSurface) return false;
  if (a.sessionDualSurface !== b.sessionDualSurface) return false;
  if (a.displayTopology !== b.displayTopology) return false;
  if (a.miniTheme !== b.miniTheme) return false;
  if (
    a.hud.stealth !== b.hud.stealth ||
    a.hud.hidden !== b.hud.hidden ||
    a.hud.userHidden !== b.hud.userHidden ||
    a.hud.mirrorFused !== b.hud.mirrorFused ||
    a.hud.recording !== b.hud.recording
  ) {
    return false;
  }
  if (a.ppt.kind !== b.ppt.kind) return false;
  if ((a.ppt.kind === 'show' || a.ppt.kind === 'edit') && (b.ppt.kind === 'show' || b.ppt.kind === 'edit')) {
    return a.ppt.name === b.ppt.name && a.ppt.slide === b.ppt.slide && a.ppt.total === b.ppt.total;
  }
  return true;
}

function formatClock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function HudCardIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M7.5 10h9M7.5 14h5.5" />
    </svg>
  );
}

function SwapDisplaysIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M16 3l4 4-4 4" />
      <path d="M20 7H4" />
      <path d="M8 21l-4-4 4-4" />
      <path d="M4 17h16" />
    </svg>
  );
}

const INITIAL_LIVE: LiveState = {
  ppt: { kind: 'none' },
  mode: 'verbatim',
  mini: true,
  stageActive: false,
  stageBlackout: false,
  prompterActive: false,
  activePrompterSurface: 'none',
  sessionDualSurface: null,
  displayTopology: 'single',
  miniTheme: 'dark',
  hud: {
    stealth: true,
    hidden: true,
    userHidden: true,
    recording: false,
    mirrorFused: false,
    screen: { internal: true, get name() { return tr('笔记本屏幕'); } },
  },
};

function MiniController() {
  const language = useUiLocale();
  const [live, setLive] = useState<LiveState>(INITIAL_LIVE);
  const [meeting, setMeeting] = useState<MeetingState | null>(null);
  const [pace, setPace] = useState<PaceState | null>(null);
  const [recordMode, setRecordMode] = useState<'online' | 'offline'>('online');
  const [togglingRec, setTogglingRec] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const cardRef = useRef<HTMLDivElement>(null);
  const lastDefaultModeRef = useRef<'online' | 'offline' | null>(null);
  const isRecordingRef = useRef(false);
  const lastReportedHeightRef = useRef<number>(-1);
  const dragMoveRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (dragMoveRafRef.current !== null) {
        window.cancelAnimationFrame(dragMoveRafRef.current);
        dragMoveRafRef.current = null;
      }
    };
  }, []);

  const reportError = (err: unknown) => {
    const msg = String(err instanceof Error ? err.message : err ?? tr('操作失败')).replace(
      /^Error invoking remote method '[^']+': (\w*Error: )?/,
      '',
    );
    setActionError(msg);
  };

  useEffect(() => {
    let disposed = false;
    let livePushed = false;
    let meetingPushed = false;
    let prepPushed = false;
    let pacePushed = false;

    const applyLive = (st: LiveState) => setLive((prev) => (sameMiniLive(prev, st) ? prev : st));
    const applyMeeting = (st: MeetingState) =>
      setMeeting((prev) => (prev && sameMiniRecording(prev.recording, st.recording) ? prev : st));
    const applyDefaultMode = (nextMode?: 'online' | 'offline') => {
      if (!nextMode || nextMode === lastDefaultModeRef.current) return;
      lastDefaultModeRef.current = nextMode;
      if (!isRecordingRef.current) {
        setRecordMode(nextMode);
      }
    };

    api
      .getLiveState?.()
      .then((st) => {
        if (!disposed && !livePushed && st) applyLive(st);
      })
      .catch(() => {});
    api
      .getMeetingState?.()
      .then((st) => {
        if (!disposed && !meetingPushed && st) applyMeeting(st);
      })
      .catch(() => {});
    api
      .getPrepState?.()
      .then((st) => {
        if (!disposed && !prepPushed) {
          applyDefaultMode(st?.settings?.coach?.meetingDefaultMode);
        }
      })
      .catch(() => {});

    api
      .getPaceState?.()
      .then((st) => {
        if (!disposed && !pacePushed && st) setPace(st);
      })
      .catch(() => {});

    const offLive = api.onLiveState?.((st) => {
      livePushed = true;
      applyLive(st);
    });
    const offMeeting = api.onMeetingState?.((st) => {
      meetingPushed = true;
      applyMeeting(st);
    });
    const offPrep = api.onPrepState?.((st) => {
      prepPushed = true;
      applyDefaultMode(st?.settings?.coach?.meetingDefaultMode);
    });
    const offPace = api.onPaceState?.((st) => {
      pacePushed = true;
      setPace(st);
    });

    return () => {
      disposed = true;
      offLive?.();
      offMeeting?.();
      offPrep?.();
      offPace?.();
    };
  }, []);

  const rec = meeting?.recording ?? null;
  const { isRecording, isStartingRec, isPaused, switchDisabled, systemAudioWarning, errorBanner } =
    deriveMiniRecordingView(rec, live.hud.recording, togglingRec, actionError);
  isRecordingRef.current = isRecording;

  // Tick live timer once per second while recording (frozen while paused)
  useEffect(() => {
    if (!rec) return;
    setNowMs(Date.now());
    if (isPaused) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [rec?.meetingId, isPaused, rec?.pausedAt, rec?.pausedTotalMs]);

  // Report exact content height (+8px for #root 4px top/bottom frame buffer) so nothing clips.
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    let resizeRaf: number | null = null;
    const report = () => {
      resizeRaf = null;
      const rect = el.getBoundingClientRect();
      if (rect.height > 0) {
        const nextHeight = Math.ceil(rect.height + 8);
        if (nextHeight !== lastReportedHeightRef.current) {
          lastReportedHeightRef.current = nextHeight;
          api.resizeMini?.(nextHeight);
        }
      }
    };
    const scheduleReport = () => {
      if (resizeRaf !== null) return;
      resizeRaf = window.requestAnimationFrame(report);
    };
    report();
    const observer = new ResizeObserver(scheduleReport);
    observer.observe(el);
    return () => {
      if (resizeRaf !== null) window.cancelAnimationFrame(resizeRaf);
      observer.disconnect();
    };
  }, []);

  const { ppt, hud } = live;
  const mirrorFused = Boolean(hud.mirrorFused);
  const isDualExtended = live.displayTopology === 'dual-extended';
  const stageActive = Boolean(live.stageActive);
  const stageBlackout = Boolean(live.stageBlackout);
  const showDualHudControls = isDualExtended && stageActive && live.sessionDualSurface === 'hud';
  const isDualConsoleTarget = isDualExtended && stageActive && live.sessionDualSurface === 'console';
  const prompterLabel = isDualConsoleTarget ? tr('演讲工作台') : tr('顶部浮窗');
  const prompterOn = !mirrorFused && (live.prompterActive ?? !hud.userHidden);
  const miniTheme: 'dark' | 'light' = live.miniTheme === 'light' ? 'light' : 'dark';

  const toggleCards = () => {
    if (mirrorFused) return;
    const prevUserHidden = hud.userHidden;
    const prevPrompterActive = live.prompterActive;
    const nextHidden = prompterOn;
    setActionError(null);
    setLive((prev) => ({
      ...prev,
      prompterActive: !nextHidden,
      hud: {
        ...prev.hud,
        userHidden: nextHidden,
        hidden: nextHidden || prev.hud.mirrorFused,
      },
    }));
    void api.setHudHidden(nextHidden).catch((err) => {
      setLive((prev) => ({
        ...prev,
        prompterActive: prevPrompterActive,
        hud: {
          ...prev.hud,
          userHidden: prevUserHidden,
          hidden: prevUserHidden || prev.hud.mirrorFused,
        },
      }));
      reportError(err);
    });
  };

  const toggleBlackout = () => {
    const next = !stageBlackout;
    setActionError(null);
    setLive((prev) => ({ ...prev, stageBlackout: next }));
    api.stageSetBlackout?.(next);
  };

  const switchMode = (nextMode: CardMode) => {
    if (live.mode === nextMode) return;
    const prevMode = live.mode;
    setActionError(null);
    setLive((prev) => ({ ...prev, mode: nextMode }));
    void api.setMode(nextMode).catch((err) => {
      setLive((prev) => ({ ...prev, mode: prevMode }));
      reportError(err);
    });
  };

  const toggleRecording = async () => {
    if (togglingRec || isStartingRec) return;
    setActionError(null);
    setTogglingRec(true);
    try {
      if (isRecording) {
        await api.stopMeetingRecording();
      } else {
        await api.startMeetingRecording({ mode: recordMode });
      }
    } catch (err) {
      reportError(err);
    } finally {
      setTogglingRec(false);
    }
  };

  const elapsed = rec ? formatClock(computeMiniElapsedMs(rec, nowMs)) : '00:00';
  const activeModeLabel = (rec?.mode ?? recordMode) === 'online' ? tr('线上双路') : tr('线下麦克风');

  return (
    <div
      ref={cardRef}
      data-theme={miniTheme}
      className={`mini-card ${!hud.stealth ? 'mini-card--exposed' : ''}`}
    >
      {/* Minimal Draggable Header */}
      <header
        className={`mini-head ${showDualHudControls ? 'mini-head--dense' : ''}`}
        title={tr('按住拖动小窗位置')}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          api.dragMini('start');
        }}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          if (dragMoveRafRef.current !== null) return;
          dragMoveRafRef.current = window.requestAnimationFrame(() => {
            dragMoveRafRef.current = null;
            api.dragMini('move');
          });
        }}
        onPointerUp={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          e.currentTarget.releasePointerCapture(e.pointerId);
          if (dragMoveRafRef.current !== null) {
            window.cancelAnimationFrame(dragMoveRafRef.current);
            dragMoveRafRef.current = null;
          }
          api.dragMini('end');
        }}
        onPointerCancel={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
            if (dragMoveRafRef.current !== null) {
              window.cancelAnimationFrame(dragMoveRafRef.current);
              dragMoveRafRef.current = null;
            }
            api.dragMini('end');
          }
        }}
      >
        <div className="mini-head__left">
          {ppt.kind === 'show' ? (
            <span className="mini-stage" title={tr('正在放映 · {0}', ppt.name)}>
              <i className="mini-dot mini-dot--show" aria-hidden="true" />
              <b>P{ppt.slide}</b>
              <span className="mini-stage__total">/ {ppt.total}</span>
            </span>
          ) : ppt.kind === 'edit' ? (
            <span className="mini-stage" title={ppt.name}>
              <b>P{ppt.slide}</b>
              <span className="mini-stage__total">/ {ppt.total}</span>
            </span>
          ) : (
            <span className="mini-stage mini-stage--idle">{tr('放映小窗')}</span>
          )}
          {!hud.stealth && (
            <span className="mini-exposed" title={tr('当前未隐身，录屏与共享屏幕会拍到')}>
              {tr('未隐身')}
            </span>
          )}
        </div>

        <div className="mini-head__actions">
          {live.stageActive && (
            <button
              type="button"
              className={`mini-head-btn ${stageBlackout ? 'is-warn' : ''}`}
              aria-pressed={stageBlackout}
              title={stageBlackout ? tr('恢复观众大屏 (B)') : tr('观众大屏黑屏 (B)')}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={toggleBlackout}
            >
              <span>{tr('黑屏')}</span>
            </button>
          )}
          {showDualHudControls && (
            <>
              <button
                type="button"
                className="mini-head-btn mini-head-btn--icon"
                title={tr('互换主副屏')}
                aria-label={tr('换屏')}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => void api.presenterSwapDisplays().catch(reportError)}
              >
                <SwapDisplaysIcon />
              </button>
              <button
                type="button"
                className="mini-head-btn"
                title={tr('切换回双屏演讲工作台')}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => void api.presenterSetPreferHud(false).catch(reportError)}
              >
                <span>{tr('工作台')}</span>
              </button>
            </>
          )}
          {live.stageActive && (
            <button
              type="button"
              className="mini-stop-stage"
              title={tr('结束放映 (Esc)')}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => api.closeStage()}
              aria-label={tr('结束放映')}
            >
              <RiStopFill size={9} />
              <span>{tr('结束')}</span>
            </button>
          )}
          <button
            type="button"
            className="mini-expand"
            title={tr('展开主窗口')}
            aria-label={tr('展开主窗口')}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => void api.expandFromMini().catch(reportError)}
          >
            <RiExpandDiagonalLine size={11} />
            <span>{tr('展开')}</span>
          </button>
        </div>
      </header>

      {mirrorFused && (
        <div className="mini-banner" role="status">
          <RiErrorWarningLine size={13} />
          <span>{tr('屏幕镜像中，为防泄露已暂停提词')}</span>
        </div>
      )}

      {/* Clean Divider-Separated Control Rows */}
      <div className="mini-list">
        {/* Row 1: 顶部浮窗 / 演讲工作台 */}
        <section className={`mini-row ${prompterOn ? 'is-on' : ''}`} aria-label={tr('{0}控制', prompterLabel)}>
          <div className="mini-row__left">
            <span className="mini-row__icon" aria-hidden="true">
              <HudCardIcon />
            </span>
            <span className="mini-row__title">
              {isDualConsoleTarget && language === 'en' ? tr('工作台') : prompterLabel}
            </span>
          </div>

          <div className="mini-row__right">
            {prompterOn && (
              <div className="mini-seg" role="group" aria-label={tr('切换卡片模式')}>
                {MODES.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={live.mode === m ? 'is-on' : ''}
                    aria-pressed={live.mode === m}
                    onClick={() => switchMode(m)}
                  >
                    {MINI_MODE_LABELS[m]}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              role="switch"
              aria-checked={prompterOn}
              aria-label={prompterLabel}
              disabled={mirrorFused}
              className={`mini-switch ${prompterOn ? 'is-on' : ''}`}
              onClick={toggleCards}
            >
              <span className="mini-switch__thumb" />
            </button>
          </div>
        </section>

        {/* Row 2: 会议录音 */}
        <section
          className={`mini-row mini-row--rec ${isRecording ? 'is-on' : ''} ${isPaused ? 'is-paused' : ''}`}
          aria-label={tr('会议录音控制')}
        >
          <div className="mini-row__left">
            <span className="mini-row__icon" aria-hidden="true">
              <RiVoiceprintLine size={14} />
            </span>
            <span className="mini-row__title">{tr('会议录音')}</span>
          </div>

          <div className="mini-row__right">
            {isStartingRec ? (
              <span className="mini-status mini-status--starting">
                <i className="mini-dot mini-dot--starting" aria-hidden="true" />
                {tr('接入中…')}
              </span>
            ) : isRecording && isPaused ? (
              <span className="mini-status mini-status--paused" title={tr('已暂停 · {0}', activeModeLabel)}>
                <i className="mini-dot mini-dot--paused" aria-hidden="true" />
                {tr('已暂停 {0}', elapsed)}
              </span>
            ) : isRecording ? (
              <span className="mini-status mini-status--live" title={tr('录制中 · {0}', activeModeLabel)}>
                <i className="mini-dot mini-dot--live" aria-hidden="true" />
                {elapsed}
              </span>
            ) : (
              <div className="mini-seg" role="group" aria-label={tr('切换录制模式')}>
                <button
                  type="button"
                  className={recordMode === 'online' ? 'is-on' : ''}
                  aria-pressed={recordMode === 'online'}
                  onClick={() => setRecordMode('online')}
                >
                  {tr('线上')}
                </button>
                <button
                  type="button"
                  className={recordMode === 'offline' ? 'is-on' : ''}
                  aria-pressed={recordMode === 'offline'}
                  onClick={() => setRecordMode('offline')}
                >
                  {tr('线下')}
                </button>
              </div>
            )}
            <button
              type="button"
              role="switch"
              aria-checked={isRecording}
              aria-label={tr('会议录音')}
              disabled={switchDisabled}
              className={`mini-switch mini-switch--rec ${isRecording ? 'is-on' : ''}`}
              onClick={() => void toggleRecording()}
            >
              <span className="mini-switch__thumb" />
            </button>
          </div>
        </section>

        {/* Row 3 (conditional): 进入答辩计时 */}
        {pace && pace.qaSec > 0 && (ppt.kind === 'show' || pace.phase !== 'off') && (
          <section className={`mini-row ${pace.segment === 'qa' ? 'is-on' : ''}`} aria-label={tr('答辩倒计时控制')}>
            <div className="mini-row__left">
              <span className="mini-row__title">
                {pace.segment === 'qa' ? tr('答辩计时中') : tr('答辩倒计时')}
              </span>
            </div>
            <div className="mini-row__right">
              {pace.segment === 'qa' ? (
                <span className="mini-status mini-status--live">
                  {formatClock(Math.max(0, pace.remainingSec) * 1000)}
                </span>
              ) : (
                <button
                  type="button"
                  className="mini-expand"
                  title={tr('切换到答辩环节倒计时')}
                  onClick={() => void api.advancePace?.().catch(reportError)}
                >
                  <span>{tr('进入答辩')}</span>
                </button>
              )}
            </div>
          </section>
        )}
      </div>

      {systemAudioWarning && (
        <div className="mini-banner" role="status" title={systemAudioWarning}>
          <RiErrorWarningLine size={12} />
          <span>{systemAudioWarning}</span>
        </div>
      )}

      {errorBanner && (
        <div className="mini-error" role="alert" title={errorBanner}>
          <RiErrorWarningLine size={12} />
          <span>{errorBanner}</span>
        </div>
      )}
    </div>
  );
}

function MiniRoot() {
  useUiLocale();
  return (
    <ErrorBoundary compact label={tr('放映小窗')}>
      <MiniController />
    </ErrorBoundary>
  );
}

const miniRootEl = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (miniRootEl) {
  void initUiLocale()
    .catch(() => {})
    .then(() => {
      createRoot(miniRootEl).render(<MiniRoot />);
    });
}
