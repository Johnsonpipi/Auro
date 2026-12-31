import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { AssetSummary, StudioHubAttachment, WikiSummary } from '../../../electron/types';
import type { InlineAttachmentEditorHandle } from '../studio/InlineAttachmentEditor';
import { useOptionalAssetLibraryContext } from './AssetLibraryContext';
import { AssetMentionMenu } from './AssetMentionMenu';
import { assetToHubAttachment } from './assetUrl';
import { matchesAssetQuery, rankAssetsForWiki } from './useAssetLibrary';

export interface AssetMentionTrigger {
  /** Start index of `@` within the analyzed text slice. */
  start: number;
  /** End index of `@query` within the analyzed text slice. */
  end: number;
  /** Raw filter text after `@`. */
  query: string;
}

// Match `@` at start of string or right after whitespace, inline chip placeholder (\uFFFC),
// punctuation, or CJK/non-ASCII characters — strictly avoiding ASCII email/identifier chars
// like `a@b.com`, `user_1@test.cn`, or repeated `@@`.
const MENTION_TRIGGER_RE = /(?:^|[^A-Za-z0-9._%+@-])@([^\s@\uFFFC]{0,40})$/;

export function extractAssetMentionTrigger(
  text: string,
  caretOffset?: number,
): AssetMentionTrigger | null {
  if (!text) return null;
  const end = typeof caretOffset === 'number' ? Math.max(0, Math.min(text.length, caretOffset)) : text.length;
  const slice = text.slice(0, end);
  const match = MENTION_TRIGGER_RE.exec(slice);
  if (!match) return null;
  const query = match[1] ?? '';
  const atIndex = end - query.length - 1;
  if (atIndex < 0 || slice[atIndex] !== '@') return null;
  return { start: atIndex, end, query };
}

export function stripAssetMentionTrigger(
  text: string,
  trigger: AssetMentionTrigger,
  replacement = '',
): string {
  return text.slice(0, trigger.start) + replacement + text.slice(trigger.end);
}

export interface UseAssetMentionOptions {
  editorRef?: RefObject<InlineAttachmentEditorHandle | null>;
  text: string;
  disabled?: boolean;
  activeWikiId?: string | null;
  wikis?: WikiSummary[];
  /** Explicit asset list override (defaults to AssetLibraryContext). */
  assets?: AssetSummary[];
  placement?: 'top' | 'bottom';
  maxItems?: number;
  onSelectAsset(
    asset: AssetSummary,
    nextText: string,
    attachment: StudioHubAttachment,
  ): void;
}

export interface UseAssetMentionResult {
  isOpen: boolean;
  query: string | null;
  items: AssetSummary[];
  activeIndex: number;
  onChange(value: string, meta?: { isComposing?: boolean }): boolean;
  onKeyDown(e: KeyboardEvent<HTMLElement>): boolean;
  selectActive(): boolean;
  dismiss(): void;
  menu: ReactNode;
}

export function useAssetMention({
  editorRef,
  text,
  disabled = false,
  activeWikiId = null,
  wikis,
  assets: assetsProp,
  placement = 'top',
  maxItems = 12,
  onSelectAsset,
}: UseAssetMentionOptions): UseAssetMentionResult {
  const ctx = useOptionalAssetLibraryContext();
  const sourceAssets = assetsProp ?? ctx?.assets ?? [];

  const [dismissed, setDismissed] = useState(false);
  const [index, setIndex] = useState(0);

  const wikiNameMap = useMemo<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    if (wikis) {
      for (const w of wikis) map.set(w.id, w.name);
    }
    return map;
  }, [wikis]);

  const trigger = useMemo(() => {
    if (disabled) return null;
    return extractAssetMentionTrigger(text);
  }, [disabled, text]);

  const items = useMemo(() => {
    if (disabled || dismissed || !trigger) return [];
    // Prioritize current project assets + global assets first, then remaining library assets
    const ranked = rankAssetsForWiki(sourceAssets, activeWikiId);
    const filtered = trigger.query
      ? ranked.filter((a) => matchesAssetQuery(a, trigger.query, wikiNameMap))
      : ranked;
    return filtered.slice(0, maxItems);
  }, [disabled, dismissed, trigger, sourceAssets, activeWikiId, wikiNameMap, maxItems]);

  const activeIndex = items.length > 0 ? Math.min(index, items.length - 1) : -1;

  // Reset dismissal when user clears the `@` trigger completely
  useEffect(() => {
    if (!trigger && dismissed) {
      setDismissed(false);
    }
  }, [trigger, dismissed]);

  useEffect(() => {
    if (!items.length) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (
        !(
          e.target instanceof Element &&
          e.target.closest('.ast-mention-menu, .inline-att-editor, .studio-send-btn, .studio-hub-send')
        )
      ) {
        setDismissed(true);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [items.length]);

  function selectAsset(asset: AssetSummary) {
    if (!trigger) return;
    setDismissed(true);
    setIndex(0);
    const nextText = stripAssetMentionTrigger(text, trigger, '');
    const attachment = assetToHubAttachment(asset);
    onSelectAsset(asset, nextText, attachment);
    requestAnimationFrame(() => editorRef?.current?.focus({ edge: 'end' }));
  }

  function onChange(_value: string, _meta?: { isComposing?: boolean }): boolean {
    const atEnd = editorRef?.current?.isCaretAtEnd ? editorRef.current.isCaretAtEnd() : true;
    setDismissed(!atEnd);
    setIndex(0);
    return false;
  }

  function onKeyDown(e: KeyboardEvent<HTMLElement>): boolean {
    if (disabled || e.nativeEvent.isComposing || e.keyCode === 229) return false;
    const hasModifier = e.shiftKey || e.metaKey || e.ctrlKey || e.altKey;
    if (!items.length || hasModifier) return false;

    if (e.key === 'Escape') {
      setDismissed(true);
      e.preventDefault();
      return true;
    }

    if (editorRef?.current?.isCaretAtEnd && !editorRef.current.isCaretAtEnd()) {
      setDismissed(true);
      return false;
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setIndex((activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
      e.preventDefault();
      return true;
    }

    if ((e.key === 'Enter' || e.key === 'Tab') && activeIndex >= 0) {
      selectAsset(items[activeIndex]);
      e.preventDefault();
      return true;
    }

    return false;
  }

  function selectActive(): boolean {
    if (activeIndex < 0 || !items[activeIndex]) return false;
    if (editorRef?.current?.isCaretAtEnd && !editorRef.current.isCaretAtEnd()) {
      setDismissed(true);
      return false;
    }
    selectAsset(items[activeIndex]);
    return true;
  }

  return {
    isOpen: items.length > 0,
    query: trigger ? trigger.query : null,
    items,
    activeIndex,
    onChange,
    onKeyDown,
    selectActive,
    dismiss: () => setDismissed(true),
    menu: items.length > 0 ? (
      <AssetMentionMenu
        items={items}
        activeIndex={activeIndex}
        placement={placement}
        wikiNameMap={wikiNameMap}
        onHover={setIndex}
        onSelect={selectAsset}
      />
    ) : null,
  };
}
