import { memo, useEffect, useState } from 'react';
import { formatClock } from './agentTimeline';

export interface ElapsedClockProps {
  startedAtMs: number | null;
  active: boolean;
  className?: string;
  as?: 'em' | 'span';
  'data-tool-live-elapsed'?: boolean;
}

/**
 * Isolated 1s tabular-nums elapsed clock leaf so live timers never trigger
 * re-renders of parent StudioWorkspace or AgentTurnView trees.
 */
export const ElapsedClock = memo(function ElapsedClock({
  startedAtMs,
  active,
  className,
  as = 'em',
  'data-tool-live-elapsed': dataToolLiveElapsed,
}: ElapsedClockProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!active || startedAtMs === null) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, startedAtMs]);

  if (!active || startedAtMs === null) return null;
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const text = formatClock(elapsedSec);
  const dataProp = dataToolLiveElapsed ? { 'data-tool-live-elapsed': '' } : undefined;

  if (as === 'span') {
    return (
      <span className={className} {...dataProp}>
        {text}
      </span>
    );
  }
  return (
    <em className={className} {...dataProp}>
      {text}
    </em>
  );
});
