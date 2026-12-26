import { autoUpdate, flip, offset, shift, size, useFloating } from '@floating-ui/react-dom';
import { memo, useCallback, useLayoutEffect } from 'react';
import './templates.css';

export interface SlashCommandItem {
  id: string;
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
  if (!q) return commands;
  return commands.filter((cmd) => {
    const cmdRaw = cmd.command.replace(/^\//, '').toLowerCase();
    if (cmdRaw.startsWith(q) || cmdRaw.includes(q)) return true;
    if (cmd.aliases?.some((a) => a.replace(/^\//, '').toLowerCase().includes(q))) return true;
    if (cmd.description.toLowerCase().includes(q)) return true;
    return false;
  });
}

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
  const { refs, floatingStyles, isPositioned } = useFloating({
    placement: placement === 'top' ? 'top-start' : 'bottom-start',
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset({ mainAxis: 6, crossAxis: 8 }),
      flip({ padding: 8, crossAxis: false }),
      shift({ padding: 8 }),
      size({
        padding: 8,
        apply({ elements, availableHeight }) {
          elements.floating.style.maxHeight = `${Math.max(0, availableHeight)}px`;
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
    const bottom = active.offsetTop + active.offsetHeight;
    if (active.offsetTop < list.scrollTop) list.scrollTop = active.offsetTop;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [refs, isPositioned, activeIndex, items]);

  if (items.length === 0) return null;
  return (
    <div
      ref={setMenu}
      className="studio-slash-menu"
      style={{ ...floatingStyles, visibility: isPositioned ? 'visible' : 'hidden' }}
      role="listbox"
      aria-label="斜杠命令"
    >
      {items.map((item, idx) => {
        const active = idx === activeIndex;
        return (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={active}
            className={`studio-slash-item ${active ? 'is-active' : ''}`}
            onMouseEnter={() => onHover(idx)}
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(item);
            }}
          >
            <code className="studio-slash-item__cmd">{item.command}</code>
            <span className="studio-slash-item__desc">{item.description}</span>
          </button>
        );
      })}
    </div>
  );
});
