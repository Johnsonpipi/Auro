import { tr } from '../../../electron/i18n';
import { autoUpdate, flip, offset, shift, size, useFloating } from '@floating-ui/react-dom';
import { RiArrowDownSLine, RiCheckLine } from '@remixicon/react';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useStudioTheme } from '../studio/studioTheme';
import './assets.css';

const MAX_SELECT_MENU_HEIGHT = 260;
const MIN_SELECT_MENU_Z_INDEX = 1200;

const SELECT_ANCESTOR_LAYER_SELECTOR = [
  '.ast-modal-backdrop',
  '.ant-popover',
  '.ant-drawer',
  '.ant-modal-wrap',
  '.tpl-modal-backdrop',
  '.wk-ed-sheet-backdrop',
  '.settings-modal-backdrop',
].join(', ');

const MODAL_BACKDROP_DISMISS_SELECTOR = [
  '.ast-modal-backdrop',
  '.tpl-modal-backdrop',
  '.wk-ed-sheet-backdrop',
  '.settings-modal-backdrop',
  '.ant-modal-wrap',
  '.ant-drawer-mask',
].join(', ');

export interface AssetSelectOption<V extends string = string> {
  value: V;
  label: string;
  /** Optional alternate label shown inside the collapsed trigger (defaults to `label`). */
  triggerLabel?: string;
  /** Optional subtle right-aligned secondary hint inside the dropdown row. */
  hint?: string;
  disabled?: boolean;
  /** Optional section header rendered above the first consecutive option in this group. */
  group?: string;
  /** Render a thin hairline divider above this option. */
  dividerBefore?: boolean;
}

export interface AssetSelectProps<V extends string = string> {
  id?: string;
  value: V;
  options: ReadonlyArray<AssetSelectOption<V>>;
  onChange: (value: V) => void;
  placeholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  /** Trigger surface style: `field` matches `.ast-input` in forms; `toolbar` matches `.overview-toolbar`. */
  variant?: 'field' | 'toolbar';
  /** Optional leading icon rendered before the trigger label (e.g. scope folder icon). */
  leadingIcon?: ReactNode;
  /** Highlights the trigger with a calm filtered state (e.g. when a non-default scope filter is active). */
  active?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  className?: string;
  menuClassName?: string;
  menuMinWidth?: number;
  menuMaxWidth?: number;
  /** Explicit z-index override for the portaled menu panel (always at least 1200). */
  zIndex?: number;
  portalContainer?: HTMLElement | null;
}

/**
 * Finds the next non-disabled option index wrapping around in `direction` (`1` = down, `-1` = up).
 * Returns `-1` if all options are disabled or the list is empty.
 */
