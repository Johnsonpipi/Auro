import { tr } from '../../electron/i18n';
import type { PaceHint } from '../../electron/types';
import { RiTimerLine } from './icons';

const LABELS: Record<PaceHint['kind'], string> = { get pace() { return tr('节奏'); }, get overrun() { return tr('这页'); }, get milestone() { return tr('时间'); }, get trim() { return tr('取舍'); }, get brief() { return tr('带过'); }, get wrap() { return tr('收尾'); } };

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
