// Ultra-minimal single-row floating input capsule for Studio "Point & Edit" (指哪改哪) mode.
import { tr, uiLocale } from '../../../electron/i18n';
import { displayElementRole } from '../../../electron/studio-locale';
import { RiCloseLine, RiImage2Line, RiLoader4Line } from '@remixicon/react';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type {
  AssetKind,
  AssetSummary,
  BuiltinIconSummary,
  StudioAssetRef,
  WikiSummary,
} from '../../../electron/types';
import { useOptionalAssetLibraryContext } from '../assets/AssetLibraryContext';
import { assetToStudioRef, resolveSafeAssetUrl } from '../assets/assetUrl';
import { LazyAssetPickerModal as AssetPickerModal } from './LazyAssetPickerModal';
import { useLazyAssetMention as useAssetMention } from './useLazyAssetMention';
import { CanvasFloat } from './CanvasFloat';
import { resolveSlotDefaultKind } from './ImageCenter';
import type { InlineAttachmentEditorHandle } from './InlineAttachmentEditor';
import type { GuestMessage } from './protocol';

// Bound the guard if a mouse selection or focus change finishes composition without a keyup.
const IME_COMMIT_WINDOW_MS = 50;
const POINT_PICKER_MODAL_Z_INDEX = 1005;
const EMPTY_ASSETS: readonly AssetSummary[] = [];

const POINT_ASSET_TRIGGER_ROLES: ReadonlySet<string> = new Set([
  '配图容器',
  '配图槽位',
  '自定义图标',
  '资源库图片',
  '矢量图示',
  '图示容器',
  'Logo',
]);

export interface PointPickState extends Omit<Extract<GuestMessage, { type: 'point-pick' }>, 'type' | 'slideId'> {
  slideId: string;
}

export interface PointPickSlotMeta {
  placeholder?: string;
  slideLabel?: string;
  userSource?: boolean;
}

export function isPointIconQuickTarget(
  pick: Pick<PointPickState, 'slotId' | 'iconId' | 'role'>,
): boolean {
  return Boolean(!pick.slotId && (pick.iconId || pick.role === '自定义图标' || pick.role === '图标'));
}

export function isPointSlotQuickTarget(pick: Pick<PointPickState, 'slotId'>): boolean {
  return Boolean(pick.slotId);
}

export function shouldShowPointAssetTrigger(
  pick: Pick<PointPickState, 'slotId' | 'iconId' | 'assetId' | 'role'>,
): boolean {
  if (pick.slotId || pick.iconId || pick.assetId) return true;
  const role = typeof pick.role === 'string' ? pick.role.trim() : '';
  if (!role) return false;
  return POINT_ASSET_TRIGGER_ROLES.has(role) || /logo/i.test(role);
}

function fallbackKindIfEmpty(
  candidate: AssetKind | 'all',
  assets: readonly AssetSummary[],
): AssetKind | 'all' {
  if (candidate === 'all') return 'all';
  return assets.some((a) => a.kind === candidate) ? candidate : 'all';
}

export function resolvePointPickDefaultKind(
  pick: Pick<PointPickState, 'slotId' | 'iconId' | 'assetId' | 'role' | 'text'>,
  assets: readonly AssetSummary[],
  slotMeta?: PointPickSlotMeta,
): AssetKind | 'all' {
  const role = typeof pick.role === 'string' ? pick.role.trim() : '';

  if (pick.iconId || role === '自定义图标' || role === '图标') {
    return fallbackKindIfEmpty('icon', assets);
  }

  if (role === 'Logo' || /logo|徽标|标志|品牌标识|台标/i.test(role)) {
    return fallbackKindIfEmpty('logo', assets);
  }

  if (pick.slotId || role === '配图槽位' || role === '配图容器') {
    if (typeof resolveSlotDefaultKind === 'function') {
      return resolveSlotDefaultKind(
        {
          placeholder: slotMeta?.placeholder || pick.text || role,
          slideLabel: slotMeta?.slideLabel,
          userSource: slotMeta?.userSource,
        },
        assets,
      );
    }
    return 'all';
  }

  if (pick.assetId) {
    const existing = assets.find((a) => a.id === pick.assetId);
    if (existing) return existing.kind;
  }

  return 'all';
}

