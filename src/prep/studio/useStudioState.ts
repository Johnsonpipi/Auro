import { tr } from '../../../electron/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { displayPlaybook, displayStyle } from '../../../electron/studio-locale';
import { useUiLocale } from '../../shared/useUiLocale';
import type {
  StudioChatChannel,
  StudioChatMessage,
  StudioProgress,
  StudioState,
} from '../../../electron/types';
import { api } from '../../api';

function progressEqual(a: StudioProgress | null | undefined, b: StudioProgress | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.stage === b.stage && a.label === b.label && a.done === b.done && a.total === b.total;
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

    const applyTurn = (payload: TurnPayload) => {
      setState((prev) => {
        if (!prev) return prev;
        if (payload.studioId && prev.project?.id !== payload.studioId) return prev;
        const nextChannel = payload.message ? (payload.channel ?? 'deck') : null;
        if (prev.activeTurn === payload.message && prev.activeTurnChannel === nextChannel) return prev;
        return { ...prev, activeTurn: payload.message, activeTurnChannel: nextChannel };
      });
    };

    const offState = api.onStudioState((next) => {
      if (cancelled) return;
      pushedDuringFetch = true;
      // Never allow an older rAF-buffered streaming turn to resurrect activeTurn after settlement or project switch.
      if (
        pendingTurn &&
        (!next.running ||
          next.activeTurn === null ||
          (pendingTurn.studioId && next.project?.id !== pendingTurn.studioId))
      ) {
        cancelPendingTurn();
      }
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
              applyTurn(payload);
              return;
            }
            pendingTurn = payload;
            if (turnRafId === null) {
              turnRafId = requestAnimationFrame(() => {
                turnRafId = null;
                if (cancelled || !pendingTurn) return;
                const latest = pendingTurn;
                pendingTurn = null;
                applyTurn(latest);
              });
            }
          })
        : () => {};

    // Always apply the freshly fetched state on mount/retry unless superseded by a newer fetch or
    // an onStudioState push that arrived after this fetch started.
    void api
      .getStudioState()
      .then((s) => {
        if (cancelled || fetchSeqRef.current !== seq || pushedDuringFetch) return;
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
    () => state?.catalogs.map(item => displayStyle(item, language)),
    [state?.catalogs, language],
  );
  const playbooks = useMemo(
    () => state?.playbooks?.map(item => displayPlaybook(item, language)),
    [state?.playbooks, language],
  );
  const studio = useMemo(
    () => state && catalogs ? { ...state, catalogs, playbooks: playbooks ?? state.playbooks } : state,
    [state, catalogs, playbooks],
  );
  return { studio, error, retry };
}