export function findNextEnabledOptionIndex<V extends string>(
  options: ReadonlyArray<AssetSelectOption<V>>,
  currentIndex: number,
  direction: 1 | -1,
): number {
  const len = options.length;
  if (len === 0) return -1;
  const start =
    currentIndex >= 0 && currentIndex < len
      ? currentIndex
      : direction === 1
        ? -1
        : len;
  for (let step = 1; step <= len; step += 1) {
    const idx = (start + direction * step + len * 2) % len;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

/**
 * Finds the first or last non-disabled option index (`-1` if none).
 */
export function findEdgeEnabledOptionIndex<V extends string>(
  options: ReadonlyArray<AssetSelectOption<V>>,
  edge: 'first' | 'last',
): number {
  if (options.length === 0) return -1;
  if (edge === 'first') {
    for (let i = 0; i < options.length; i += 1) {
      if (!options[i]?.disabled) return i;
    }
    return -1;
  }
  for (let i = options.length - 1; i >= 0; i -= 1) {
    if (!options[i]?.disabled) return i;
  }
  return -1;
}

/**
 * Picks the initial highlighted option index when opening the dropdown:
 * prefers the currently selected enabled option, falling back to the first enabled option.
 */
export function resolveInitialActiveOptionIndex<V extends string>(
  options: ReadonlyArray<AssetSelectOption<V>>,
  value: V,
): number {
  const selectedIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
  if (selectedIdx >= 0) return selectedIdx;
  return findEdgeEnabledOptionIndex(options, 'first');
}

/**
 * Resolves a guaranteed-topmost `z-index` for `.ast-select-menu`:
 * inspects ancestor modal/popover/drawer layers and adds `+ 20`, with a floor of `1200`.
 */
export function resolveSelectMenuZIndex(
  triggerEl: Element | null,
  explicitZIndex?: number,
): number {
  if (typeof explicitZIndex === 'number' && Number.isFinite(explicitZIndex)) {
    return Math.max(MIN_SELECT_MENU_Z_INDEX, explicitZIndex);
  }
  let highestAncestorZ = 0;
  if (
    triggerEl &&
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function'
  ) {
    let cur: Element | null = triggerEl;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const isTrackedLayer =
        typeof cur.matches === 'function' && cur.matches(SELECT_ANCESTOR_LAYER_SELECTOR);
      const parsed = Number.parseInt(window.getComputedStyle(cur).zIndex || '', 10);
      if (Number.isFinite(parsed) && (isTrackedLayer || parsed > highestAncestorZ)) {
        if (parsed > highestAncestorZ) highestAncestorZ = parsed;
      }
      cur = cur.parentElement;
    }
  }
  return Math.max(MIN_SELECT_MENU_Z_INDEX, highestAncestorZ + 20);
}

export function AssetSelect<V extends string = string>({
  id,
  value,
  options,
  onChange,
  placeholder = tr('请选择'),
  disabled = false,
  size: triggerSize = 'md',
  variant = 'field',
  leadingIcon,
  active = false,
  ariaLabel,
  ariaLabelledBy,
  className,
  menuClassName,
  menuMinWidth,
  menuMaxWidth,
  zIndex,
  portalContainer,
}: AssetSelectProps<V>) {
  const studioTheme = useStudioTheme();
  const autoId = useId();
  const listboxId = `ast-select-list-${autoId.replace(/:/g, '')}`;

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [resolvedZIndex, setResolvedZIndex] = useState<number>(MIN_SELECT_MENU_Z_INDEX);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );

  const displayLabel = selectedOption
    ? (selectedOption.triggerLabel ?? selectedOption.label)
    : placeholder;

  const { refs, floatingStyles, isPositioned, placement } = useFloating({
    open,
    placement: 'bottom-start',
    strategy: 'fixed',
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(4),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      size({
        padding: 8,
        apply({ elements, rects, availableHeight, availableWidth }) {
          const minW = Math.min(availableWidth, Math.max(rects.reference.width, menuMinWidth ?? 0));
          const maxW = Math.min(
            availableWidth,
            menuMaxWidth ?? Math.max(rects.reference.width, 280),
          );
          elements.floating.style.minWidth = `${Math.round(minW)}px`;
          elements.floating.style.maxWidth = `${Math.round(Math.max(minW, maxW))}px`;
          elements.floating.style.maxHeight = `${Math.max(
            96,
            Math.min(availableHeight, MAX_SELECT_MENU_HEIGHT),
          )}px`;
        },
      }),
    ],
  });

  const setTriggerNode = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      refs.setReference(node);
    },
    [refs],
  );

  const setMenuNode = useCallback(
    (node: HTMLDivElement | null) => {
      menuRef.current = node;
      refs.setFloating(node);
    },
    [refs],
  );

  const closeMenu = useCallback((returnFocus = false) => {
    setOpen(false);
    if (returnFocus) {
      requestAnimationFrame(() => {
        if (triggerRef.current?.isConnected) {
          triggerRef.current.focus();
        }
      });
    }
  }, []);

  const openMenu = useCallback(
    (initialIdx?: number) => {
      if (disabled) return;
      setResolvedZIndex(resolveSelectMenuZIndex(triggerRef.current, zIndex));
      const nextIdx =
        typeof initialIdx === 'number'
          ? initialIdx
          : resolveInitialActiveOptionIndex(options, value);
      setActiveIndex(nextIdx);
      setOpen(true);
    },
    [disabled, zIndex, options, value],
  );

  const selectOptionAt = useCallback(
    (idx: number) => {
      const opt = options[idx];
      if (!opt || opt.disabled) return;
      if (opt.value !== value) {
        onChange(opt.value);
      }
      closeMenu(true);
    },
    [options, value, onChange, closeMenu],
  );

  // Close automatically if control becomes disabled while open
  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  // Keep activeIndex valid if options change while menu is open
  useEffect(() => {
    if (!open) return;
    if (activeIndex < 0 || activeIndex >= options.length || options[activeIndex]?.disabled) {
      setActiveIndex(resolveInitialActiveOptionIndex(options, value));
    }
  }, [open, options, activeIndex, value]);

  // Scroll highlighted option into view inside the 260px scrollable listbox
  useLayoutEffect(() => {
    const list = menuRef.current;
    if (!open || !isPositioned || !list || activeIndex < 0) return;
    const activeEl = list.querySelector<HTMLElement>(`[data-opt-idx="${activeIndex}"]`);
    if (!activeEl) return;
    const style = getComputedStyle(list);
    const padTop = parseFloat(style.paddingTop) || 0;
    const padBottom = parseFloat(style.paddingBottom) || 0;
    const top = activeEl.offsetTop - padTop;
    const bottom = activeEl.offsetTop + activeEl.offsetHeight + padBottom;
    if (top < list.scrollTop) {
      list.scrollTop = Math.max(0, top);
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight;
    }
  }, [open, isPositioned, activeIndex, options]);

  // Capture-phase keyboard handler while open so Escape / Arrow keys never leak to parent modals or popovers
  useEffect(() => {
    if (!open) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeMenu(true);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex((cur) => findNextEnabledOptionIndex(options, cur, 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex((cur) => findNextEnabledOptionIndex(options, cur, -1));
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex(findEdgeEnabledOptionIndex(options, 'first'));
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex(findEdgeEnabledOptionIndex(options, 'last'));
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        if (activeIndex >= 0 && !options[activeIndex]?.disabled) {
          selectOptionAt(activeIndex);
        } else {
          closeMenu(true);
        }
        return;
      }
      if (e.key === 'Tab') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [open, options, activeIndex, closeMenu, selectOptionAt]);

  // Outside mousedown dismissal: closes menu without accidentally closing parent modal backdrop or popover
  useEffect(() => {
    if (!open) return;
    const onDocumentMouseDown = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) {
        closeMenu(false);
        return;
      }
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      // Clicking the associated <label htmlFor={id}> toggles the trigger button via native label forwarding
      if (id && target instanceof Element) {
        try {
          const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
          if (target.closest(`label[for="${escaped}"]`)) {
            return;
          }
        } catch {
          /* ignore */
        }
      }
      // If clicking directly on a modal/drawer backdrop, absorb mousedown + subsequent click so only this dropdown dismisses
      if (target instanceof Element && target.matches(MODAL_BACKDROP_DISMISS_SELECTOR)) {
        e.preventDefault();
        e.stopPropagation();
        const swallowBackdropClick = (clickEvt: MouseEvent) => {
          if (
            clickEvt.target instanceof Element &&
            clickEvt.target.matches(MODAL_BACKDROP_DISMISS_SELECTOR)
          ) {
            clickEvt.preventDefault();
            clickEvt.stopPropagation();
          }
        };
        window.addEventListener('click', swallowBackdropClick, { capture: true, once: true });
        window.setTimeout(() => {
          window.removeEventListener('click', swallowBackdropClick, true);
        }, 400);
      }
      closeMenu(false);
    };
    document.addEventListener('mousedown', onDocumentMouseDown, true);
    return () => document.removeEventListener('mousedown', onDocumentMouseDown, true);
  }, [open, id, closeMenu]);

  const handleTriggerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (disabled || open) return;
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openMenu();
      } else if (e.key === 'Home') {
        e.preventDefault();
        openMenu(findEdgeEnabledOptionIndex(options, 'first'));
      } else if (e.key === 'End') {
        e.preventDefault();
        openMenu(findEdgeEnabledOptionIndex(options, 'last'));
      }
    },
    [disabled, open, openMenu, options],
  );

  const handleTriggerClick = useCallback(() => {
    if (disabled) return;
    if (open) {
      closeMenu(false);
    } else {
      openMenu();
    }
  }, [disabled, open, closeMenu, openMenu]);

  const side: 'top' | 'bottom' = placement.startsWith('top') ? 'top' : 'bottom';
  const activeOptionId =
    open && activeIndex >= 0 && options[activeIndex]
      ? `${listboxId}-opt-${activeIndex}`
      : undefined;

  const menuEl = open ? (
    <div
      ref={setMenuNode}
      id={listboxId}
      role="listbox"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={`ast-select-menu studio-theme-scope studio-theme-portal${
        menuClassName ? ` ${menuClassName}` : ''
      }`}
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      data-side={side}
      style={{
        ...studioTheme.contrastStyle,
        ...floatingStyles,
        zIndex: resolvedZIndex,
        visibility: isPositioned ? 'visible' : 'hidden',
      }}
      onMouseDown={(e) => {
        // Keep focus anchored on trigger while preventing click-outside jitter
        e.preventDefault();
      }}
    >
      {options.length === 0 ? (
        <div className="ast-select-empty">{tr('暂无可选项')}</div>
      ) : (
        options.map((opt, idx) => {
          const prev = idx > 0 ? options[idx - 1] : null;
          const showGroupHeader = Boolean(opt.group && opt.group !== prev?.group);
          const showDivider = !showGroupHeader && Boolean(opt.dividerBefore && idx > 0);
          const isSelected = opt.value === value;
          const isActive = idx === activeIndex && !opt.disabled;
          return (
            <Fragment key={`${opt.value}__${idx}`}>
              {showDivider && <div className="ast-select-divider" role="separator" />}
              {showGroupHeader && (
                <div
                  className={`ast-select-group-label${idx > 0 ? ' has-divider' : ''}`}
                  role="presentation"
                >
                  {opt.group}
                </div>
              )}
              <button
                id={`${listboxId}-opt-${idx}`}
                data-opt-idx={idx}
                type="button"
                role="option"
                aria-selected={isSelected}
                aria-disabled={opt.disabled || undefined}
                disabled={opt.disabled}
                tabIndex={-1}
                title={opt.label}
                className={`ast-select-option${isSelected ? ' is-selected' : ''}${
                  isActive ? ' is-active' : ''
                }${opt.disabled ? ' is-disabled' : ''}`}
                onMouseEnter={() => {
                  if (!opt.disabled) setActiveIndex(idx);
                }}
                onMouseDown={(e) => {
                  e.preventDefault();
                }}
                onClick={() => selectOptionAt(idx)}
              >
                <span className="ast-select-option__label">{opt.label}</span>
                {opt.hint && <span className="ast-select-option__hint">{opt.hint}</span>}
                <span className="ast-select-option__check" aria-hidden="true">
                  {isSelected && <RiCheckLine size={14} />}
                </span>
              </button>
            </Fragment>
          );
        })
      )}
    </div>
  ) : null;

  const targetPortal =
    portalContainer ?? (typeof document !== 'undefined' ? document.body : null);

  return (
    <>
      <button
        ref={setTriggerNode}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        disabled={disabled}
        title={displayLabel}
        className={`ast-select-trigger ast-select-trigger--${triggerSize} ast-select-trigger--${variant}${
          open ? ' is-open' : ''
        }${active ? ' is-filtered' : ''}${!selectedOption ? ' is-placeholder' : ''}${
          className ? ` ${className}` : ''
        }`}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        {leadingIcon && (
          <span className="ast-select-trigger__ico" aria-hidden="true">
            {leadingIcon}
          </span>
        )}
        <span className="ast-select-trigger__label">{displayLabel}</span>
        <RiArrowDownSLine size={14} className="ast-select-trigger__chev" aria-hidden="true" />
      </button>
      {menuEl && targetPortal ? createPortal(menuEl, targetPortal) : menuEl}
    </>
  );
}
