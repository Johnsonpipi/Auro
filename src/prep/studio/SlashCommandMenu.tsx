import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import { autoUpdate, flip, offset, size, useFloating } from '@floating-ui/react-dom';
import { RiFilePpt2Line } from '@remixicon/react';
import { memo, useCallback, useLayoutEffect } from 'react';
import './slash-menu.css';

export interface SlashCommandItem {
  id: string;
  icon?: 'ppt';
  command: string; // e.g. "/template"
  aliases?: string[]; // e.g. ["/模板", "/tpl"]
  description: string; // crisp single-line label
}

/**
 * Extracts active slash-command filter query when the user is typing a leading `/...` token
 * (before any whitespace or newline). Returns `null` when the palette should stay hidden.
 */
export function extractSlashQuery(input: string): string | null {
  if (!input.startsWith('/')) return null;
  if (/[\s\n]/.test(input)) return null;
  return input.slice(1).toLowerCase();
}

export function filterSlashCommands(
  input: string,
  commands: SlashCommandItem[],
): SlashCommandItem[] {
  const q = extractSlashQuery(input);
  if (q === null) return [];
  if (!q) return [...commands];
  return commands.filter((cmd) => {
    const cmdRaw = cmd.command.replace(/^\//, '').toLowerCase();
    if (cmdRaw.startsWith(q) || cmdRaw.includes(q)) return true;
    if (cmd.aliases?.some((a) => a.replace(/^\//, '').toLowerCase().includes(q))) return true;
    if (cmd.description.toLowerCase().includes(q)) return true;
    return false;
  });
}

const MAX_MENU_HEIGHT = 276;

export const SlashCommandMenu = memo(function SlashCommandMenu({
  items,
  activeIndex,
  placement = 'top',
  onHover,
  onSelect,
}: {
  items: SlashCommandItem[];
  activeIndex: number;
  placement?: 'top' | 'bottom';
  onHover(index: number): void;
  onSelect(item: SlashCommandItem): void;
}) {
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
          elements.floating.style.maxHeight = `${Math.max(0, Math.min(availableHeight, MAX_MENU_HEIGHT))}px`;
        },
      }),
    ],
  });
  // Both editors mount the list directly inside the composer card.
  const setMenu = useCallback((node: HTMLDivElement | null) => {
    refs.setReference(node?.parentElement ?? null);
    refs.setFloating(node);
  }, [refs]);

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
  const showIcons = items.some(item => item.icon);
  return (
    <div
      ref={setMenu}
      className="studio-slash-menu"
      style={{ ...floatingStyles, visibility: isPositioned ? 'visible' : 'hidden' }}
      role="listbox"
      aria-label={tr('斜杠命令')}
    >
      {items.map((item, idx) => {
        const active = idx === activeIndex;
        return (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={active}
            title={item.command + ' · ' + item.description}
            className={`studio-slash-item ${active ? 'is-active' : ''}`}
            onMouseEnter={() => onHover(idx)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelect(item)}
          >
            {showIcons && (
              <span className="studio-slash-item__icon" aria-hidden="true">
                {item.icon === 'ppt' && <RiFilePpt2Line size={16} />}
              </span>
            )}
            <code className="studio-slash-item__cmd">{item.command}</code>
            <span className="studio-slash-item__desc">{item.description}</span>
          </button>
        );
      })}
    </div>
  );
});
