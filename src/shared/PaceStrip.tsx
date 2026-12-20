import type { PaceHint } from '../../electron/types';
import { RiTimerLine } from './icons';

const LABELS: Record<PaceHint['kind'], string> = { pace: '节奏', overrun: '这页', milestone: '时间', trim: '取舍', brief: '带过', wrap: '收尾' };

// A line under the card for what the clock has to say; shown with or without the live coach.
export function PaceStrip({ hint }: { hint: PaceHint }) {
  return (
    <div className={`hud-coach hud-pace hud-pace--${hint.kind} ${hint.urgent ? 'is-urgent' : ''}`}>
      <div className="hud-coach__hint">
        <span className="hud-coach__label">
          <RiTimerLine size="1em" />
          {LABELS[hint.kind]}
        </span>
        <span className="hud-coach__text">{hint.text}</span>
      </div>
    </div>
  );
}
