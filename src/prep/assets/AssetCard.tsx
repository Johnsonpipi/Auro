import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAtLine,
  RiCheckLine,
  RiDeleteBinLine,
  RiEyeLine,
  RiFolderOpenLine,
  RiImageLine,
  RiLoader4Line,
  RiMoreFill,
  RiStarFill,
  RiStarLine,
} from '@remixicon/react';
import { Dropdown, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { memo, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import type { AssetSummary } from '../../../electron/types';
import { isWindowsChrome } from '../../shared/platform';
import {
  formatAssetBytes,
  formatAssetDimensions,
  formatAssetRelativeTime,
  isLogoDarkSlot,
  resolveSafeAssetUrl,
  type AssetPreviewBg,
} from './assetUrl';

export const AURO_ASSET_DRAG_MIME = 'application/x-auro-asset-id';
export const AURO_ASSET_DRAG_TEXT_PREFIX = 'auro-asset:';

export type AssetCardMode = 'manage' | 'pick-single' | 'pick-multi';

export interface AssetCardProps {
  asset: AssetSummary;
  viewMode: 'grid' | 'list';
  iconWall?: boolean;
  compact?: boolean;
  mode: AssetCardMode;
  previewBg?: AssetPreviewBg;
  wikiName?: string;
  selected?: boolean;
  /** Enable hover/active multi-select checkbox in `manage` mode. */
  selectable?: boolean;
  /** True while batch multi-select mode is active in `manage` mode. */
  selecting?: boolean;
  /** Enable HTML5 drag-to-canvas-slot in Studio ImageCenter library tab. */
  draggableAsset?: boolean;
  highlighted?: boolean;
  onPrimaryClick(asset: AssetSummary): void;
  onToggleSelect?(asset: AssetSummary): void;
  onOpenDetail?(asset: AssetSummary): void;
  onMentionInChat?(asset: AssetSummary): void;
  onToggleBrandDefault?(asset: AssetSummary): void;
  onOpenInFinder?(asset: AssetSummary): void;
  onDelete?(asset: AssetSummary): void;
  onAssetDragStart?(asset: AssetSummary): void;
  onAssetDragEnd?(): void;
}

export const AssetCard = memo(function AssetCard({
  asset,
  viewMode,
  iconWall = false,
  compact = false,
  mode,
  previewBg = 'checker',
  wikiName,
  selected = false,
  selectable = false,
  selecting = false,
  draggableAsset = false,
  highlighted = false,
  onPrimaryClick,
  onToggleSelect,
  onOpenDetail,
  onMentionInChat,
  onToggleBrandDefault,
  onOpenInFinder,
  onDelete,
  onAssetDragStart,
  onAssetDragEnd,
}: AssetCardProps) {
  const locale = useUiLocale();
  const [imgError, setImgError] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [moreMounted, setMoreMounted] = useState(false);
  const [ctxMenuPos, setCtxMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const draggingRef = useRef(false);
  const moreCloseTimerRef = useRef<number | null>(null);
  const onAssetDragEndRef = useRef(onAssetDragEnd);
  onAssetDragEndRef.current = onAssetDragEnd;

  const safeSrc = resolveSafeAssetUrl(asset.thumbUrl || asset.rawUrl);
  useEffect(() => {
    setImgError(false);
  }, [safeSrc]);

  useEffect(() => {
    return () => {
      if (moreCloseTimerRef.current !== null) {
        window.clearTimeout(moreCloseTimerRef.current);
        moreCloseTimerRef.current = null;
      }
      if (draggingRef.current) {
        draggingRef.current = false;
        onAssetDragEndRef.current?.();
      }
    };
  }, []);

  const handleDragStart = (e: DragEvent<HTMLElement>) => {
    if (!draggableAsset) return;
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData(AURO_ASSET_DRAG_MIME, asset.id);
    e.dataTransfer.setData('text/plain', `${AURO_ASSET_DRAG_TEXT_PREFIX}${asset.id}`);
    draggingRef.current = true;
    setIsDragging(true);
    onAssetDragStart?.(asset);
  };

  const handleDragEnd = () => {
    if (!draggingRef.current && !isDragging) return;
    draggingRef.current = false;
    setIsDragging(false);
    onAssetDragEnd?.();
  };

  const isList = viewMode === 'list';
  const isIconWall = !isList && iconWall;
  const dims = formatAssetDimensions(asset.width, asset.height);
  const sizeText = formatAssetBytes(asset.sizeBytes);
  const relTime = formatAssetRelativeTime(asset.updatedAt);
  const scopeLabel = asset.scope === 'project' ? (wikiName || tr('项目专属')) : tr('全局通用');
  const extLabel = asset.ext.toUpperCase();
  const brandSlotLabel = asset.isBrandDefault
    ? isLogoDarkSlot(asset.logoVariant)
      ? tr('深底默认')
      : tr('浅底默认')
    : null;

  const hasAlpha = Boolean(asset.hasAlpha || asset.ext === 'svg');
  const isDarkBgLogo =
    isLogoDarkSlot(asset.logoVariant) ||
    (asset.kind === 'logo' && asset.recommendedBg === 'dark');

  const stageBgClass = !hasAlpha
    ? 'ast-stage-bg--plinth'
    : previewBg === 'light'
      ? 'ast-stage-bg--light'
      : previewBg === 'dark'
        ? 'ast-stage-bg--dark'
        : `${isList || isIconWall ? 'ast-stage-bg--checker-sm' : 'ast-stage-bg--checker'}${
            isDarkBgLogo ? ' is-dark-logo' : ''
          }`;

  const hasMenu = Boolean(
    onOpenDetail ||
      onMentionInChat ||
      (mode === 'manage' && asset.kind === 'logo' && onToggleBrandDefault) ||
      onOpenInFinder ||
      (mode === 'manage' && onDelete),
  );

  const anyMenuActive = moreMounted || ctxMenuPos !== null;

  // Build AntD menu items lazily only when the user actually activates a menu on this card.
  const menuItems = useMemo<MenuProps['items']>(() => {
    if (!anyMenuActive || !hasMenu) return [];
    return [
      ...(onOpenDetail
        ? [
            {
              key: 'detail',
              icon: <RiEyeLine size={14} />,
              label: tr('查看详情与编辑'),
              onClick: () => onOpenDetail(asset),
            },
          ]
        : []),
      ...(onMentionInChat
        ? [
            {
              key: 'mention',
              icon: <RiAtLine size={14} />,
              label: tr('带入当前对话 (@)'),
              onClick: () => onMentionInChat(asset),
            },
          ]
        : []),
      ...(mode === 'manage' && asset.kind === 'logo' && onToggleBrandDefault
        ? [
            {
              key: 'brand-default',
              icon: asset.isBrandDefault ? <RiStarFill size={14} /> : <RiStarLine size={14} />,
              label: asset.isBrandDefault ? tr('取消默认品牌 Logo') : tr('设为默认品牌 Logo'),
              onClick: () => onToggleBrandDefault(asset),
            },
          ]
        : []),
      ...(onOpenInFinder
        ? [
            {
              key: 'finder',
              icon: <RiFolderOpenLine size={14} />,
              label: isWindowsChrome() ? tr('在资源管理器中显示') : tr('在访达中显示'),
              onClick: () => onOpenInFinder(asset),
            },
          ]
        : []),
      ...(mode === 'manage' && onDelete
        ? [
            { type: 'divider' as const },
            {
              key: 'delete',
              danger: true,
              icon: <RiDeleteBinLine size={14} />,
              label: tr('移至废纸篓…'),
              onClick: () => onDelete(asset),
            },
          ]
        : []),
    ];
  }, [
    anyMenuActive,
    hasMenu,
    asset,
    mode,
    locale,
    onOpenDetail,
    onMentionInChat,
    onToggleBrandDefault,
    onOpenInFinder,
    onDelete,
  ]);

  const handleMoreOpenChange = (nextOpen: boolean) => {
    setMenuOpen(nextOpen);
    if (moreCloseTimerRef.current !== null) {
      window.clearTimeout(moreCloseTimerRef.current);
      moreCloseTimerRef.current = null;
    }
    if (!nextOpen) {
      moreCloseTimerRef.current = window.setTimeout(() => {
        moreCloseTimerRef.current = null;
        setMoreMounted(false);
      }, 220);
    }
  };

  const moreBtnEl = (
    <button
      type="button"
      className="overview-more"
      aria-label={tr('「{0}」更多操作', asset.name)}
      onClick={(e) => {
        e.stopPropagation();
        if (!moreMounted) {
          if (moreCloseTimerRef.current !== null) {
            window.clearTimeout(moreCloseTimerRef.current);
            moreCloseTimerRef.current = null;
          }
          setCtxMenuPos(null);
          setMoreMounted(true);
          setMenuOpen(true);
        }
      }}
    >
      <RiMoreFill size={15} />
    </button>
  );

  const moreButton = hasMenu
    ? moreMounted
      ? (
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            open={menuOpen}
            onOpenChange={handleMoreOpenChange}
            menu={{ items: menuItems }}
          >
            {moreBtnEl}
          </Dropdown>
        )
      : moreBtnEl
    : null;

  const handleCardContextMenu = hasMenu
    ? (e: MouseEvent<HTMLElement>) => {
        e.preventDefault();
        setMenuOpen(false);
        setCtxMenuPos({ x: e.clientX, y: e.clientY });
      }
    : undefined;

  const showHoverBar = !isList && !isIconWall;
  const openDetailAction = onOpenDetail ?? onPrimaryClick;
  const showManageCheckbox = mode === 'manage' && selectable && Boolean(onToggleSelect);
  const isManageSelecting = showManageCheckbox && selecting;
  const isAnyMenuOpen = menuOpen || ctxMenuPos !== null;

  const cardBody = (
    <article
      data-asset-card-id={asset.id}
      draggable={draggableAsset || undefined}
      onDragStart={draggableAsset ? handleDragStart : undefined}
      onDragEnd={draggableAsset ? handleDragEnd : undefined}
      onContextMenu={handleCardContextMenu}
      className={`ast-card ${isList ? 'is-list' : ''} ${isIconWall ? 'is-icon-wall' : ''} ${selected ? 'is-selected' : ''} ${isManageSelecting ? 'is-selecting' : ''} ${draggableAsset ? 'is-draggable' : ''} ${isDragging ? 'is-dragging' : ''} ${highlighted ? 'is-highlighted' : ''} ${isAnyMenuOpen ? 'is-menu-open' : ''}`}
    >
      {isList && showManageCheckbox && (
        <button
          type="button"
          className={`ast-card__list-check ${selected ? 'is-checked' : ''}`}
          aria-label={selected ? tr('取消选中素材「{0}」', asset.name) : tr('选中素材「{0}」', asset.name)}
          aria-pressed={selected}
          onClick={(e) => {
            e.stopPropagation();
            onToggleSelect?.(asset);
          }}
        >
          <RiCheckLine size={10} aria-hidden="true" />
        </button>
      )}

      <div className={`ast-card__plinth ${stageBgClass}`}>
        <button
          type="button"
          className="ast-card__thumb-btn"
          aria-label={
            mode === 'pick-single'
              ? tr('选用素材「{0}」', asset.name)
              : mode === 'pick-multi' || isManageSelecting
                ? tr('{0}素材「{1}」', selected ? tr('取消选中') : tr('选中'), asset.name)
                : tr('查看素材「{0}」详情', asset.name)
          }
          aria-pressed={mode === 'pick-multi' || isManageSelecting ? selected : undefined}
          onClick={() => onPrimaryClick(asset)}
        >
          <span className="ast-card__specimen">
            {safeSrc && !imgError ? (
              <img
                src={safeSrc}
                alt={asset.name}
                loading="lazy"
                decoding="async"
                className={`ast-card__img ${hasAlpha ? 'is-alpha' : 'is-opaque'}`}
                onError={() => setImgError(true)}
              />
            ) : (
              <span className="ast-card__fallback" aria-hidden="true">
                <RiImageLine size={isList ? 16 : 22} />
                {!isList && !isIconWall && <span>{extLabel}</span>}
              </span>
            )}
          </span>
        </button>

        {!isList && !isIconWall && brandSlotLabel && (
          <div className="ast-card__badges">
            <span className="ast-card__brand-pill">
              <RiStarFill size={10} aria-hidden="true" />
              <span>{brandSlotLabel}</span>
            </span>
          </div>
        )}

        {isIconWall && asset.svgTintable && (
          <Tooltip title={tr('单色矢量 SVG，支持随模板主题色自适应')}>
            <span
              className={`ast-card__tint-dot${mode === 'pick-multi' || showManageCheckbox ? ' is-left' : ''}`}
              role="img"
              aria-label={tr('支持主题变色')}
            />
          </Tooltip>
        )}

        {mode === 'pick-multi' && !isList && (
          <span className="ast-card__check" aria-hidden="true">
            <RiCheckLine size={10} />
          </span>
        )}

        {showManageCheckbox && !isList && (
          <button
            type="button"
            className={`ast-card__select-box ${selected ? 'is-checked' : ''}`}
            aria-label={selected ? tr('取消选中素材「{0}」', asset.name) : tr('选中素材「{0}」', asset.name)}
            aria-pressed={selected}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect?.(asset);
            }}
          >
            <RiCheckLine size={10} aria-hidden="true" />
          </button>
        )}

        {showHoverBar && (
          <div className="ast-card__hoverbar" onClick={(e) => e.stopPropagation()}>
            {mode === 'manage' && isManageSelecting ? (
              <>
                <button
                  type="button"
                  className="ast-card__qbtn"
                  onClick={() => openDetailAction(asset)}
                >
                  {tr('详情')}
                </button>
                <button
                  type="button"
                  className={`ast-card__qbtn ${selected ? '' : 'ast-card__qbtn--ink'}`}
                  onClick={() => onToggleSelect?.(asset)}
                >
                  {selected ? tr('取消选中') : tr('选中')}
                </button>
              </>
            ) : mode === 'manage' ? (
              <>
                <button
                  type="button"
                  className="ast-card__qbtn"
                  onClick={() => openDetailAction(asset)}
                >
                  {tr('详情')}
                </button>
                {onMentionInChat ? (
                  <button
                    type="button"
                    className="ast-card__qbtn ast-card__qbtn--ink"
                    onClick={() => onMentionInChat(asset)}
                  >
                    {tr('@ 引用')}
                  </button>
                ) : (
                  asset.kind === 'logo' &&
                  onToggleBrandDefault && (
                    <button
                      type="button"
                      className="ast-card__qbtn"
                      onClick={() => onToggleBrandDefault(asset)}
                    >
                      {asset.isBrandDefault ? tr('取消默认') : tr('设为默认')}
                    </button>
                  )
                )}
              </>
            ) : null}

            {mode === 'pick-single' && (
              <>
                {!compact && onOpenDetail && (
                  <button
                    type="button"
                    className="ast-card__qbtn"
                    onClick={() => onOpenDetail(asset)}
                  >
                    {tr('详情')}
                  </button>
                )}
                {onMentionInChat && (
                  <button
                    type="button"
                    className="ast-card__qbtn"
                    onClick={() => onMentionInChat(asset)}
                  >
                    {tr('@ 引用')}
                  </button>
                )}
                <button
                  type="button"
                  className="ast-card__qbtn ast-card__qbtn--ink"
                  onClick={() => onPrimaryClick(asset)}
                >
                  {tr('选用')}
                </button>
              </>
            )}

            {mode === 'pick-multi' && (
              <>
                {!compact && onOpenDetail && (
                  <button
                    type="button"
                    className="ast-card__qbtn"
                    onClick={() => onOpenDetail(asset)}
                  >
                    {tr('详情')}
                  </button>
                )}
                <button
                  type="button"
                  className={`ast-card__qbtn ${selected ? '' : 'ast-card__qbtn--ink'}`}
                  onClick={() => onPrimaryClick(asset)}
                >
                  {selected ? tr('取消选中') : tr('选中')}
                </button>
              </>
            )}
          </div>
        )}
      </div>

      <div className="ast-card__body">
        <div className="ast-card__row">
          <button
            type="button"
            className="ast-card__title-btn"
            title={`${asset.name}${asset.description ? ` · ${asset.description}` : ''}`}
            onClick={() => onPrimaryClick(asset)}
          >
            {asset.name}
          </button>
          {isList && brandSlotLabel && (
            <span className="ast-card__list-badge">{brandSlotLabel}</span>
          )}
          {!isList && (
            <div className="ast-card__actions" onClick={(e) => e.stopPropagation()}>
              {moreButton}
            </div>
          )}
        </div>

        {isIconWall ? (
          <div className="ast-card__meta">
            <span className="ast-card__scope" title={scopeLabel}>
              {scopeLabel}
            </span>
            <span aria-hidden="true">·</span>
            <span className="ast-card__num">{extLabel}</span>
            {asset.aiStatus === 'pending' && (
              <>
                <span aria-hidden="true">·</span>
                <span className="ast-card__ai-pending" role="status" title={tr('正在后台 AI 识别标签与描述')}>
                  <RiLoader4Line size={11} className="spin" aria-hidden="true" />
                  <span>{tr('识别中')}</span>
                </span>
              </>
            )}
          </div>
        ) : (
          <div className="ast-card__meta">
            <span className="ast-card__scope" title={scopeLabel}>
              {scopeLabel}
            </span>
            <span aria-hidden="true">·</span>
            <span className="ast-card__num">{extLabel}</span>
            {dims ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="ast-card__num">{dims}</span>
              </>
            ) : (
              <>
                <span aria-hidden="true">·</span>
                <span className="ast-card__num">{sizeText}</span>
              </>
            )}
            {isList && dims && (
              <>
                <span aria-hidden="true">·</span>
                <span className="ast-card__num">{sizeText}</span>
              </>
            )}
            {asset.aiStatus === 'pending' && (
              <>
                <span aria-hidden="true">·</span>
                <span className="ast-card__ai-pending" role="status" title={tr('正在后台 AI 识别标签与描述')}>
                  <RiLoader4Line size={11} className="spin" aria-hidden="true" />
                  <span>{tr('识别中')}</span>
                </span>
              </>
            )}
          </div>
        )}
      </div>

      {isList && asset.tags.length > 0 && !compact && (
        <div className="ast-card__list-tags" aria-label={tr('标签')}>
          {asset.tags.slice(0, 3).map((tag) => (
            <span key={tag} className="ast-card__mini-tag">
              #{tag}
            </span>
          ))}
        </div>
      )}

      {isList && (
        <div className="ast-card__list-end" onClick={(e) => e.stopPropagation()}>
          {relTime && !compact && <span className="ast-card__list-time">{relTime}</span>}
          {mode === 'pick-single' && (
            <button
              type="button"
              className="ast-action-btn ast-action-btn--ink"
              onClick={() => onPrimaryClick(asset)}
            >
              {tr('选用')}
            </button>
          )}
          {mode === 'pick-multi' && (
            <button
              type="button"
              className={`ast-action-btn ${selected ? 'ast-action-btn--ink' : ''}`}
              aria-pressed={selected}
              onClick={() => onPrimaryClick(asset)}
            >
              {selected ? tr('已选') : tr('选择')}
            </button>
          )}
          {onMentionInChat && mode === 'manage' && (
            <button
              type="button"
              className="ast-action-btn"
              onClick={() => onMentionInChat(asset)}
            >
              <RiAtLine size={13} aria-hidden="true" />
              <span>{tr('@ 引用')}</span>
            </button>
          )}
          {moreButton}
        </div>
      )}
    </article>
  );

  if (!ctxMenuPos) return cardBody;
  return (
    <>
      {cardBody}
      <Dropdown
        open
        trigger={['click']}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setCtxMenuPos(null);
        }}
        menu={{
          items: menuItems,
          onClick: () => setCtxMenuPos(null),
        }}
      >
        <span
          aria-hidden="true"
          style={{
            position: 'fixed',
            left: ctxMenuPos.x,
            top: ctxMenuPos.y,
            width: 1,
            height: 1,
            pointerEvents: 'none',
          }}
        />
      </Dropdown>
    </>
  );
});
