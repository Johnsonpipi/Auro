import { countNoun, tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import { RiAddLine, RiCheckLine, RiCloseLine, RiSearchLine, RiShapesLine } from '@remixicon/react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  AssetKind,
  AssetScope,
  AssetSummary,
  BuiltinIconSummary,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { isOverlayElementVisible } from '../../shared/overlayGuard';
import { OverviewSearch, SegmentedTabs } from '../shared/OverviewControls';
import { useStudioTheme } from '../studio/studioTheme';
import { AssetBrowser } from './AssetBrowser';
import { useOptionalAssetLibraryContext } from './AssetLibraryContext';
import { AssetUploadModal, type StagedUploadItem } from './AssetUploadModal';
import type { AssetKindTab } from './assetUrl';

type PickerSourceTab = 'library' | 'builtin';

const BUILTIN_ICON_CATEGORY_TABS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'all', get label() { return tr('全部'); } },
  { id: 'business', get label() { return tr('商业'); } },
  { id: 'tech', get label() { return tr('科技'); } },
  { id: 'security', get label() { return tr('安全'); } },
  { id: 'data', get label() { return tr('数据'); } },
  { id: 'product', get label() { return tr('产品'); } },
  { id: 'workflow', get label() { return tr('流程'); } },
  { id: 'communication', get label() { return tr('沟通'); } },
  { id: 'people', get label() { return tr('团队'); } },
  { id: 'media', get label() { return tr('媒体'); } },
  { id: 'general', get label() { return tr('通用'); } },
];

const PICKER_TOP_OVERLAY_SELECTOR = [
  '.ast-select-menu',
  '.ast-modal-backdrop',
  '.ant-modal-wrap:not([style*="display: none"])',
  '.ant-modal-root .ant-modal',
  '.ant-popover:not(.ant-popover-hidden)',
  '.ant-dropdown:not(.ant-dropdown-hidden)',
  '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
].join(', ');

function getOverlayStackZIndex(el: Element): number {
  let cur: Element | null = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const z = Number.parseInt(window.getComputedStyle(cur).zIndex || '', 10);
    if (Number.isFinite(z)) return z;
    cur = cur.parentElement;
  }
  return 0;
}

export interface AssetPickerModalProps {
  open: boolean;
  mode?: 'single' | 'multi';
  title?: string;
  subtitle?: string;
  wikis?: WikiSummary[];
  activeWikiId?: string | null;
  defaultKind?: AssetKind | 'all' | 'media';
  lockScope?: { scope: AssetScope; wikiId?: string | null };
  initialSelectedIds?: string[];
  allowUpload?: boolean;
  /** Enable the two-segment switcher (`我的资源库` | `内置图标`) when in single-select mode. */
  allowBuiltinIcons?: boolean;
  /** Initial active tab when `allowBuiltinIcons` is enabled (defaults to `'library'`). */
  defaultSourceTab?: PickerSourceTab;
  /** Callback invoked when the user chooses a curated offline built-in icon. */
  onSelectBuiltinIcon?: (icon: BuiltinIconSummary) => void;
  /** Optional backdrop z-index override when launched above an AntD Modal or Drawer. */
  zIndex?: number;
  onSelect: (assets: AssetSummary[]) => void;
  onClose: () => void;
}

