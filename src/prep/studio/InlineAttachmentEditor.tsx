import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { StudioHubAttachment } from '../../../electron/types';
import { ASSET_KIND_META, resolveSafeAssetUrl } from '../assets/assetUrl';
import { classifyAttachmentChipKind } from './studioTheme';
import './inline-attachment-editor.css';

export interface InlineAttachmentEditorHandle {
  focus: (opts?: { selectToken?: string; edge?: 'start' | 'end' }) => void;
  isCaretAtStart: () => boolean;
  isCaretAtEnd: () => boolean;
}

export interface InlinePrefixToken {
  label: string;
  icon?: 'ppt';
  title?: string;
}

export interface InlineAttachmentEditorProps {
  value: string;
  attachments: StudioHubAttachment[];
  prefixToken?: InlinePrefixToken | null;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  onChange: (nextText: string, meta?: { isComposing?: boolean }) => void;
  onRemoveAttachments: (ids: string[]) => void;
  onRemovePrefixToken?: (source?: 'button' | 'input') => void;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  onPaste?: (e: ClipboardEvent<HTMLDivElement>) => void;
}

export function formatAttachmentSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${bytes} B`;
}

// Crisp 15x15 SVG paths matching RemixIcon file-type line icons so inline contentEditable chips
// stay pure lightweight DOM nodes (immune to React/IME reconciliation conflicts).
function docIconSvgMarkup(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  const svgOpen =
    '<svg class="inline-att-chip__icon" width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">';
  if (ext === 'pdf') {
    // RemixIcon file-pdf-2-line silhouette with crisp T/PDF center mark
    return (
      svgOpen +
      '<path d="M5 4v16h14V8h-4V4H5zm10-2 6 6v12.008a1 1 0 0 1-.993.992H3.993A1 1 0 0 1 3 20.008V3.992C3 3.444 3.447 3 3.998 3H15zM8.5 11.5h7v1.7h-2.65V18h-1.7v-4.8H8.5v-1.7z"/></svg>'
    );
  }
  if (ext === 'doc' || ext === 'docx') {
    return (
      svgOpen +
      '<path d="M5 4v16h14V8h-4V4H5zm10-2 6 6v12.008a1 1 0 0 1-.993.992H3.993A1 1 0 0 1 3 20.008V3.992C3 3.444 3.447 3 3.998 3H15zM7.6 11.5h1.6l.95 4.25 1.1-4.25h1.5l1.1 4.25.95-4.25h1.6L14.7 18h-1.55L12 13.75 10.85 18H9.3l-1.7-6.5z"/></svg>'
    );
  }
  if (ext === 'ppt' || ext === 'pptx') {
    return (
      svgOpen +
      '<path d="M5 4v16h14V8h-4V4H5zm10-2 6 6v12.008a1 1 0 0 1-.993.992H3.993A1 1 0 0 1 3 20.008V3.992C3 3.444 3.447 3 3.998 3H15zM9 11.5h3.4a2.25 2.25 0 0 1 0 4.5H10.7V18H9v-6.5zm1.7 1.6v1.3h1.65a.65.65 0 1 0 0-1.3H10.7z"/></svg>'
    );
  }
  if (ext === 'xls' || ext === 'xlsx' || ext === 'csv') {
    return (
      svgOpen +
      '<path d="M5 4v16h14V8h-4V4H5zm10-2 6 6v12.008a1 1 0 0 1-.993.992H3.993A1 1 0 0 1 3 20.008V3.992C3 3.444 3.447 3 3.998 3H15zM8.6 11.5h1.95L12 13.6l1.45-2.1h1.95l-2.35 3.25L15.5 18h-1.95L12 15.8 10.45 18H8.5l2.45-3.25-2.35-3.25z"/></svg>'
    );
  }
  if (ext === 'html' || ext === 'htm') {
    return (
      svgOpen +
      '<path d="M5 4v16h14V8h-4V4H5zm10-2 6 6v12.008a1 1 0 0 1-.993.992H3.993A1 1 0 0 1 3 20.008V3.992C3 3.444 3.447 3 3.998 3H15zM10.2 12.1 7.3 15l2.9 2.9 1.15-1.15L9.6 15l1.75-1.75-1.15-1.15zm3.6 0-1.15 1.15L14.4 15l-1.75 1.75 1.15 1.15 2.9-2.9-2.9-2.9z"/></svg>'
    );
  }
  return (
    svgOpen +
    '<path d="M5 4v16h14V8h-4V4H5zm10-2 6 6v12.008a1 1 0 0 1-.993.992H3.993A1 1 0 0 1 3 20.008V3.992C3 3.444 3.447 3 3.998 3H15zM8 12h8v1.6H8V12zm0 3.4h6V17H8v-1.6z"/></svg>'
  );
}

const CLOSE_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 10.586 16.95 5.636l1.414 1.414L13.414 12l4.95 4.95-1.414 1.414L12 13.414l-4.95 4.95-1.414-1.414L10.586 12 5.636 7.05 7.05 5.636 12 10.586z"/></svg>';

const VIDEO_SVG =
  '<svg class="inline-att-chip__icon" width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm1 2v14h14V5H5zm5 3.5 6 3.5-6 3.5v-7z"/></svg>';

const IMAGE_SVG =
  '<svg class="inline-att-chip__icon" width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5 5v14h14V5H5zM4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm4.5 7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm9.5 7H6l3.5-4.5 2.5 3 2.5-3.5L18 17z"/></svg>';

function createImageFallbackIconWrap(): HTMLSpanElement {
  const iconWrap = document.createElement('span');
  iconWrap.className = 'inline-att-chip__icon-wrap';
  iconWrap.innerHTML = IMAGE_SVG;
  return iconWrap;
}

function removeChipWithTrailingSpace(root: HTMLElement, chipEl: HTMLElement): void {
  const next = chipEl.nextSibling;
  chipEl.remove();
  if (next && next.nodeType === Node.TEXT_NODE) {
    const raw = next.nodeValue || '';
    if (raw === ' ' || raw === '\u00A0') {
      next.parentNode?.removeChild(next);
    } else if (raw.startsWith(' ') || raw.startsWith('\u00A0')) {
      next.nodeValue = raw.slice(1);
    }
  }
  if (
    !root.querySelector('[data-att-id],[data-prefix-token]') &&
    extractEditorText(root).length === 0 &&
    root.innerHTML !== ''
  ) {
    root.innerHTML = '';
  }
}

function createChipElement(att: StudioHubAttachment): HTMLSpanElement {
  const isAsset = Boolean(att.assetId);
  const chip = document.createElement('span');
  chip.className = isAsset
    ? 'inline-att-chip inline-att-chip--asset'
    : att.kind === 'image'
      ? 'inline-att-chip inline-att-chip--image'
      : att.kind === 'video'
        ? 'inline-att-chip inline-att-chip--video'
        : 'inline-att-chip';
  chip.contentEditable = 'false';
  chip.dataset.attId = att.id;
  if (att.assetId) {
    chip.dataset.assetId = att.assetId;
  }
  chip.dataset.chipKind = isAsset
    ? 'asset'
    : att.kind === 'image'
      ? 'image'
      : att.kind === 'video'
        ? 'video'
        : classifyAttachmentChipKind(att.name);
  const sizeLabel = formatAttachmentSize(att.sizeBytes);
  const assetKindLabel = att.assetKind ? ASSET_KIND_META[att.assetKind]?.shortLabel : '';
  chip.title = isAsset
    ? [att.name, assetKindLabel ? tr('资源库 · {0}', assetKindLabel) : tr('资源库素材'), sizeLabel]
        .filter(Boolean)
        .join(' · ')
    : sizeLabel
      ? `${att.name} · ${sizeLabel}`
      : att.name;

  if (isAsset) {
    const rawAssetThumb =
      (att as StudioHubAttachment & { thumbUrl?: string }).thumbUrl ||
      att.dataUrl ||
      (att.assetId ? `studio://assets/${att.assetId}/thumb` : '');
    const safeAssetThumb = resolveSafeAssetUrl(rawAssetThumb);
    if (safeAssetThumb) {
      const thumb = document.createElement('img');
      thumb.className = 'inline-att-chip__thumb inline-att-chip__thumb--asset';
      thumb.src = safeAssetThumb;
      thumb.alt = att.name;
      thumb.draggable = false;
      thumb.onerror = () => {
        if (thumb.isConnected) thumb.replaceWith(createImageFallbackIconWrap());
      };
      chip.appendChild(thumb);
    } else {
      chip.appendChild(createImageFallbackIconWrap());
    }
  } else if (att.kind === 'image' && att.dataUrl) {
    const thumb = document.createElement('img');
    thumb.className = 'inline-att-chip__thumb';
    thumb.src = att.dataUrl;
    thumb.alt = att.name;
    thumb.draggable = false;
    thumb.onerror = () => {
      if (thumb.isConnected) thumb.replaceWith(createImageFallbackIconWrap());
    };
    chip.appendChild(thumb);
  } else {
    const iconWrap = document.createElement('span');
    iconWrap.className = 'inline-att-chip__icon-wrap';
    iconWrap.innerHTML =
      att.kind === 'image'
        ? IMAGE_SVG
        : att.kind === 'video'
          ? VIDEO_SVG
          : docIconSvgMarkup(att.name);
    chip.appendChild(iconWrap);
  }

  const nameEl = document.createElement('span');
  nameEl.className = 'inline-att-chip__name';
  if (isAsset) {
    const atEl = document.createElement('span');
    atEl.className = 'inline-att-chip__at';
    atEl.textContent = '@';
    nameEl.appendChild(atEl);
    nameEl.appendChild(document.createTextNode(att.name));
  } else {
    nameEl.textContent = att.name;
  }
  chip.appendChild(nameEl);

  if (sizeLabel && !isAsset) {
    const sizeEl = document.createElement('span');
    sizeEl.className = 'inline-att-chip__size';
    sizeEl.textContent = sizeLabel;
    chip.appendChild(sizeEl);
  }

  const rmBtn = document.createElement('button');
  rmBtn.type = 'button';
  rmBtn.className = 'inline-att-chip__rm';
  rmBtn.dataset.attRm = att.id;
  rmBtn.setAttribute('aria-label', tr('移除 {0}', att.name));
  rmBtn.innerHTML = CLOSE_SVG;
  chip.appendChild(rmBtn);

  return chip;
}

