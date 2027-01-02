import { tr } from '../../../electron/i18n';
import { RiCloseLine, RiLayoutGridLine, RiListUnordered, RiSearchLine } from '@remixicon/react';
import { Tooltip } from 'antd';
import { useEffect, useRef, type ReactNode } from 'react';
import { hasBlockingOverlayOpen } from '../../shared/overlayGuard';

interface SegmentedTabsProps<T extends string> {
  label: string;
  items: { value: T; label: string; icon?: ReactNode; count?: number }[];
  value: T;
  onChange: (value: T, source: 'click' | 'keyboard') => void;
  disabled?: boolean;
  idPrefix?: string;
  className?: string;
}

export function SegmentedTabs<T extends string>({
  label, items, value, onChange, disabled, idPrefix, className,
}: SegmentedTabsProps<T>) {
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div className={className ? `overview-segments ${className}` : 'overview-segments'} role="tablist" aria-label={label}>
      {items.map((item, index) => (
        <button
          key={item.value}
          ref={(el) => { tabs.current[index] = el; }}
          type="button"
          role="tab"
          id={idPrefix && `${idPrefix}-tab-${item.value}`}
          aria-controls={idPrefix && `${idPrefix}-tabpanel-${item.value}`}
          aria-selected={value === item.value}
          tabIndex={value === item.value ? 0 : -1}
          disabled={disabled}
          onClick={() => {
            tabs.current[index]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            onChange(item.value, 'click');
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            let next: number;
            switch (e.key) {
              case 'ArrowLeft': next = (index + items.length - 1) % items.length; break;
              case 'ArrowRight': next = (index + 1) % items.length; break;
              case 'Home': next = 0; break;
              case 'End': next = items.length - 1; break;
              default: return;
            }
            e.preventDefault();
            tabs.current[next]?.focus();
            tabs.current[next]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            onChange(items[next].value, 'keyboard');
          }}
        >
          {item.icon}
          {item.label}
          {item.count !== undefined && <span className="overview-segments__count">{item.count}</span>}
        </button>
      ))}
    </div>
  );
}

type ViewMode = 'grid' | 'list';

export function ViewToggle({
  value,
  onChange,
  className,
}: {
  value: ViewMode;
  onChange: (mode: ViewMode) => void;
  className?: string;
}) {
  return (
    <div
      className={className ? `overview-segments overview-view ${className}` : 'overview-segments overview-view'}
      role="group"
      aria-label={tr('视图切换')}
    >
      <Tooltip title={tr('卡片视图')}>
        <button type="button" aria-label={tr('卡片视图')} aria-pressed={value === 'grid'} onClick={() => onChange('grid')}>
          <RiLayoutGridLine size={15} />
        </button>
      </Tooltip>
      <Tooltip title={tr('列表视图')}>
        <button type="button" aria-label={tr('列表视图')} aria-pressed={value === 'list'} onClick={() => onChange('list')}>
          <RiListUnordered size={15} />
        </button>
      </Tooltip>
    </div>
  );
}

interface OverviewSearchProps {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (query: string) => void;
  shortcut?: boolean;
  className?: string;
}

export function OverviewSearch({
  label,
  placeholder,
  value,
  onChange,
  shortcut = true,
  className,
}: OverviewSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!shortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.target instanceof HTMLElement && (e.target.matches('input, textarea') || e.target.isContentEditable)) return;
      if (hasBlockingOverlayOpen()) return;
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shortcut]);

  return (
    <div className={className ? `overview-search ${className}` : 'overview-search'}>
      <RiSearchLine size={15} aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        aria-label={label}
        placeholder={placeholder ?? `${label}…`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (value) onChange('');
          else e.currentTarget.blur();
        }}
      />
      {value ? (
        <button
          type="button"
          aria-label={tr('清空搜索')}
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
        >
          <RiCloseLine size={14} />
        </button>
      ) : shortcut && <kbd aria-hidden="true">/</kbd>}
    </div>
  );
}
