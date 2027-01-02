import { tr } from '../../../electron/i18n';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { displayPlaybook, displayStyle } from '../../../electron/studio-locale';
import { useUiLocale } from '../../shared/useUiLocale';
import type {
  StudioChatChannel,
  StudioChatMessage,
  StudioProgress,
  StudioState,
} from '../../../electron/types';
import { api, fetchStudioStateShared, invalidateStudioStateCache } from '../../api';

function progressEqual(a: StudioProgress | null | undefined, b: StudioProgress | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.stage === b.stage && a.label === b.label && a.done === b.done && a.total === b.total;
}

function hasPendingAskStep(msg: StudioChatMessage | null | undefined): boolean {
  if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.steps)) return false;
  return msg.steps.some((s) => s.kind === 'ask' && !s.answered && !s.skipped);
}

export interface StudioLiveTurnSnapshot {
  studioId: string | null;
  message: StudioChatMessage | null;
  channel: StudioChatChannel | null;
}

// External micro-store for high-frequency streaming `activeTurn` updates so intermediate text/step
// deltas only re-render leaf streaming subscribers instead of the entire 6,979-line StudioWorkspace.
let liveTurnSnapshot: StudioLiveTurnSnapshot = { studioId: null, message: null, channel: null };
const liveTurnListeners = new Set<() => void>();

function publishLiveTurn(next: StudioLiveTurnSnapshot): void {
  if (
    liveTurnSnapshot.studioId === next.studioId &&
    liveTurnSnapshot.message === next.message &&
    liveTurnSnapshot.channel === next.channel
  ) {
    return;
  }
  liveTurnSnapshot = next;
  for (const listener of liveTurnListeners) listener();
}

function subscribeLiveTurn(listener: () => void): () => void {
  liveTurnListeners.add(listener);
  return () => liveTurnListeners.delete(listener);
}

function getLiveTurnSnapshot(): StudioLiveTurnSnapshot {
  return liveTurnSnapshot;
}

const NOOP_SUBSCRIBE = () => () => {};
const NULL_SNAPSHOT = (): StudioLiveTurnSnapshot | null => null;

export function useStudioActiveTurn(
  projectId: string | undefined,
  fallbackMessage: StudioChatMessage | null | undefined,
  fallbackChannel: StudioChatChannel | null | undefined,
  enabled = true,
): { activeTurn: StudioChatMessage | null; activeTurnChannel: StudioChatChannel | null } {
  const snap = useSyncExternalStore(
    enabled ? subscribeLiveTurn : NOOP_SUBSCRIBE,
    enabled ? getLiveTurnSnapshot : NULL_SNAPSHOT,
  );
  if (enabled && projectId && snap && snap.studioId === projectId) {
    return { activeTurn: snap.message, activeTurnChannel: snap.channel };
  }
  return { activeTurn: fallbackMessage ?? null, activeTurnChannel: fallbackChannel ?? null };
}

export interface StudioStateResult {
  studio: StudioState | null;
  error: string | null;
  retry(): void;
}