function createPrefixElement(token: InlinePrefixToken): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = 'studio-slash-token inline-att-prefix';
  el.contentEditable = 'false';
  el.dataset.prefixToken = '1';
  el.dataset.prefixLabel = token.label;
  if (token.title) el.title = token.title;
  if (token.icon) {
    el.dataset.prefixIcon = token.icon;
    el.innerHTML = docIconSvgMarkup(token.icon);
  }

  const label = document.createElement('span');
  label.textContent = token.label;
  el.appendChild(label);

  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'studio-slash-token__rm inline-att-prefix__rm';
  rm.dataset.prefixRm = '1';
  rm.setAttribute('aria-label', tr('移除 {0}', token.label));
  rm.innerHTML = CLOSE_SVG;
  el.appendChild(rm);

  return el;
}

export function extractEditorText(root: HTMLElement): string {
  const parts: string[] = [];
  let sawPrefix = false;
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push((node.nodeValue || '').replace(/\u200B/g, ''));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.dataset.prefixToken) {
      sawPrefix = true;
      return;
    }
    if (el.dataset.attId) return;
    if (el.tagName === 'BR') {
      parts.push('\n');
      return;
    }
    const isBlock = el.tagName === 'DIV' || el.tagName === 'P';
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n');
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };
  for (const child of Array.from(root.childNodes)) {
    walk(child);
  }
  let out = parts.join('').replace(/\u00A0/g, ' ').replace(/\n+$/, '');
  if (sawPrefix && out.startsWith(' ')) {
    out = out.slice(1);
  }
  return out;
}

