import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import { autoUpdate, flip, offset, size, useFloating } from '@floating-ui/react-dom';
import { RiImageLine } from '@remixicon/react';
import { memo, useCallback, useLayoutEffect } from 'react';
import type { AssetSummary } from '../../../electron/types';
import {
  ASSET_KIND_META,
  describeAssetScope,
  formatAssetDimensions,
  resolveSafeAssetUrl,
} from './assetUrl';
import './assets.css';

const MAX_MENTION_MENU_HEIGHT = 276;

export interface AssetMentionMenuProps {
  items: AssetSummary[];
  activeIndex: number;
  placement?: 'top' | 'bottom';
  wikiNameMap?: ReadonlyMap<string, string>;
  onHover(index: number): void;
  onSelect(asset: AssetSummary): void;
}

export const AssetMentionMenu = memo(function AssetMentionMenu({
  items,
  activeIndex,
  placement = 'top',
  wikiNameMap,
  onHover,
  onSelect,
}: AssetMentionMenuProps) {
  useUiLocale();
  const { refs, floatingStyles, isPositioned } = useFloating({
    placement: placement === 'top' ? 'top-start' : 'bottom-start',
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 8, crossAxis: false }),
      size({
        padding: 8,
        apply({ elements, rects, availableHeight }) {
          elements.floating.style.width = `${rects.reference.width}px`;
          elements.floating.style.maxHeight = `${Math.max(0, Math.min(availableHeight, MAX_MENTION_MENU_HEIGHT))}px`;
        },
      }),
    ],
  });

  // Mount directly inside the composer card (1:1 parity with SlashCommandMenu)
  const setMenu = useCallback(
    (node: HTMLDivElement | null) => {
      refs.setReference(node?.parentElement ?? null);
      refs.setFloating(node);
    },
    [refs],
  );

  useLayoutEffect(() => {
    const list = refs.floating.current;
    const active = list?.children[activeIndex] as HTMLElement | undefined;
    if (!isPositioned || !list || !active) return;
    const style = getComputedStyle(list);
    const padTop = parseFloat(style.paddingTop) || 0;
    const padBottom = parseFloat(style.paddingBottom) || 0;
    const top = active.offsetTop - padTop;
    const bottom = active.offsetTop + active.offsetHeight + padBottom;
    if (top < list.scrollTop) list.scrollTop = Math.max(0, top);
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [refs, isPositioned, activeIndex, items]);

  if (items.length === 0) return null;

  return (
    <div
      ref={setMenu}
      className="ast-mention-menu"
      style={{ ...floatingStyles, visibility: isPositioned ? 'visible' : 'hidden' }}
      role="listbox"
      aria-label={tr('提及资源库素材')}
    >
      {items.map((asset, idx) => {
        const active = idx === activeIndex;
        const safeThumb = resolveSafeAssetUrl(asset.thumbUrl || asset.rawUrl);
        const kindLabel = ASSET_KIND_META[asset.kind].shortLabel;
        const scopeLabel = describeAssetScope(asset, wikiNameMap);
        const dims = formatAssetDimensions(asset.width, asset.height);
        const disambig = [scopeLabel, dims || asset.ext.toUpperCase()].filter(Boolean).join(' · ');
        return (
          <button
            key={asset.id}
            type="button"
            role="option"
            aria-selected={active}
            title={`${asset.name} · ${kindLabel} · ${disambig}`}
            className={`ast-mention-item ${active ? 'is-active' : ''}`}
            onMouseEnter={() => onHover(idx)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelect(asset)}
          >
            <span className="ast-mention-item__thumb ast-stage-bg--checker-sm" aria-hidden="true">
              {safeThumb ? (
                <img src={safeThumb} alt="" loading="lazy" decoding="async" />
              ) : (
                <RiImageLine size={13} />
              )}
            </span>
            <span className="ast-mention-item__main">
              <span className="ast-mention-item__name">{asset.name}</span>
              <span className="ast-mention-item__kind">{kindLabel}</span>
              {asset.isBrandDefault && <span className="ast-mention-item__kind">{tr('默认')}</span>}
            </span>
            <span className="ast-mention-item__meta">{disambig}</span>
          </button>
        );
      })}
    </div>
  );
});
