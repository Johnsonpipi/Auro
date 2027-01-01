import { tr, uiLocale } from '../../../electron/i18n';
import { useEffect, useMemo, useState, type KeyboardEvent, type RefObject } from 'react';
import type { DeckPlaybookCatalogItem, DeckPlaybookId } from '../../../electron/types';
import type { InlineAttachmentEditorHandle } from './InlineAttachmentEditor';
import { filterSlashCommands, SlashCommandMenu, type SlashCommandItem } from './SlashCommandMenu';
import { playbookCommands, playbookQuery, readPlaybookCommand } from './playbookCommands';

interface DeckSlashOptions {
  editorRef: RefObject<InlineAttachmentEditorHandle | null>;
  text: string;
  disabled: boolean;
  playbooks?: DeckPlaybookCatalogItem[];
  selectedId?: DeckPlaybookId | null;
  onSelect(id: DeckPlaybookId | null, body: string): void;
  actions?: SlashCommandItem[];
  placement?: 'top' | 'bottom';
  onAction?(id: string): void;
}

export function useDeckSlash({
  editorRef, text, disabled, playbooks, selectedId, onSelect, actions, onAction, placement,
}: DeckSlashOptions) {
  const [dismissed, setDismissed] = useState(false);
  const [index, setIndex] = useState(0);
  const commands = useMemo(() => playbooks ? playbookCommands(playbooks, !!selectedId) : [], [uiLocale(), playbooks, selectedId]);
  const selected = selectedId && playbooks?.find(p => p.id === selectedId);
  const selectedCommand = selectedId && commands.find(c => c.playbookId === selectedId);
  const query = useMemo(() => playbookQuery(text), [text]);
  const items = useMemo(() => {
    if (disabled || dismissed || !query) return [];
    const choices = query.body || !actions ? commands : [...commands, ...actions];
    const matches = [...filterSlashCommands(query.token, choices)];
    const token = query.token.toLowerCase();
    const exact = matches.findIndex(c => [c.command, ...(c.aliases ?? [])].some(a => a.toLowerCase() === token));
    if (exact > 0) matches.unshift(...matches.splice(exact, 1));
    return matches;
  }, [query, commands, actions, disabled, dismissed]);
  const activeIndex = Math.min(index, items.length - 1);

  useEffect(() => {
    if (!items.length) return;
    const dismiss = (e: PointerEvent) => {
      if (
        !(
          e.target instanceof Element &&
          e.target.closest('.studio-slash-menu, .inline-att-editor, .studio-send-btn, .studio-hub-send')
        )
      ) {
        setDismissed(true);
      }
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [items.length]);

  function choose(id: DeckPlaybookId | null, body: string, edge: 'start' | 'end' = 'end') {
    setDismissed(true);
    onSelect(id, body);
    requestAnimationFrame(() => editorRef.current?.focus({ edge }));
  }

  function selectItem(item: SlashCommandItem) {
    const command = commands.find(c => c.id === item.id);
    if (command) choose(command.playbookId, query?.body ?? '');
    else onAction?.(item.id);
  }

  function onChange(value: string, meta?: { isComposing?: boolean }) {
    const atEnd = editorRef.current?.isCaretAtEnd ? editorRef.current.isCaretAtEnd() : true;
    setDismissed(!atEnd);
    setIndex(0);
    if (disabled || meta?.isComposing) return false;
    const command = readPlaybookCommand(value, commands);
    if (!command) return false;
    choose(command.playbookId, command.text);
    return true;
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (disabled || e.nativeEvent.isComposing || e.keyCode === 229) return false;
    const hasModifier = e.shiftKey || e.metaKey || e.ctrlKey || e.altKey;
    if (selectedId && playbooks && !hasModifier && e.key === 'Backspace' && editorRef.current?.isCaretAtStart()) {
      e.preventDefault();
      choose(null, text, 'start');
      return true;
    }
    if (!items.length || hasModifier) return false;
    if (e.key === 'Escape') {
      setDismissed(true);
      e.preventDefault();
      return true;
    }
    if (editorRef.current?.isCaretAtEnd && !editorRef.current.isCaretAtEnd()) {
      setDismissed(true);
      return false;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setIndex((activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      selectItem(items[activeIndex]);
    } else return false;
    e.preventDefault();
    return true;
  }

  return {
    onChange, onKeyDown,
    prefixToken: selected && selectedCommand ? {
      icon: selectedCommand.icon,
      label: selected.source === 'custom' ? '/' + selected.name : selectedCommand.command,
      title: selected.name + (' ' + tr('· 移除后恢复自动选择')),
    } : selectedId && playbooks ? { label: tr('体裁已失效'), title: tr('请移除或重新选择文稿体裁') } : null,
    onRemovePrefixToken: (source?: 'button' | 'input') => {
      if (disabled) return;
      if (source === 'input') {
        onSelect(null, text);
        return;
      }
      choose(null, text, 'start');
    },
    menu: items.length ? (
      <SlashCommandMenu items={items} activeIndex={activeIndex} placement={placement} onHover={setIndex} onSelect={selectItem} />
    ) : null,
    selectActive() {
      if (activeIndex < 0) return false;
      if (editorRef.current?.isCaretAtEnd && !editorRef.current.isCaretAtEnd()) {
        setDismissed(true);
        return false;
      }
      selectItem(items[activeIndex]);
      return true;
    },
  };
}
