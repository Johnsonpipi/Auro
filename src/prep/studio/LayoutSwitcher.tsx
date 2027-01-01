// Compact 2-column layout switcher grid + floating popover for Auro Studio.
import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import { memo, useMemo, useState } from 'react';
import type { LayoutMeta, StyleCatalog } from '../../../electron/types';
import { layoutSummary } from './layoutNames';

const autoLayoutDescription = () => tr('按本页真实要点自由编排组件，不套固定模板');

export const LayoutSwitcherGrid = memo(function LayoutSwitcherGrid({
  catalog,
  currentLayoutId,
  busy,
  includeAuto = false,
  showCaption = true,
  className,
  onPick,
}: {
  catalog?: StyleCatalog;
  currentLayoutId: string;
  busy: boolean;
  includeAuto?: boolean;
  showCaption?: boolean;
  className?: string;
  onPick(layoutId: string): void;
}) {
  useUiLocale();
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const layouts: LayoutMeta[] = catalog?.layouts ?? [];
  const isAuto = currentLayoutId === 'auto' || currentLayoutId === 'custom';

  const summaryById = useMemo(() => {
    const map = new Map<string, string>();
    for (const l of layouts) {
      map.set(l.id, layoutSummary(l));
    }
    return map;
  }, [layouts]);

  const captionText = useMemo(() => {
    const targetId = hoveredId ?? (isAuto ? 'auto' : currentLayoutId);
    if (targetId === 'auto') return autoLayoutDescription();
    const desc = summaryById.get(targetId);
    if (desc) return desc;
    return tr('点击切换版式，AI 自动重排本页文案');
  }, [uiLocale(), hoveredId, isAuto, currentLayoutId, summaryById]);

  return (
    <div className={`studio-layout-switcher ${className ?? ''}`}>
      <div className={`studio-layout-grid ${busy ? 'is-busy' : ''}`} role="group" aria-label={tr('选择版式')}>
        {includeAuto && (
          <button
            type="button"
            disabled={busy}
            aria-pressed={isAuto}
            title={tr('随内容自适应 — {0}', autoLayoutDescription())}
            className={`studio-layout-tile studio-layout-tile--full ${
              isAuto ? 'is-current is-retriggerable' : ''
            }`}
            onMouseEnter={() => setHoveredId('auto')}
            onMouseLeave={() => setHoveredId((cur) => (cur === 'auto' ? null : cur))}
            onFocus={() => setHoveredId('auto')}
            onBlur={() => setHoveredId((cur) => (cur === 'auto' ? null : cur))}
            onClick={() => onPick('auto')}
          >
            <span className="studio-layout-tile__name">{tr('随内容自适应')}</span>
            {isAuto && <span className="studio-layout-tile__hint">{tr('重新编排')}</span>}
          </button>
        )}
        {layouts.map((l) => {
          const isCurrent = l.id === currentLayoutId;
          const desc = summaryById.get(l.id) ?? '';
          return (
            <button
              key={l.id}
              type="button"
              disabled={busy || isCurrent}
              aria-pressed={isCurrent}
              title={desc ? `${l.name} — ${desc}` : l.name}
              className={`studio-layout-tile ${isCurrent ? 'is-current' : ''}`}
              onMouseEnter={() => setHoveredId(l.id)}
              onMouseLeave={() => setHoveredId((cur) => (cur === l.id ? null : cur))}
              onFocus={() => setHoveredId(l.id)}
              onBlur={() => setHoveredId((cur) => (cur === l.id ? null : cur))}
              onClick={() => onPick(l.id)}
            >
              <span className="studio-layout-tile__name">{l.name}</span>
            </button>
          );
        })}
      </div>
      {showCaption && (
        <div className="studio-layout-caption" title={captionText}>
          {captionText}
        </div>
      )}
    </div>
  );
});

export function LayoutSwitcherPopover({
  catalog,
  currentLayoutId,
  busy,
  onPick,
}: {
  catalog?: StyleCatalog;
  currentLayoutId: string;
  busy: boolean;
  onPick(layoutId: string): void;
}) {
  return (
    <div className="studio-popover studio-layout-popover">
      <div className="studio-layout-popover__head">
        <strong>{tr('切换版式')}</strong>
        <span>{tr('AI 自动重排文案')}</span>
      </div>
      <LayoutSwitcherGrid
        catalog={catalog}
        currentLayoutId={currentLayoutId}
        busy={busy}
        includeAuto
        showCaption
        className="studio-layout-switcher--popover"
        onPick={onPick}
      />
    </div>
  );
}