export const AssetPickerModal = memo(function AssetPickerModal({
  open,
  mode = 'single',
  title,
  subtitle,
  wikis = [],
  activeWikiId = null,
  defaultKind = 'all',
  lockScope,
  initialSelectedIds,
  allowUpload = true,
  allowBuiltinIcons = false,
  defaultSourceTab = 'library',
  onSelectBuiltinIcon,
  zIndex,
  onSelect,
  onClose,
}: AssetPickerModalProps) {
  useUiLocale();
  const studioTheme = useStudioTheme();
  const assetLib = useOptionalAssetLibraryContext();
  const dialogRef = useRef<HTMLDivElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const closedBySelectRef = useRef(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [stagedItems, setStagedItems] = useState<StagedUploadItem[]>([]);
  const initialSelectedKey = useMemo(
    () => (initialSelectedIds ? initialSelectedIds.join('\u0000') : ''),
    [initialSelectedIds],
  );
  const hadInitialSelection = Boolean(initialSelectedIds && initialSelectedIds.length > 0);
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    initialSelectedIds ? Array.from(new Set(initialSelectedIds)) : [],
  );
  const [sourceTab, setSourceTab] = useState<PickerSourceTab>(() =>
    allowBuiltinIcons && mode === 'single' ? defaultSourceTab : 'library',
  );
  const [builtinQuery, setBuiltinQuery] = useState('');
  const [builtinCategory, setBuiltinCategory] = useState<string>('all');
  const [builtinIcons, setBuiltinIcons] = useState<BuiltinIconSummary[]>([]);
  const [builtinLoading, setBuiltinLoading] = useState(false);
  const builtinReqSeqRef = useRef(0);
  const showBuiltinSwitch = Boolean(allowBuiltinIcons && mode === 'single');
  const resolvedModalDefaultKind: AssetKind | 'auto' =
    defaultKind === 'logo' ||
    defaultKind === 'icon' ||
    defaultKind === 'product' ||
    defaultKind === 'photo' ||
    defaultKind === 'illustration'
      ? defaultKind
      : defaultKind === 'media'
        ? 'photo'
        : 'auto';
  const [uploadDefaultKind, setUploadDefaultKind] = useState<AssetKind | 'auto'>(
    resolvedModalDefaultKind,
  );

  useEffect(() => {
    if (open) {
      setSourceTab(showBuiltinSwitch ? defaultSourceTab : 'library');
    }
  }, [open, showBuiltinSwitch, defaultSourceTab]);

  useEffect(() => {
    if (!open) {
      setSelectedIds([]);
      return;
    }
    setSelectedIds(initialSelectedIds ? Array.from(new Set(initialSelectedIds)) : []);
    // Sync whenever the modal opens or initialSelectedIds content changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialSelectedKey]);

  const selectedAssets = useMemo<AssetSummary[]>(() => {
    if (!assetLib || selectedIds.length === 0) return [];
    const out: AssetSummary[] = [];
    for (const id of selectedIds) {
      const found = assetLib.assetById.get(id);
      if (found) out.push(found);
    }
    return out;
  }, [assetLib, selectedIds]);

  useEffect(() => {
    if (!open) {
      setUploadOpen(false);
      setStagedItems([]);
      setBuiltinQuery('');
      setBuiltinCategory('all');
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      const closedBySelect = closedBySelectRef.current;
      closedBySelectRef.current = false;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => {
          if (
            closedBySelect &&
            document.activeElement &&
            document.activeElement !== document.body &&
            document.activeElement !== document.documentElement
          ) {
            return;
          }
          prev.focus();
        });
      }
      return;
    }
    closedBySelectRef.current = false;
    if (!prevFocusRef.current) {
      prevFocusRef.current = document.activeElement as HTMLElement | null;
    }
    requestAnimationFrame(() => dialogRef.current?.focus());

    const onKeyDown = (e: KeyboardEvent) => {
      if (uploadOpen) return;
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const selfZ = zIndex ?? 58;
      const stacked = document.querySelectorAll(PICKER_TOP_OVERLAY_SELECTOR);
      for (let i = 0; i < stacked.length; i += 1) {
        const node = stacked[i];
        if (!isOverlayElementVisible(node)) continue;
        if (getOverlayStackZIndex(node) > selfZ) return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, uploadOpen, zIndex, onClose]);

  // Fetch offline built-in icons whenever the Built-in Icons tab is active or filters change
  useEffect(() => {
    if (!open || !showBuiltinSwitch || sourceTab !== 'builtin') return;
    if (typeof api.assetListBuiltinIcons !== 'function') {
      setBuiltinIcons([]);
      setBuiltinLoading(false);
      return;
    }
    const seq = ++builtinReqSeqRef.current;
    setBuiltinLoading(true);
    const trimmedQuery = builtinQuery.trim();
    api
      .assetListBuiltinIcons({
        query: trimmedQuery || undefined,
        category: builtinCategory === 'all' ? undefined : builtinCategory,
        limit: 360,
      })
      .then((list) => {
        if (builtinReqSeqRef.current !== seq) return;
        setBuiltinIcons(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (builtinReqSeqRef.current !== seq) return;
        setBuiltinIcons([]);
      })
      .finally(() => {
        if (builtinReqSeqRef.current === seq) {
          setBuiltinLoading(false);
        }
      });
  }, [open, showBuiltinSwitch, sourceTab, builtinQuery, builtinCategory]);

  const handlePickBuiltinIcon = useCallback(
    (icon: BuiltinIconSummary) => {
      closedBySelectRef.current = true;
      onSelectBuiltinIcon?.(icon);
      onClose();
    },
    [onSelectBuiltinIcon, onClose],
  );

  const sourceTabItems = useMemo(
    () => [
      { value: 'library' as const, label: tr('我的资源库') },
      { value: 'builtin' as const, label: tr('内置图标') },
    ],
    [uiLocale()],
  );

  const handlePickSingle = useCallback(
    (asset: AssetSummary) => {
      closedBySelectRef.current = true;
      onSelect([asset]);
      onClose();
    },
    [onSelect, onClose],
  );

  const handlePickMulti = useCallback(
    (assets: AssetSummary[]) => {
      if (assets.length === 0 && !hadInitialSelection) return;
      closedBySelectRef.current = true;
      onSelect(assets);
      onClose();
    },
    [hadInitialSelection, onSelect, onClose],
  );

  const openUpload = useCallback(
    (kind?: AssetKind) => {
      setStagedItems([]);
      setUploadDefaultKind(kind ?? resolvedModalDefaultKind);
      setUploadOpen(true);
    },
    [resolvedModalDefaultKind],
  );

  if (!open) return null;

  const baseZ = zIndex ?? 58;
  const resolvedTitle =
    title ?? (mode === 'multi' ? tr('从资源库选择素材') : tr('从资源库选用图片'));
  const resolvedDefaultKind: AssetKindTab | AssetKind = defaultKind;

  const content = (
    <>
      <div
        className="ast-modal-backdrop studio-theme-scope studio-theme-portal"
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={zIndex !== undefined ? { ...studioTheme.contrastStyle, zIndex } : studioTheme.contrastStyle}
        onMouseDown={(e) => {
          if (
            e.target === e.currentTarget &&
            !uploadOpen &&
            !document.querySelector('.ast-select-menu')
          ) {
            onClose();
          }
        }}
      >
        <div
          ref={dialogRef}
          className="ast-modal ast-modal--picker"
          data-appearance={studioTheme.appearance}
          data-theme-id={studioTheme.themeId}
          style={studioTheme.contrastStyle}
          role="dialog"
          aria-modal="true"
          aria-label={resolvedTitle}
          tabIndex={-1}
        >
          <header className="ast-modal__head">
            <div className="ast-modal__title-wrap">
              <h2 className="ast-modal__title">{resolvedTitle}</h2>
              {subtitle && <span className="ast-modal__sub">{subtitle}</span>}
            </div>
            <div className="ast-modal__head-acts">
              {allowUpload && (!showBuiltinSwitch || sourceTab === 'library') && (
                <button type="button" className="ast-modal-btn" onClick={() => openUpload()}>
                  <RiAddLine size={14} aria-hidden="true" />
                  <span>{tr('上传新素材')}</span>
                </button>
              )}
              <button
                type="button"
                className="ast-modal__close"
                aria-label={tr('关闭选图弹窗')}
                onClick={onClose}
              >
                <RiCloseLine size={17} />
              </button>
            </div>
          </header>

          {showBuiltinSwitch && (
            <div className="ast-picker-source-bar">
              <SegmentedTabs<PickerSourceTab>
                label={tr('选择素材来源')}
                items={sourceTabItems}
                value={sourceTab}
                onChange={setSourceTab}
              />
            </div>
          )}

          <div className="ast-picker-body">
            {showBuiltinSwitch && sourceTab === 'builtin' ? (
              <div className="ast-builtin-pane">
                <div className="ast-builtin-toolbar">
                  <OverviewSearch
                    label={tr('搜索内置图标')}
                    placeholder={tr('搜索内置图标（如：安全、增长、rocket）…')}
                    value={builtinQuery}
                    onChange={setBuiltinQuery}
                    shortcut={false}
                  />
                  <div className="ast-builtin-cats" role="group" aria-label={tr('按图标分类筛选')}>
                    {BUILTIN_ICON_CATEGORY_TABS.map((cat) => {
                      const active = builtinCategory === cat.id;
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          className={`ast-tag-pill ${active ? 'is-active' : ''}`}
                          aria-pressed={active}
                          onClick={() => setBuiltinCategory(cat.id)}
                        >
                          <span>{cat.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {builtinLoading && builtinIcons.length === 0 ? (
                  <div className="ast-empty-minimal ast-empty-minimal--compact" role="status">
                    <span className="ast-empty-minimal__ico" aria-hidden="true">
                      <RiShapesLine size={22} />
                    </span>
                    <h3 className="ast-empty-minimal__title">{tr('正在加载内置图标…')}</h3>
                  </div>
                ) : builtinIcons.length > 0 ? (
                  <div className="ast-builtin-grid" role="list" aria-label={tr('内置图标列表')}>
                    {builtinIcons.map((icon) => (
                      <button
                        key={icon.id}
                        type="button"
                        role="listitem"
                        className="ast-builtin-card"
                        title={uiLocale() === 'en' ? icon.nameEn : `${icon.name} (${icon.nameEn})`}
                        onClick={() => handlePickBuiltinIcon(icon)}
                      >
                        <span className="ast-builtin-card__ico" aria-hidden="true">
                          <svg
                            viewBox={icon.viewBox || '0 0 24 24'}
                            width={22}
                            height={22}
                            fill="currentColor"
                          >
                            <path d={icon.d} />
                          </svg>
                        </span>
                        <span className="ast-builtin-card__name">{uiLocale() === 'en' ? icon.nameEn : icon.name}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="ast-empty-minimal ast-empty-minimal--compact">
                    <span className="ast-empty-minimal__ico" aria-hidden="true">
                      {builtinQuery.trim() || builtinCategory !== 'all' ? (
                        <RiSearchLine size={22} />
                      ) : (
                        <RiShapesLine size={22} />
                      )}
                    </span>
                    <h3 className="ast-empty-minimal__title">
                      {builtinQuery.trim() || builtinCategory !== 'all'
                        ? tr('无匹配内置图标')
                        : tr('暂无内置图标')}
                    </h3>
                    <p className="ast-empty-minimal__desc">
                      {builtinQuery.trim() || builtinCategory !== 'all'
                        ? tr('试试其他中英文关键词，或切换分类')
                        : tr('离线图标库暂未就绪，可切回「我的资源库」选用自定义图标')}
                    </p>
                    {(builtinQuery.trim() || builtinCategory !== 'all') && (
                      <div className="ast-empty-minimal__acts">
                        <button
                          type="button"
                          className="ast-action-btn"
                          onClick={() => {
                            setBuiltinQuery('');
                            setBuiltinCategory('all');
                          }}
                        >
                          <span>{tr('重置筛选')}</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <AssetBrowser
                mode={mode === 'multi' ? 'pick-multi' : 'pick-single'}
                wikis={wikis}
                activeWikiId={activeWikiId}
                initialKind={resolvedDefaultKind}
                lockScope={lockScope}
                selectedIds={mode === 'multi' ? selectedIds : initialSelectedIds}
                onSelectedIdsChange={mode === 'multi' ? setSelectedIds : undefined}
                hidePickBar={mode === 'multi'}
                compact
                searchShortcut={false}
                persistState={false}
                showBrandStrip={false}
                modalZIndex={baseZ + 1}
                onPick={handlePickSingle}
                onPickMulti={handlePickMulti}
                onUploadClick={allowUpload ? openUpload : undefined}
              />
            )}
          </div>

          {mode === 'multi' && (
            <footer className="ast-modal__foot ast-picker-foot">
              <span
                className={`ast-picker-foot__info${selectedAssets.length > 0 ? ' has-selection' : ''}`}
                aria-live="polite"
              >
                {tr('已选择')} <strong>{selectedAssets.length}</strong> {countNoun('项素材', selectedAssets.length)}
              </span>
              <div className="ast-modal__foot-group">
                {selectedAssets.length > 0 && (
                  <button
                    type="button"
                    className="ast-modal-btn ast-modal-btn--ghost"
                    onClick={() => setSelectedIds([])}
                  >
                    {tr('清空选择')}
                  </button>
                )}
                <button type="button" className="ast-modal-btn" onClick={onClose}>
                  {tr('取消')}
                </button>
                <button
                  type="button"
                  className="ast-modal-btn ast-modal-btn--ink"
                  disabled={selectedAssets.length === 0 && !hadInitialSelection}
                  onClick={() => handlePickMulti(selectedAssets)}
                >
                  <RiCheckLine size={14} aria-hidden="true" />
                  <span>
                    {selectedAssets.length === 0 && hadInitialSelection
                      ? tr('清空已选素材')
                      : tr('确认选用{0}', selectedAssets.length > 0 ? ` (${selectedAssets.length})` : '')}
                  </span>
                </button>
              </div>
            </footer>
          )}
        </div>
      </div>

      {allowUpload && (
        <AssetUploadModal
          open={uploadOpen}
          initialItems={stagedItems}
          wikis={wikis}
          defaultScope={lockScope?.scope ?? (activeWikiId ? 'project' : 'global')}
          defaultWikiId={lockScope?.wikiId ?? activeWikiId ?? null}
          defaultKind={uploadDefaultKind}
          lockScope={lockScope}
          zIndex={baseZ + 2}
          onClose={() => {
            setUploadOpen(false);
            setUploadDefaultKind(resolvedModalDefaultKind);
          }}
          onImported={(res) => {
            if (mode === 'single' && res.added.length === 1 && res.duplicates.length === 0 && res.skipped.length === 0) {
              setUploadOpen(false);
              closedBySelectRef.current = true;
              onSelect([res.added[0]]);
              onClose();
            }
          }}
        />
      )}
    </>
  );

  const portalRoot =
    typeof document !== 'undefined' ? (document.querySelector('.app') ?? document.body) : null;
  return portalRoot ? createPortal(content, portalRoot) : content;
});