function getDomAttachmentIds(root: HTMLElement): Set<string> {
  const ids = new Set<string>();
  root.querySelectorAll<HTMLElement>('[data-att-id]').forEach((el) => {
    if (el.dataset.attId) ids.add(el.dataset.attId);
  });
  return ids;
}

function placeCaretAtStart(el: HTMLElement) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  const prefix = el.querySelector<HTMLElement>('[data-prefix-token]');
  if (prefix) {
    const next = prefix.nextSibling;
    if (next && next.nodeType === Node.TEXT_NODE && /^[ \u00A0]/.test(next.nodeValue || '')) {
      range.setStart(next, 1);
    } else {
      range.setStartAfter(prefix);
    }
    range.collapse(true);
  } else {
    range.selectNodeContents(el);
    range.collapse(true);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

function placeCaretAtEnd(el: HTMLElement) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function selectTokenInEditor(el: HTMLElement, token: string): boolean {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (parent?.closest('[data-att-id],[data-prefix-token]')) continue;
    const text = node.nodeValue || '';
    const idx = text.indexOf(token);
    if (idx >= 0) {
      const sel = window.getSelection();
      if (!sel) return false;
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + token.length);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    }
  }
  return false;
}

export const InlineAttachmentEditor = memo(forwardRef<
  InlineAttachmentEditorHandle,
  InlineAttachmentEditorProps
>(function InlineAttachmentEditor(
  {
    value,
    attachments,
    prefixToken = null,
    placeholder,
    disabled = false,
    className = '',
    ariaLabel,
    onChange,
    onRemoveAttachments,
    onRemovePrefixToken,
    onKeyDown,
    onPaste,
  },
  ref,
) {
  const locale = useUiLocale();
  const editorRef = useRef<HTMLDivElement>(null);
  const lastEmittedRef = useRef<string>('');
  const valueRef = useRef<string>(value);
  valueRef.current = value;
  const composingRef = useRef(false);
  const pendingComposeFlushRef = useRef(false);
  const savedRangeRef = useRef<Range | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const attachmentsRef = useRef<StudioHubAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const prefixTokenRef = useRef<InlinePrefixToken | null>(prefixToken);
  prefixTokenRef.current = prefixToken;

  const updateEmptyAttr = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const text = extractEditorText(el).trim();
    const hasChips = el.querySelector('[data-att-id]') !== null;
    const hasPrefix = el.querySelector('[data-prefix-token]') !== null;
    const emptyContent = text.length === 0 && !hasChips;
    el.dataset.hasPrefix = hasPrefix ? 'true' : 'false';
    el.dataset.emptyContent = emptyContent ? 'true' : 'false';
    el.dataset.empty = emptyContent && !hasPrefix ? 'true' : 'false';
  }, []);

  const saveSelection = useCallback(() => {
    const el = editorRef.current;
    const sel = window.getSelection();
    if (!el || !sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (el.contains(range.commonAncestorContainer)) {
      savedRangeRef.current = range.cloneRange();
    }
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focus: (opts) => {
        const el = editorRef.current;
        if (!el) return;
        el.focus();
        if (opts?.selectToken && selectTokenInEditor(el, opts.selectToken)) {
          saveSelection();
          return;
        }
        if (opts?.edge === 'start') {
          placeCaretAtStart(el);
        } else {
          placeCaretAtEnd(el);
        }
        saveSelection();
      },
      isCaretAtStart: () => {
        const el = editorRef.current;
        const sel = window.getSelection();
        if (!el || !sel || sel.rangeCount === 0) return false;
        const range = sel.getRangeAt(0);
        if (!range.collapsed || !el.contains(range.startContainer)) return false;
        const before = document.createRange();
        before.selectNodeContents(el);
        before.setEnd(range.startContainer, range.startOffset);
        const frag = before.cloneContents();
        if (frag.querySelector('[data-att-id]')) return false;
        frag.querySelectorAll('[data-prefix-token]').forEach((n) => n.remove());
        return (frag.textContent || '').replace(/[\u200B\u00A0 ]/g, '').length === 0;
      },
      isCaretAtEnd: () => {
        const el = editorRef.current;
        if (!el) return false;
        const sel = window.getSelection();
        const live = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
        const range = live && el.contains(live.endContainer) ? live : savedRangeRef.current;
        if (!range || !range.collapsed || !el.contains(range.endContainer)) return false;
        const after = document.createRange();
        after.selectNodeContents(el);
        after.setStart(range.endContainer, range.endOffset);
        const frag = after.cloneContents();
        if (frag.querySelector('[data-att-id],[data-prefix-token]')) return false;
        return (frag.textContent || '').replace(/\u200B/g, '').length === 0;
      },
    }),
    [saveSelection],
  );

  // Sync optional inline `prefixToken` (e.g. `/template`) as the leading inline node inside the text flow
  // so wrapped lines return cleanly to the left edge instead of indenting under a flex sibling.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const existing = el.querySelector<HTMLElement>('[data-prefix-token]');
    if (!prefixToken) {
      if (existing) {
        const next = existing.nextSibling;
        existing.remove();
        if (next && next.nodeType === Node.TEXT_NODE) {
          const raw = next.nodeValue || '';
          if (raw === ' ' || raw === '\u00A0') {
            next.parentNode?.removeChild(next);
          } else if (raw.startsWith(' ') || raw.startsWith('\u00A0')) {
            next.nodeValue = raw.slice(1);
          }
        }
      }
      updateEmptyAttr();
      return;
    }
    if (!existing) {
      const node = createPrefixElement(prefixToken);
      const first = el.firstChild;
      if (first) {
        el.insertBefore(node, first);
        el.insertBefore(document.createTextNode(' '), first);
      } else {
        el.appendChild(node);
        el.appendChild(document.createTextNode(' '));
      }
      if (document.activeElement === el) {
        placeCaretAtEnd(el);
        saveSelection();
      }
    } else if (
      existing.dataset.prefixLabel !== prefixToken.label ||
      existing.dataset.prefixIcon !== prefixToken.icon ||
      (existing.title || '') !== (prefixToken.title || '')
    ) {
      const replacement = createPrefixElement(prefixToken);
      existing.replaceWith(replacement);
    }
    updateEmptyAttr();
  }, [prefixToken, saveSelection, updateEmptyAttr]);

  // Sync external `value` mutations (e.g. clicking quick-start prompts, slash command snaps, submit clear)
  // without interfering with active user typing or Chinese IME composition.
  const syncValueToDom = useCallback(
    (expected: string) => {
      const el = editorRef.current;
      if (!el) return;
      if (expected === lastEmittedRef.current) {
        updateEmptyAttr();
        return;
      }
      const existingPrefix = el.querySelector<HTMLElement>('[data-prefix-token]');
      const existingChips = Array.from(el.querySelectorAll<HTMLElement>('[data-att-id]'));
      el.innerHTML = '';
      if (existingPrefix) {
        el.appendChild(existingPrefix);
        el.appendChild(document.createTextNode(' '));
      }
      if (existingChips.length > 0) {
        for (const chip of existingChips) {
          el.appendChild(chip);
          el.appendChild(document.createTextNode(' '));
        }
      }
      if (expected) {
        el.appendChild(document.createTextNode(expected));
      }
      lastEmittedRef.current = expected;
      updateEmptyAttr();
    },
    [updateEmptyAttr],
  );

  // Reconcile on every render so snapping a pasted/dropped command back to the previous `value`
  // (where Object.is(prevValue, nextValue) is true) still clears the stale DOM text.
  useEffect(() => {
    if (composingRef.current) return;
    syncValueToDom(value);
  });

  // Sync `attachments` array -> inline atomic chips inside the editor at the caret position.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const propIds = new Set(attachments.map((a) => a.id));
    const domIds = getDomAttachmentIds(el);

    // 1. Remove chips that are no longer in `attachments`
    for (const id of domIds) {
      if (!propIds.has(id)) {
        const chipEl = el.querySelector<HTMLElement>(`[data-att-id="${CSS.escape(id)}"]`);
        if (chipEl) removeChipWithTrailingSpace(el, chipEl);
      }
    }

    // 2. Insert newly added attachments right at the user's caret (or at end)
    const toInsert = attachments.filter((a) => !domIds.has(a.id));
    if (toInsert.length > 0) {
      let range: Range | null = savedRangeRef.current;
      if (range && !el.contains(range.commonAncestorContainer)) {
        range = null;
      }
      let deletedSelection = false;
      if (!range) {
        range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
      } else {
        range = range.cloneRange();
        if (!range.collapsed) {
          range.deleteContents();
          deletedSelection = true;
        }
      }

      // If caret is inside a chip or before/inside the prefix token, jump cleanly outside after it
      const ancestorEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as HTMLElement)
          : range.startContainer.parentElement;
      const insideAtomic = ancestorEl?.closest('[data-att-id],[data-prefix-token]');
      if (insideAtomic && insideAtomic.parentNode) {
        range.setStartAfter(insideAtomic);
        range.collapse(true);
      }
      const prefixEl = el.querySelector<HTMLElement>('[data-prefix-token]');
      if (prefixEl && range.comparePoint(prefixEl, 0) >= 0) {
        range.setStartAfter(prefixEl);
        range.collapse(true);
      }

      const frag = document.createDocumentFragment();
      let lastInsertedSpace: Text | null = null;
      for (const att of toInsert) {
        const chip = createChipElement(att);
        frag.appendChild(chip);
        const space = document.createTextNode(' ');
        frag.appendChild(space);
        lastInsertedSpace = space;
      }

      range.insertNode(frag);

      if (lastInsertedSpace) {
        const nextRange = document.createRange();
        nextRange.setStart(lastInsertedSpace, lastInsertedSpace.length);
        nextRange.collapse(true);
        savedRangeRef.current = nextRange.cloneRange();
        if (document.activeElement === el) {
          const sel = window.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(nextRange);
          }
        }
      }

      if (deletedSelection) {
        const nextText = extractEditorText(el);
        if (nextText !== lastEmittedRef.current) {
          lastEmittedRef.current = nextText;
          onChangeRef.current(nextText);
        }
      }
    }

    updateEmptyAttr();
  }, [attachments, updateEmptyAttr]);

  // Refresh imperative DOM chip tooltips & aria-labels when UI language switches.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const byId = new Map(attachments.map((a) => [a.id, a]));
    for (const chip of Array.from(el.querySelectorAll<HTMLElement>('[data-att-id]'))) {
      const att = chip.dataset.attId ? byId.get(chip.dataset.attId) : undefined;
      if (!att) continue;
      const isAsset = Boolean(att.assetId);
      const sizeLabel = formatAttachmentSize(att.sizeBytes);
      const assetKindLabel = att.assetKind ? ASSET_KIND_META[att.assetKind]?.shortLabel : '';
      chip.title = isAsset
        ? [att.name, assetKindLabel ? tr('资源库 · {0}', assetKindLabel) : tr('资源库素材'), sizeLabel]
            .filter(Boolean)
            .join(' · ')
        : sizeLabel
          ? `${att.name} · ${sizeLabel}`
          : att.name;
      const rmBtn = chip.querySelector('[data-att-rm]');
      if (rmBtn) rmBtn.setAttribute('aria-label', tr('移除 {0}', att.name));
    }
    const prefixRm = el.querySelector('[data-prefix-rm]');
    if (prefixRm && prefixToken) {
      prefixRm.setAttribute('aria-label', tr('移除 {0}', prefixToken.label));
    }
  }, [locale, attachments, prefixToken]);

  const emitInput = useCallback(
    (isComposing: boolean) => {
      const el = editorRef.current;
      if (!el) return;
      saveSelection();

      // Detect if user deleted the prefix token via keyboard (e.g. Select-All + type/paste/Backspace)
      if (prefixTokenRef.current && !el.querySelector('[data-prefix-token]')) {
        onRemovePrefixToken?.('input');
      }

      // Detect if user deleted any inline chip via Backspace / Delete / Select-All
      const domIds = getDomAttachmentIds(el);
      const removed = attachmentsRef.current
        .filter((a) => !domIds.has(a.id))
        .map((a) => a.id);
      if (removed.length > 0) {
        onRemoveAttachments(removed);
      }

      const nextText = extractEditorText(el);
      // Clean up stray <br> left by Chromium when editor becomes empty so placeholder shows cleanly
      if (
        !isComposing &&
        nextText.length === 0 &&
        domIds.size === 0 &&
        !el.querySelector('[data-prefix-token]') &&
        el.innerHTML !== ''
      ) {
        el.innerHTML = '';
      }
      updateEmptyAttr();
      const textChanged = nextText !== lastEmittedRef.current;
      if (textChanged || (!isComposing && pendingComposeFlushRef.current)) {
        pendingComposeFlushRef.current = isComposing;
        lastEmittedRef.current = nextText;
        onChangeRef.current(nextText, { isComposing });
        if (!isComposing) {
          queueMicrotask(() => {
            if (!composingRef.current) syncValueToDom(valueRef.current);
          });
        }
      }
    },
    [onRemoveAttachments, onRemovePrefixToken, saveSelection, syncValueToDom, updateEmptyAttr],
  );

  const handleInput = useCallback(
    (e: FormEvent<HTMLDivElement>) => {
      const composing = composingRef.current || Boolean((e.nativeEvent as InputEvent | undefined)?.isComposing);
      emitInput(composing);
    },
    [emitInput],
  );

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(() => {
    composingRef.current = false;
    emitInput(false);
  }, [emitInput]);

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (disabled) return;
      const target = e.target as HTMLElement | null;
      const prefixRm = target?.closest<HTMLElement>('[data-prefix-rm]');
      if (prefixRm) {
        e.preventDefault();
        e.stopPropagation();
        onRemovePrefixToken?.('button');
        editorRef.current?.focus();
        saveSelection();
        return;
      }
      const rmBtn = target?.closest<HTMLElement>('[data-att-rm]');
      if (rmBtn?.dataset.attRm) {
        e.preventDefault();
        e.stopPropagation();
        const id = rmBtn.dataset.attRm;
        const root = editorRef.current;
        const chipEl = root?.querySelector<HTMLElement>(
          `[data-att-id="${CSS.escape(id)}"]`,
        );
        if (root && chipEl) removeChipWithTrailingSpace(root, chipEl);
        onRemoveAttachments([id]);
        updateEmptyAttr();
        editorRef.current?.focus();
        saveSelection();
        return;
      }
      saveSelection();
    },
    [disabled, onRemoveAttachments, onRemovePrefixToken, saveSelection, updateEmptyAttr],
  );

  const handlePasteInternal = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      if (onPaste) {
        onPaste(e);
        if (e.defaultPrevented) return;
      }
      // Always block default contentEditable HTML/image injection; insert plain text only.
      e.preventDefault();
      if (disabled) return;
      const plain = e.clipboardData?.getData('text/plain');
      if (typeof plain === 'string' && plain.length > 0) {
        document.execCommand('insertText', false, plain);
      }
    },
    [disabled, onPaste],
  );

  const handleDropInternal = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      const dt = e.dataTransfer;
      if (!dt) return;
      const hasFiles =
        Array.from(dt.types ?? []).includes('Files') || (dt.files?.length ?? 0) > 0;
      if (hasFiles) {
        // Let parent file-drop handlers intercept Files drops
        return;
      }
      // Prevent rich HTML / <img> drops into contentEditable; insert plain text only.
      e.preventDefault();
      if (disabled) return;
      const plain = dt.getData('text/plain');
      if (!plain) return;
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const doc = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
        caretPositionFromPoint?: (
          x: number,
          y: number,
        ) => { offsetNode: Node; offset: number } | null;
      };
      let dropRange: Range | null = null;
      if (typeof doc.caretRangeFromPoint === 'function') {
        dropRange = doc.caretRangeFromPoint(e.clientX, e.clientY);
      } else if (typeof doc.caretPositionFromPoint === 'function') {
        const pos = doc.caretPositionFromPoint(e.clientX, e.clientY);
        if (pos) {
          dropRange = document.createRange();
          dropRange.setStart(pos.offsetNode, pos.offset);
          dropRange.collapse(true);
        }
      }
      if (dropRange && el.contains(dropRange.startContainer)) {
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(dropRange);
        }
      }
      document.execCommand('insertText', false, plain);
    },
    [disabled],
  );

  return (
    <div
      ref={editorRef}
      role="textbox"
      aria-multiline="true"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      contentEditable={!disabled}
      suppressContentEditableWarning
      spellCheck={false}
      data-placeholder={placeholder}
      data-has-prefix={prefixToken ? 'true' : 'false'}
      data-empty-content={value.trim().length === 0 && attachments.length === 0 ? 'true' : 'false'}
      data-empty={value.trim().length === 0 && attachments.length === 0 && !prefixToken ? 'true' : 'false'}
      className={`inline-att-editor ${className}`}
      onInput={handleInput}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onClick={handleClick}
      onKeyUp={saveSelection}
      onMouseUp={saveSelection}
      onBlur={saveSelection}
      onKeyDown={onKeyDown}
      onPaste={handlePasteInternal}
      onDrop={handleDropInternal}
    />
  );
}));
