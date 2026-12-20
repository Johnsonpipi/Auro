import { memo } from 'react';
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
  if (items.length === 0) return null;
  return (
    <div
      className={`studio-slash-menu studio-slash-menu--${placement}`}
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