export function PointEditCapsule({
  pick,
  wrapRef,
  wikis,
  activeWikiId = null,
  slotMeta,
  onSubmit,
  onQuickApplySlotAsset,
  onQuickReplaceIcon,
  onClose,
  onExpandParent,
}: {
  pick: PointPickState;
  wrapRef: RefObject<HTMLDivElement | null>;
  wikis?: WikiSummary[];
  activeWikiId?: string | null;
  slotMeta?: PointPickSlotMeta;
  onSubmit(instruction: string, assetRefs?: StudioAssetRef[]): void;
  onQuickApplySlotAsset?(slotId: string, asset: AssetSummary): Promise<boolean> | void;
  onQuickReplaceIcon?(pick: PointPickState, asset: Pick<AssetSummary, 'id' | 'name'>): Promise<boolean> | void;
  onClose(): void;
  onExpandParent(): void;
}) {
  const [value, setValue] = useState('');
  const [multiline, setMultiline] = useState(false);
  const [selectedAsset, setSelectedAsset] = useState<AssetSummary | null>(null);
  const [selectedBuiltinIcon, setSelectedBuiltinIcon] = useState<BuiltinIconSummary | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [quickApplying, setQuickApplying] = useState(false);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const compositionEnd = useRef<number | null>(null);
  const quickApplyingRef = useRef(false);
  const mountedRef = useRef(true);
  const prevTargetIdentityRef = useRef<string | null>(null);
  const mentionEditorRef = useRef<InlineAttachmentEditorHandle | null>(null);

  mentionEditorRef.current = {
    focus() {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch {
        /* ignore non-browser test stubs */
      }
    },
    isCaretAtStart() {
      const el = inputRef.current;
      if (!el) return true;
      return el.selectionStart === 0 && el.selectionEnd === 0;
    },
    isCaretAtEnd() {
      const el = inputRef.current;
      if (!el) return true;
      return el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
    },
  };

  // Note: typeof checks stay constant in runtime while remaining compatible with lightweight VM tests.
  const assetLib =
    typeof useOptionalAssetLibraryContext === 'function' ? useOptionalAssetLibraryContext() : null;
  const libraryAssets = assetLib?.assets ?? EMPTY_ASSETS;

  const mention =
    typeof useAssetMention === 'function'
      ? useAssetMention({
          editorRef: mentionEditorRef,
          text: value,
          disabled: pickerOpen || quickApplying,
          activeWikiId,
          wikis,
          placement: 'bottom',
          maxItems: 8,
          onSelectAsset(asset, nextText) {
            setSelectedBuiltinIcon(null);
            setSelectedAsset(asset);
            setValue(nextText);
          },
        })
      : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // StudioPage keys the draft by anchorId. Expanding or moving the anchor keeps the same draft,
  // while switching the picked target clears any temporary staged asset chip.
  const targetPathKey = pick.elementPath.join('.');
  const targetIdentityKey = `${pick.slideId ?? ''}:${targetPathKey}:${pick.slotId ?? ''}:${pick.iconId ?? ''}:${pick.assetId ?? ''}`;

  useEffect(() => {
    if (prevTargetIdentityRef.current !== null && prevTargetIdentityRef.current !== targetIdentityKey) {
      setSelectedAsset(null);
      setSelectedBuiltinIcon(null);
      setPickerOpen(false);
      mention?.dismiss();
    }
    prevTargetIdentityRef.current = targetIdentityKey;
  }, [targetIdentityKey]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const id = window.requestAnimationFrame(() => el.focus());
    return () => window.cancelAnimationFrame(id);
  }, [targetPathKey]);

  // Guard Escape when AssetMentionMenu is visible even if focus left the textarea.
  const mentionOpen = Boolean(mention?.isOpen);
  useEffect(() => {
    if (!mentionOpen || pickerOpen || typeof window === 'undefined') return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (typeof document !== 'undefined' && document.querySelector('.ast-modal-backdrop')) return;
      e.preventDefault();
      mention?.dismiss();
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [mentionOpen, pickerOpen]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = '0px';
    const nextH = Math.min(96, Math.max(20, el.scrollHeight));
    el.style.height = `${nextH}px`;
    setMultiline(nextH > 26);
  }, [value, selectedAsset, selectedBuiltinIcon]);

  const showAssetButton = shouldShowPointAssetTrigger(pick);
  const isSlotFastPath = Boolean(isPointSlotQuickTarget(pick) && onQuickApplySlotAsset);
  const isIconTarget = isPointIconQuickTarget(pick);
  const isIconFastPath = Boolean(isIconTarget && onQuickReplaceIcon);
  const selectedIconName = (uiLocale() === 'en' ? selectedBuiltinIcon?.nameEn : selectedBuiltinIcon?.name) ?? '';
  const hasStagedSelection = Boolean(selectedAsset || selectedBuiltinIcon);
  const trimmedValue = value.trim();
  const isQuickApplyMode = Boolean(
    !trimmedValue &&
      ((selectedAsset && (isSlotFastPath || isIconFastPath)) ||
        (selectedBuiltinIcon && isIconFastPath)),
  );
  const canSubmit = Boolean(!quickApplying && (trimmedValue || hasStagedSelection));

  const safeSelectedThumb =
    selectedAsset && typeof resolveSafeAssetUrl === 'function'
      ? resolveSafeAssetUrl(selectedAsset.thumbUrl || selectedAsset.rawUrl)
      : '';

  const defaultPickerKind = pickerOpen
    ? resolvePointPickDefaultKind(pick, libraryAssets, slotMeta)
    : 'all';

  const placeholderText = hasStagedSelection
    ? isQuickApplyMode
      ? tr('补充说明，或回车直接替换')
      : tr('补充调整说明，或回车替换')
    : pick.partId
      ? tr('例如：改为 120，并同步关联指标')
      : pick.blockId
        ? tr('例如：标题改成…')
        : isIconFastPath
          ? tr('输入修改指令，或 @ 选图标')
          : showAssetButton
            ? tr('怎么改这里，或 @ 选素材')
            : tr('怎么改这里…');

  const handleOpenPicker = () => {
    if (quickApplyingRef.current) return;
    mention?.dismiss();
    setPickerOpen(true);
  };

  const handlePickerSelect = (assets: AssetSummary[]) => {
    const chosen = assets[0];
    if (chosen) {
      setSelectedBuiltinIcon(null);
      setSelectedAsset(chosen);
      if (typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            inputRef.current?.focus();
          });
        });
      }
    }
  };

  const handleBuiltinIconSelect = (icon: BuiltinIconSummary) => {
    if (!icon) return;
    setSelectedAsset(null);
    setSelectedBuiltinIcon(icon);
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          inputRef.current?.focus();
        });
      });
    }
  };

  const handleSubmit = async () => {
    if (quickApplyingRef.current) return;
    if (mention?.selectActive()) return;
    const trimmed = value.trim();

    if (selectedBuiltinIcon && !trimmed && isIconFastPath && onQuickReplaceIcon) {
      quickApplyingRef.current = true;
      setQuickApplying(true);
      try {
        await onQuickReplaceIcon(pick, selectedBuiltinIcon);
      } finally {
        quickApplyingRef.current = false;
        if (mountedRef.current) setQuickApplying(false);
      }
      return;
    }

    if (selectedAsset && !trimmed) {
      if (isSlotFastPath && onQuickApplySlotAsset && pick.slotId) {
        quickApplyingRef.current = true;
        setQuickApplying(true);
        try {
          await onQuickApplySlotAsset(pick.slotId, selectedAsset);
        } finally {
          quickApplyingRef.current = false;
          if (mountedRef.current) setQuickApplying(false);
        }
        return;
      }
      if (isIconFastPath && onQuickReplaceIcon) {
        quickApplyingRef.current = true;
        setQuickApplying(true);
        try {
          await onQuickReplaceIcon(pick, selectedAsset);
        } finally {
          quickApplyingRef.current = false;
          if (mountedRef.current) setQuickApplying(false);
        }
        return;
      }
    }

    if (selectedBuiltinIcon) {
      const refItem: StudioAssetRef = {
        assetId: selectedBuiltinIcon.id,
        name: selectedIconName,
        kind: 'icon',
        scope: 'global',
        wikiId: null,
      };
      onSubmit(trimmed || tr('替换为内置图标「{0}」', selectedIconName), [refItem]);
      return;
    }

    if (selectedAsset) {
      const refItem: StudioAssetRef =
        typeof assetToStudioRef === 'function'
          ? assetToStudioRef(selectedAsset)
          : {
              assetId: selectedAsset.id,
              name: selectedAsset.name,
              kind: selectedAsset.kind,
              scope: selectedAsset.scope,
              wikiId: selectedAsset.wikiId ?? null,
            };
      onSubmit(trimmed || tr('替换为该素材'), [refItem]);
      return;
    }

    if (trimmed) {
      onSubmit(trimmed);
    }
  };

  // Keep short text readable, including its role tag if the input flips above.
  // For tall regions (charts, containers), stay next to the original click.
  const inline = !pick.blockId && pick.rect.height <= 80;
  const tagSpace = 28;
  const tagAbove = pick.rect.top >= tagSpace + 8;
  const anchor = inline
    ? {
        left: pick.clickX,
        top: pick.rect.top - (tagAbove ? tagSpace : 0),
        width: 0,
        height: pick.rect.height + tagSpace,
      }
    : { left: pick.clickX, top: pick.clickY, width: 0, height: 0 };

  const capsuleClasses = [
    'studio-point-capsule',
    showAssetButton ? 'has-asset-btn' : '',
    hasStagedSelection ? 'has-asset-chip' : '',
    isQuickApplyMode ? 'is-quick-apply' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      {/* Sleek frosted dark micro-tag on the selected element corner */}
      <CanvasFloat
        className="studio-point-corner"
        wrapRef={wrapRef}
        rect={pick.rect}
        placement="top-start"
        gap={4}
        padding={8}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <span className="studio-point-corner__role">{displayElementRole(pick.role)}</span>
        {pick.parentPath && pick.parentPath.length > 0 && (
          <button
            type="button"
            className="studio-point-corner__expand"
            title={tr('扩大到外层「{0}」', pick.parentRole ? displayElementRole(pick.parentRole) : tr('容器'))}
            onClick={(e) => {
              e.stopPropagation();
              onExpandParent();
            }}
          >
            ↑ {pick.parentRole ? displayElementRole(pick.parentRole) : tr('上层')}
          </button>
        )}
      </CanvasFloat>

      {/* Crisp monochrome anchor pin at exact click point */}
      <div
        className="studio-point-pin"
        style={{ left: `${pick.clickX}px`, top: `${pick.clickY}px` }}
        aria-hidden="true"
      />

      {/* Refined single-row floating input capsule */}
      <CanvasFloat
        className={capsuleClasses}
        wrapRef={wrapRef}
        rect={anchor}
        placement={inline ? 'bottom' : 'right'}
        gap={14}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={`studio-point-capsule__row ${multiline ? 'is-multiline' : ''}`}>
          {showAssetButton && (
            <button
              type="button"
              className={`studio-point-capsule__asset-btn ${pickerOpen || hasStagedSelection ? 'is-active' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={pickerOpen}
              disabled={quickApplying}
              title={isIconFastPath ? tr('从资源库或内置图标库选图标（或键入 @）') : tr('从资源库选素材（或键入 @）')}
              aria-label={isIconFastPath ? tr('从资源库选图标') : tr('从资源库选素材')}
              onClick={handleOpenPicker}
            >
              <RiImage2Line size={14} aria-hidden="true" />
            </button>
          )}

          {selectedBuiltinIcon && (
            <span className="studio-point-capsule__chip" title={tr('内置图标：{0}', selectedIconName)}>
              <button
                type="button"
                className="studio-point-capsule__chip-main"
                aria-haspopup="dialog"
                disabled={quickApplying}
                title={tr('已选内置图标：{0}（点击更换）', selectedIconName)}
                onClick={handleOpenPicker}
              >
                <span className="studio-point-capsule__chip-thumb" aria-hidden="true">
                  <svg
                    viewBox={selectedBuiltinIcon.viewBox || '0 0 24 24'}
                    width={12}
                    height={12}
                    fill="currentColor"
                  >
                    <path d={selectedBuiltinIcon.d} />
                  </svg>
                </span>
                <span className="studio-point-capsule__chip-name">{selectedIconName}</span>
              </button>
              <button
                type="button"
                className="studio-point-capsule__chip-rm"
                disabled={quickApplying}
                title={tr('移除已选图标')}
                aria-label={tr('移除图标 {0}', selectedIconName)}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedBuiltinIcon(null);
                  inputRef.current?.focus();
                }}
              >
                <RiCloseLine size={12} aria-hidden="true" />
              </button>
            </span>
          )}

          {selectedAsset && (
            <span className="studio-point-capsule__chip" title={selectedAsset.name}>
              <button
                type="button"
                className="studio-point-capsule__chip-main"
                aria-haspopup="dialog"
                disabled={quickApplying}
                title={tr('已选素材：{0}（点击更换）', selectedAsset.name)}
                onClick={handleOpenPicker}
              >
                <span
                  className={`studio-point-capsule__chip-thumb ${
                    selectedAsset.kind === 'logo' && selectedAsset.logoVariant === 'dark-bg'
                      ? 'is-dark-logo'
                      : ''
                  }`}
                  aria-hidden="true"
                >
                  {safeSelectedThumb ? (
                    <img src={safeSelectedThumb} alt="" decoding="async" />
                  ) : (
                    <RiImage2Line size={11} />
                  )}
                </span>
                <span className="studio-point-capsule__chip-name">{selectedAsset.name}</span>
              </button>
              <button
                type="button"
                className="studio-point-capsule__chip-rm"
                disabled={quickApplying}
                title={tr('移除已选素材')}
                aria-label={tr('移除素材 {0}', selectedAsset.name)}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedAsset(null);
                  inputRef.current?.focus();
                }}
              >
                <RiCloseLine size={12} aria-hidden="true" />
              </button>
            </span>
          )}

          <textarea
            ref={inputRef}
            rows={1}
            value={value}
            disabled={quickApplying}
            placeholder={placeholderText}
            aria-label={tr('输入局部修改指令')}
            className="studio-point-capsule__input"
            onChange={(e) => {
              const nextVal = e.target.value;
              setValue(nextVal);
              mention?.onChange(nextVal, { isComposing: composing.current });
            }}
            onCompositionStart={() => {
              composing.current = true;
              compositionEnd.current = null;
            }}
            onCompositionEnd={(e) => {
              composing.current = false;
              compositionEnd.current = e.timeStamp;
            }}
            onKeyUp={() => {
              compositionEnd.current = null;
            }}
            onBlur={() => {
              composing.current = false;
              compositionEnd.current = null;
            }}
            onKeyDown={(e) => {
              const isIme =
                composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;
              const justCommitted =
                compositionEnd.current !== null &&
                Math.abs(e.timeStamp - compositionEnd.current) <= IME_COMMIT_WINDOW_MS;

              // While @ mention palette is open, Escape / arrows / Enter / Tab belong to the palette first.
              if (mention?.isOpen) {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  if (isIme) return;
                  if (e.repeat || justCommitted) {
                    e.preventDefault();
                    return;
                  }
                  mention.onKeyDown(e);
                  return;
                }
                if (
                  !e.shiftKey &&
                  !e.metaKey &&
                  !e.ctrlKey &&
                  !e.altKey &&
                  (e.key === 'ArrowDown' ||
                    e.key === 'ArrowUp' ||
                    e.key === 'Enter' ||
                    e.key === 'Tab')
                ) {
                  if (isIme) return;
                  if (e.key === 'Enter' && (e.repeat || justCommitted)) {
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                  }
                  if (mention.onKeyDown(e)) {
                    e.stopPropagation();
                    return;
                  }
                }
              }

              // Backspace at empty text removes the staged mini asset/icon chip cleanly.
              if (
                e.key === 'Backspace' &&
                !value &&
                hasStagedSelection &&
                !quickApplying &&
                !isIme &&
                !e.repeat &&
                !e.shiftKey &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey
              ) {
                e.preventDefault();
                setSelectedAsset(null);
                setSelectedBuiltinIcon(null);
                return;
              }

              if (e.key !== 'Escape' && (e.key !== 'Enter' || e.shiftKey)) return;
              // Never dismiss capsule while AssetPickerModal is stacked above it.
              if (e.key === 'Escape' && pickerOpen) return;
              // A candidate-confirm/cancel keystroke belongs to the IME, including when the
              // native composing flag clears early. Don't let Escape reach the window listener.
              e.stopPropagation();
              if (isIme) return;
              e.preventDefault();
              if (e.repeat || justCommitted) return;
              if (e.key === 'Enter') {
                void handleSubmit();
              } else {
                onClose();
              }
            }}
          />

          <button
            type="button"
            className={`studio-point-capsule__send ${isQuickApplyMode ? 'is-quick' : ''}`}
            disabled={!canSubmit}
            title={
              isQuickApplyMode
                ? isSlotFastPath
                  ? tr('直接替换槽位配图 (Enter)')
                  : tr('直接替换图标，保留尺寸与主题色 (Enter)')
                : tr('发送修改 (Enter)')
            }
            aria-label={isQuickApplyMode ? tr('直接替换') : tr('发送修改')}
            onClick={() => void handleSubmit()}
          >
            {quickApplying ? (
              <RiLoader4Line size={13} className="studio-spin" aria-hidden="true" />
            ) : isQuickApplyMode ? (
              <span>{tr('直接替换')}</span>
            ) : (
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="12" y1="19" x2="12" y2="5" />
                <polyline points="5 12 12 5 19 12" />
              </svg>
            )}
          </button>
        </div>

        {mention?.menu}
      </CanvasFloat>

      {pickerOpen && typeof AssetPickerModal !== 'undefined' && (
        <AssetPickerModal
          open={pickerOpen}
          mode="single"
          title={
            isIconTarget
              ? tr('选择图标')
              : pick.slotId
                ? tr('从资源库替换配图')
                : tr('从资源库选择素材')
          }
          subtitle={
            pick.role
              ? tr('目标元素：{0}{1}', displayElementRole(pick.role), pick.text ? ` · ${pick.text.slice(0, 24)}` : '')
              : undefined
          }
          wikis={wikis}
          activeWikiId={activeWikiId}
          defaultKind={defaultPickerKind}
          allowBuiltinIcons={isIconTarget}
          defaultSourceTab={
            selectedBuiltinIcon || (pick.iconId && pick.iconId.startsWith('builtin:'))
              ? 'builtin'
              : 'library'
          }
          onSelectBuiltinIcon={handleBuiltinIconSelect}
          initialSelectedIds={
            selectedAsset ? [selectedAsset.id] : pick.assetId ? [pick.assetId] : undefined
          }
          zIndex={POINT_PICKER_MODAL_Z_INDEX}
          onSelect={handlePickerSelect}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </>
  );
}