// The Studio's state, subscribed only while the Studio page is mounted. Progress ticks arrive on
// their own light channel and are merged in; the full state follows at a slower pace.
export function useStudioState(): StudioStateResult {
  const [state, setState] = useState<StudioState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const fetchSeqRef = useRef(0);
  const stateProjectIdRef = useRef<string | null>(null);
  stateProjectIdRef.current = state?.project?.id ?? null;

  const retry = useCallback(() => {
    setError(null);
    setRetrySeq((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let pushedDuringFetch = false;
    const seq = ++fetchSeqRef.current;

    type TurnPayload = {
      studioId?: string;
      message: StudioChatMessage | null;
      channel?: StudioChatChannel;
    };
    let pendingTurn: TurnPayload | null = null;
    let turnRafId: number | null = null;

    const cancelPendingTurn = () => {
      pendingTurn = null;
      if (turnRafId !== null) {
        cancelAnimationFrame(turnRafId);
        turnRafId = null;
      }
    };

    const applyTurn = (payload: TurnPayload, isTerminal: boolean) => {
      const targetStudioId = payload.studioId ?? stateProjectIdRef.current;
      const nextChannel = payload.message ? (payload.channel ?? 'deck') : null;
      if (!payload.studioId || stateProjectIdRef.current === payload.studioId) {
        publishLiveTurn({
          studioId: targetStudioId,
          message: payload.message,
          channel: nextChannel,
        });
      }
      setState((prev) => {
        if (!prev) return prev;
        if (payload.studioId && prev.project?.id !== payload.studioId) return prev;
        const prevTurn = prev.activeTurn;
        const nextTurn = payload.message;
        if (prevTurn === nextTurn && prev.activeTurnChannel === nextChannel) return prev;
        // Skip re-rendering the entire StudioWorkspace on intermediate streaming deltas when
        // turn identity, channel, kind, and interactive-ask state are unchanged; leaf subscribers
        // already received the fresh message via publishLiveTurn().
        if (
          !isTerminal &&
          prevTurn &&
          nextTurn &&
          prevTurn.id === nextTurn.id &&
          prev.activeTurnChannel === nextChannel &&
          prevTurn.streaming === nextTurn.streaming &&
          prevTurn.kind === nextTurn.kind &&
          prevTurn.startedAt === nextTurn.startedAt &&
          hasPendingAskStep(prevTurn) === hasPendingAskStep(nextTurn)
        ) {
          return prev;
        }
        return { ...prev, activeTurn: nextTurn, activeTurnChannel: nextChannel };
      });
    };

    const offState = api.onStudioState((next) => {
      if (cancelled) return;
      pushedDuringFetch = true;
      invalidateStudioStateCache();
      // Never allow an older rAF-buffered streaming turn to resurrect activeTurn after settlement or project switch.
      if (
        pendingTurn &&
        (!next.running ||
          next.activeTurn === null ||
          (pendingTurn.studioId && next.project?.id !== pendingTurn.studioId))
      ) {
        cancelPendingTurn();
      }
      publishLiveTurn({
        studioId: next.project?.id ?? null,
        message: next.activeTurn ?? null,
        channel: next.activeTurn ? (next.activeTurnChannel ?? 'deck') : null,
      });
      setError(null);
      setState(next);
    });
    const offProgress = api.onStudioProgress((p) => {
      if (cancelled) return;
      const progressStudioId = (p as { studioId?: string }).studioId;
      if (!p.running && pendingTurn && (!progressStudioId || pendingTurn.studioId === progressStudioId)) {
        cancelPendingTurn();
      }
      setState((prev) => {
        if (!prev) return prev;
        if (progressStudioId && prev.project?.id && prev.project.id !== progressStudioId) {
          return prev;
        }
        return prev.running !== p.running || !progressEqual(prev.progress, p.progress)
          ? { ...prev, running: p.running, progress: p.progress }
          : prev;
      });
    });
    const offAgentTurn =
      typeof api.onStudioAgentTurn === 'function'
        ? api.onStudioAgentTurn((payload) => {
            if (cancelled) return;
            const isTerminal =
              !payload.message ||
              !payload.message.streaming ||
              (payload.message.runStatus !== undefined && payload.message.runStatus !== 'running');
            if (isTerminal) {
              cancelPendingTurn();
              applyTurn(payload, true);
              return;
            }
            pendingTurn = payload;
            if (turnRafId === null) {
              turnRafId = requestAnimationFrame(() => {
                turnRafId = null;
                if (cancelled || !pendingTurn) return;
                const latest = pendingTurn;
                pendingTurn = null;
                applyTurn(latest, false);
              });
            }
          })
        : () => {};

    // Always apply the freshly fetched state on mount/retry unless superseded by a newer fetch or
    // an onStudioState push that arrived after this fetch started.
    void fetchStudioStateShared({ force: retrySeq > 0 })
      .then((s) => {
        if (cancelled || fetchSeqRef.current !== seq || pushedDuringFetch) return;
        publishLiveTurn({
          studioId: s.project?.id ?? null,
          message: s.activeTurn ?? null,
          channel: s.activeTurn ? (s.activeTurnChannel ?? 'deck') : null,
        });
        setError(null);
        setState(s);
      })
      .catch((err) => {
        if (cancelled || fetchSeqRef.current !== seq) return;
        const msg = err instanceof Error ? err.message : String(err ?? tr('加载 PPT 创作坊失败'));
        setError(msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      });

    return () => {
      cancelled = true;
      cancelPendingTurn();
      offState();
      offProgress();
      offAgentTurn();
    };
  }, [retrySeq]);

  const language = useUiLocale();
  const catalogs = useMemo(
    () => state?.catalogs.map((item) => displayStyle(item, language)),
    [state?.catalogs, language],
  );
  const playbooks = useMemo(
    () => state?.playbooks?.map((item) => displayPlaybook(item, language)),
    [state?.playbooks, language],
  );
  const studio = useMemo(
    () => (state && catalogs ? { ...state, catalogs, playbooks: playbooks ?? state.playbooks } : state),
    [state, catalogs, playbooks],
  );
  return { studio, error, retry };
}
