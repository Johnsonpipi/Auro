import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowRightUpLine,
  RiAtLine,
  RiCheckLine,
  RiCloseLine,
  RiContrast2Line,
  RiDeleteBinLine,
  RiErrorWarningLine,
  RiFolderOpenLine,
  RiGridLine,
  RiImageLine,
  RiLoader4Line,
  RiLockLine,
  RiMoonLine,
  RiRefreshLine,
  RiSlideshow2Line,
  RiSparkling2Line,
  RiStarFill,
  RiSunLine,
  RiUpload2Line,
} from '@remixicon/react';
import { App as AntApp, Switch, Tooltip } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import type {
  AssetAiSource,
  AssetInlineSvgResult,
  AssetKind,
  AssetReplaceFileSource,
  AssetScope,
  AssetSummary,
  AssetUsageRef,
  IconColorMode,
  LogoVariant,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { isOverlayElementVisible } from '../../shared/overlayGuard';
import { isWindowsChrome } from '../../shared/platform';
import { oneOf, PERSIST_KEYS, usePersistedState } from '../statePersist';
import { useStudioTheme } from '../studio/studioTheme';
import { AssetSelect, type AssetSelectOption } from './AssetSelect';
import {
  ASSET_FILE_INPUT_ACCEPT,
  ASSET_KIND_META,
  ASSET_KIND_ORDER,
  buildSafeInlineSvgDataUrl,
  cleanAssetRpcError,
  formatAssetBytes,
  formatAssetDimensions,
  formatAssetRelativeTime,
  ICON_COLOR_MODE_LABELS,
  isLogoDarkSlot,
  LOGO_VARIANT_LABELS,
  MAX_ASSET_RASTER_BYTES,
  MAX_ASSET_SVG_BYTES,
  resolveSafeAssetUrl,
  type AssetPreviewBg,
} from './assetUrl';

const AI_SOURCE_LABELS: Record<AssetAiSource, string> = {
  get vision() { return tr('视觉识别'); },
  get 'svg-text'() { return tr('矢量语义'); },
  get 'filename-text'() { return tr('名称语义'); },
  get heuristic() { return tr('规则推断'); },
};

const PREVIEW_BGS = ['checker', 'light', 'dark'] as const satisfies readonly AssetPreviewBg[];
const isPreviewBg = oneOf(PREVIEW_BGS);

const DETAIL_TOP_OVERLAY_SELECTOR = [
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

const SVG_TINT_PRESETS: ReadonlyArray<{ id: string; label: string; color: string | null }> = [
  { id: 'orig', get label() { return tr('原色'); }, color: null },
  { id: 'ink', get label() { return tr('曜黑 #18181B'); }, color: '#18181b' },
  { id: 'white', get label() { return tr('纯白 #FFFFFF'); }, color: '#ffffff' },
  { id: 'cobalt', get label() { return tr('钴蓝 #1B4ED8'); }, color: '#1b4ed8' },
  { id: 'emerald', get label() { return tr('翠绿 #007A55'); }, color: '#007a55' },
  { id: 'crimson', get label() { return tr('绯红 #C10007'); }, color: '#c10007' },
  { id: 'amber', get label() { return tr('琥珀 #B45309'); }, color: '#b45309' },
  { id: 'violet', get label() { return tr('紫罗兰 #7C3AED'); }, color: '#7c3aed' },
];

export interface AssetDetailModalProps {
  asset: AssetSummary | null;
  wikis?: WikiSummary[];
  zIndex?: number;
  onClose(): void;
  onUpdated?(asset: AssetSummary): void;
  onDeleted?(assetId: string): void;
  onMentionInChat?(asset: AssetSummary): void;
  onOpenStudioProject?(studioId: string, wikiId?: string | null): void;
}

export const AssetDetailModal = memo(function AssetDetailModal({
  asset,
  wikis = [],
  zIndex,
  onClose,
  onUpdated,
  onDeleted,
  onMentionInChat,
  onOpenStudioProject,
}: AssetDetailModalProps) {
  useUiLocale();
  const { message, modal } = AntApp.useApp();
  const studioTheme = useStudioTheme();
  const dialogRef = useRef<HTMLDivElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const [previewBg, setPreviewBg] = usePersistedState<AssetPreviewBg>(
    PERSIST_KEYS.assetsPreviewBg,
    'checker',
    { validate: isPreviewBg },
  );

  // Editable form fields synced to active asset
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [kind, setKind] = useState<AssetKind>('photo');
  const [logoVariant, setLogoVariant] = useState<LogoVariant>('default');
  const [iconColorMode, setIconColorMode] = useState<IconColorMode>('multicolor');
  const [scope, setScope] = useState<AssetScope>('global');
  const [wikiId, setWikiId] = useState<string>('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');

  const [saving, setSaving] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [togglingBrand, setTogglingBrand] = useState(false);
  const [imgError, setImgError] = useState(false);

  // Monochrome SVG preview state (fetched via assetGetInlineSvg IPC — NEVER mask-image: url(studio://))
  const [inlineSvg, setInlineSvg] = useState<AssetInlineSvgResult | null>(null);
  const [inlineSvgLoading, setInlineSvgLoading] = useState(false);
  const [selectedTint, setSelectedTint] = useState<string | null>(null);

  // On-demand PPT usages
  const [usages, setUsages] = useState<AssetUsageRef[]>([]);
  const [usagesLoading, setUsagesLoading] = useState(false);
  const [usagesError, setUsagesError] = useState<string | null>(null);

  const activeWikis = useMemo(() => wikis.filter((w) => !w.archived), [wikis]);
  const firstActiveWikiIdRef = useRef(activeWikis[0]?.id ?? '');
  firstActiveWikiIdRef.current = activeWikis[0]?.id ?? '';
  const wikiNameMap = useMemo(() => new Map(wikis.map((w) => [w.id, w.name])), [wikis]);

  const kindOptions = useMemo<AssetSelectOption<AssetKind>[]>(
    () => ASSET_KIND_ORDER.map((k) => ({ value: k, label: ASSET_KIND_META[k].label })),
    [uiLocale()],
  );

  const logoVariantOptions = useMemo<AssetSelectOption<LogoVariant>[]>(
    () =>
      (Object.keys(LOGO_VARIANT_LABELS) as LogoVariant[]).map((v) => ({
        value: v,
        label: LOGO_VARIANT_LABELS[v].label,
      })),
    [uiLocale()],
  );

  const iconColorModeOptions = useMemo<AssetSelectOption<IconColorMode>[]>(
    () =>
      (Object.keys(ICON_COLOR_MODE_LABELS) as IconColorMode[]).map((m) => ({
        value: m,
        label: ICON_COLOR_MODE_LABELS[m].label,
      })),
    [uiLocale()],
  );

  const scopeOptions = useMemo<AssetSelectOption<AssetScope>[]>(
    () => [
      { value: 'global', label: tr('全局通用') },
      {
        value: 'project',
        label: activeWikis.length === 0 ? tr('项目专属（暂无项目）') : tr('项目专属'),
        disabled: activeWikis.length === 0,
      },
    ],
    [uiLocale(), activeWikis.length],
  );

  const wikiOptions = useMemo<AssetSelectOption<string>[]>(
    () => activeWikis.map((w) => ({ value: w.id, label: w.name })),
    [activeWikis],
  );

  // Sync form state strictly when opening a new asset or receiving a persisted update from main process
  const assetId = asset?.id ?? null;
  const assetUpdatedAt = asset?.updatedAt ?? null;
  const assetRef = useRef(asset);
  assetRef.current = asset;
  useEffect(() => {
    const cur = assetRef.current;
    if (!cur) return;
    setName(cur.name);
    setDescription(cur.description || '');
    setKind(cur.kind);
    setLogoVariant(cur.logoVariant ?? 'default');
    setIconColorMode(cur.iconColorMode ?? (cur.svgTintable ? 'monochrome' : 'multicolor'));
    setScope(cur.scope);
    setWikiId(cur.wikiId ?? firstActiveWikiIdRef.current);
    setTags(cur.tags ?? []);
    setTagDraft('');
    setImgError(false);
    setSelectedTint(null);
  }, [assetId, assetUpdatedAt]);

  // Focus management & Escape handling
  useEffect(() => {
    if (!assetId) {
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
      return;
    }
    if (!prevFocusRef.current) {
      prevFocusRef.current = document.activeElement as HTMLElement | null;
    }
    requestAnimationFrame(() => dialogRef.current?.focus());

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const selfZ = zIndex ?? 58;
      const stacked = document.querySelectorAll(DETAIL_TOP_OVERLAY_SELECTOR);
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
  }, [assetId, zIndex, onClose]);

  // Load sanitized monochrome SVG when tintable SVG is inspected
  const canPreviewTint = Boolean(
    asset &&
      asset.ext === 'svg' &&
      (asset.svgTintable || (iconColorMode === 'monochrome' && asset.svgMeta?.isSimpleVector !== false)),
  );
  useEffect(() => {
    if (!asset || !canPreviewTint) {
      setInlineSvg(null);
      setInlineSvgLoading(false);
      return;
    }
    let cancelled = false;
    setInlineSvgLoading(true);
    api
      .assetGetInlineSvg(asset.id, { colorMode: 'monochrome' })
      .then((res) => {
        if (!cancelled) setInlineSvg(res);
      })
      .catch(() => {
        if (!cancelled) setInlineSvg(null);
      })
      .finally(() => {
        if (!cancelled) setInlineSvgLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [asset?.id, asset?.sha256, canPreviewTint]);

  // On-demand usage lookup (never called during list render)
  useEffect(() => {
    if (!assetId) {
      setUsages([]);
      setUsagesLoading(false);
      setUsagesError(null);
      return;
    }
    let cancelled = false;
    setUsagesLoading(true);
    setUsagesError(null);
    api
      .assetGetUsages(assetId)
      .then((list) => {
        if (!cancelled) setUsages(Array.isArray(list) ? list : []);
      })
      .catch((err) => {
        if (!cancelled) setUsagesError(cleanAssetRpcError(err));
      })
      .finally(() => {
        if (!cancelled) setUsagesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [assetId]);

  const isDirty = useMemo(() => {
    if (!asset) return false;
    if (name.trim() !== asset.name) return true;
    if (description.trim() !== (asset.description || '').trim()) return true;
    if (kind !== asset.kind) return true;
    if (kind === 'logo' && logoVariant !== (asset.logoVariant ?? 'default')) return true;
    if ((kind === 'icon' || asset.ext === 'svg') && iconColorMode !== (asset.iconColorMode ?? 'multicolor')) {
      return true;
    }
    if (scope !== asset.scope) return true;
    const normalizedWiki = scope === 'project' ? wikiId : null;
    if (normalizedWiki !== (asset.wikiId ?? null)) return true;
    if (tags.length !== asset.tags.length || tags.some((t, i) => t !== asset.tags[i])) return true;
    return false;
  }, [asset, name, description, kind, logoVariant, iconColorMode, scope, wikiId, tags]);

  const commitTagDraft = useCallback((rawInput: string) => {
    const pieces = rawInput
      .split(/[,，\n]/)
      .map((s) => s.trim().slice(0, 32))
      .filter(Boolean);
    if (pieces.length === 0) return;
    setTags((prev) => {
      const next = [...prev];
      const existingLower = new Set(prev.map((t) => t.toLowerCase()));
      for (const p of pieces) {
        if (next.length >= 20) break;
        if (!existingLower.has(p.toLowerCase())) {
          existingLower.add(p.toLowerCase());
          next.push(p);
        }
      }
      return next;
    });
    setTagDraft('');
  }, []);

  const handleSave = useCallback(async () => {
    if (!asset || saving) return;
    const cleanName = name.trim();
    if (!cleanName) {
      message.warning(tr('素材名称不能为空'));
      return;
    }
    if (scope === 'project' && !wikiId) {
      message.warning(tr('请选择归属的项目空间，或切换为全局通用'));
      return;
    }
    const mergedTags = [...tags];
    if (tagDraft.trim()) {
      for (const p of tagDraft.split(/[,，\n]/).map((s) => s.trim().slice(0, 32)).filter(Boolean)) {
        if (mergedTags.length < 20 && !mergedTags.some((t) => t.toLowerCase() === p.toLowerCase())) {
          mergedTags.push(p);
        }
      }
      setTags(mergedTags);
      setTagDraft('');
    }

    setSaving(true);
    try {
      const updated = await api.assetUpdateMeta(asset.id, {
        name: cleanName,
        description: description.trim(),
        kind,
        scope,
        wikiId: scope === 'project' ? wikiId : null,
        tags: mergedTags,
        ...(kind === 'logo' ? { logoVariant } : {}),
        ...(kind === 'icon' || asset.ext === 'svg' ? { iconColorMode } : {}),
      });
      if (updated) {
        onUpdated?.(updated);
        message.success(tr('已保存素材信息'));
      }
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    } finally {
      setSaving(false);
    }
  }, [asset, saving, name, description, kind, logoVariant, iconColorMode, scope, wikiId, tags, tagDraft, message, onUpdated]);

  const handleToggleBrandDefault = useCallback(
    async (enabled: boolean) => {
      if (!asset || togglingBrand) return;
      setTogglingBrand(true);
      try {
        // Persist kind/variant/scope first if the user changed them before toggling default
        if (isDirty) {
          if (scope === 'project' && !wikiId) {
            message.warning(tr('请先选择项目空间'));
            return;
          }
          await api.assetUpdateMeta(asset.id, {
            name: name.trim() || asset.name,
            description: description.trim(),
            kind: 'logo',
            scope,
            wikiId: scope === 'project' ? wikiId : null,
            tags,
            logoVariant,
          });
        }
        const updated = await api.assetSetBrandDefault(asset.id, enabled);
        if (updated) {
          onUpdated?.(updated);
          const slotName = isLogoDarkSlot(updated.logoVariant) ? tr('深底默认 Logo') : tr('浅底默认 Logo');
          message.success(enabled ? tr('已设为{0}{1}', updated.scope === 'project' ? tr('当前项目') : tr('全局'), slotName) : tr('已取消默认品牌 Logo'));
        }
      } catch (err) {
        message.error(cleanAssetRpcError(err));
      } finally {
        setTogglingBrand(false);
      }
    },
    [asset, togglingBrand, isDirty, scope, wikiId, name, description, tags, logoVariant, message, onUpdated],
  );

  const handleDelete = useCallback(() => {
    if (!asset) return;
    const osTrash = isWindowsChrome() ? tr('Windows 回收站') : tr('macOS 废纸篓');
    const shortTrash = isWindowsChrome() ? tr('回收站') : tr('废纸篓');
    const brandNote = asset.isBrandDefault
      ? tr('该素材当前为默认品牌 Logo，删除后将同时取消默认绑定。')
      : '';
    modal.confirm({
      ...(zIndex !== undefined ? { zIndex: zIndex + 20 } : {}),
      title: tr('将「{0}」移至{1}？', asset.name, shortTrash),
      content: tr('{0}{1}仅从资源库移除，已生成的历史 PPT 画面通过快照保留不受影响（原文件将移至{2}，误删可恢复）。', brandNote, brandNote ? ' ' : '', osTrash),
      okText: tr('移至{0}', shortTrash),
      okButtonProps: { danger: true },
      cancelText: tr('取消'),
      onOk: async () => {
        try {
          const res = await api.assetDelete([asset.id]);
          if (res.deleted.length > 0) {
            message.success(tr('已移至{0}', shortTrash));
            onDeleted?.(asset.id);
            onClose();
          }
        } catch (err) {
          message.error(cleanAssetRpcError(err));
        }
      },
    });
  }, [asset, modal, message, onDeleted, onClose]);

  const handleOpenInFinder = useCallback(() => {
    if (!asset) return;
    void api.assetOpenInFinder(asset.id).catch((err) => message.error(cleanAssetRpcError(err)));
  }, [asset, message]);

  const handleReplaceFileSelected = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !asset || replacing) return;
      if (file.size <= 0) {
        message.warning(tr('所选文件内容为空'));
        return;
      }
      const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
      if (isSvg && file.size > MAX_ASSET_SVG_BYTES) {
        message.warning(tr('SVG 文件需在 2 MB 以内'));
        return;
      }
      if (!isSvg && file.size > MAX_ASSET_RASTER_BYTES) {
        message.warning(tr('图片文件需在 20 MB 以内'));
        return;
      }

      setReplacing(true);
      try {
        let nativePath = '';
        try {
          nativePath = api.pathForFile?.(file) || '';
        } catch {
          nativePath = '';
        }
        let source: AssetReplaceFileSource;
        if (nativePath) {
          source = { filePath: nativePath, name: file.name };
        } else if (isSvg) {
          source = { svgText: await file.text(), name: file.name };
        } else {
          source = { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name };
        }

        const updated = await api.assetReplaceFile(asset.id, source);
        if (updated) {
          setImgError(false);
          onUpdated?.(updated);
          message.success(tr('已更新文件，已有 PPT 可在资料面板一键同步'));
        }
      } catch (err) {
        message.error(cleanAssetRpcError(err));
      } finally {
        setReplacing(false);
      }
    },
    [asset, replacing, onUpdated, message],
  );

  const handleAnalyzeAsset = useCallback(async () => {
    if (!asset || analyzing) return;
    setAnalyzing(true);
    try {
      const results = await api.assetAnalyze([asset.id], { force: true });
      const updated = results[0];
      if (updated) {
        onUpdated?.(updated);
        if (updated.aiStatus === 'failed') {
          message.warning(tr('AI 识别未完成，请检查模型服务配置'));
        } else {
          message.success(tr('已完成 AI 语义识别'));
        }
      }
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    } finally {
      setAnalyzing(false);
    }
  }, [asset, analyzing, onUpdated, message]);

  const previewImgSrc = useMemo(() => {
    if (!asset) return '';
    if (canPreviewTint && selectedTint && inlineSvg?.svg) {
      const tinted = buildSafeInlineSvgDataUrl(inlineSvg.svg, selectedTint);
      if (tinted) return tinted;
    }
    return resolveSafeAssetUrl(asset.rawUrl || asset.thumbUrl);
  }, [asset, canPreviewTint, selectedTint, inlineSvg?.svg]);

  if (!asset) return null;

  const stageBgClass =
    previewBg === 'light'
      ? 'ast-stage-bg--light'
      : previewBg === 'dark'
        ? 'ast-stage-bg--dark'
        : 'ast-stage-bg--checker';

  const dims = formatAssetDimensions(asset.width, asset.height) || tr('矢量');
  const scopeDesc =
    scope === 'project'
      ? tr('{0}默认槽', wikiNameMap.get(wikiId) ?? tr('当前项目'))
      : tr('全局默认槽');

  const content = (
    <div
      className="ast-modal-backdrop studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={zIndex !== undefined ? { ...studioTheme.contrastStyle, zIndex } : studioTheme.contrastStyle}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !document.querySelector('.ast-select-menu')) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="ast-modal"
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={studioTheme.contrastStyle}
        role="dialog"
        aria-modal="true"
        aria-label={tr('素材详情 · {0}', asset.name)}
        tabIndex={-1}
      >
        <header className="ast-modal__head">
          <div className="ast-modal__title-wrap">
            <h2 className="ast-modal__title">{asset.name}</h2>
            <span className="ast-badge">{ASSET_KIND_META[asset.kind].shortLabel}</span>
            {asset.isBrandDefault && (
              <span className="ast-badge ast-badge--brand">
                <RiStarFill size={10} aria-hidden="true" />
                {isLogoDarkSlot(asset.logoVariant) ? tr('默认深底 Logo') : tr('默认浅底 Logo')}
              </span>
            )}
          </div>
          <div className="ast-modal__head-acts">
            {onMentionInChat && (
              <button
                type="button"
                className="ast-modal-btn"
                onClick={() => {
                  onMentionInChat(asset);
                  onClose();
                }}
              >
                <RiAtLine size={13} aria-hidden="true" />
                <span>{tr('带入对话')}</span>
              </button>
            )}
            <button
              type="button"
              className="ast-modal__close"
              aria-label={tr('关闭素材详情')}
              onClick={onClose}
            >
              <RiCloseLine size={17} />
            </button>
          </div>
        </header>

        <div className="ast-detail-body">
          {/* Left: 3-State Background & Monochrome SVG Tint Preview Stage */}
          <section className="ast-detail-preview" aria-label={tr('素材预览')}>
            <div className="ast-detail-preview-bar">
              <div className="ast-bg-seg" role="group" aria-label={tr('预览底色切换')}>
                <button
                  type="button"
                  aria-pressed={previewBg === 'checker'}
                  onClick={() => setPreviewBg('checker')}
                >
                  <RiGridLine size={12} aria-hidden="true" />
                  <span>{tr('棋盘格')}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={previewBg === 'light'}
                  onClick={() => setPreviewBg('light')}
                >
                  <RiSunLine size={12} aria-hidden="true" />
                  <span>{tr('亮面')}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={previewBg === 'dark'}
                  onClick={() => setPreviewBg('dark')}
                >
                  <RiMoonLine size={12} aria-hidden="true" />
                  <span>{tr('暗面')}</span>
                </button>
              </div>

              {canPreviewTint && (
                <div className="ast-tint-bar" role="group" aria-label={tr('单色 SVG 主题色预览')}>
                  <span className="ast-tint-bar__label">
                    {inlineSvgLoading ? tr('加载矢量…') : tr('着色预览')}
                  </span>
                  {SVG_TINT_PRESETS.map((preset) => {
                    const active = selectedTint === preset.color;
                    return (
                      <Tooltip key={preset.id} title={preset.label}>
                        <button
                          type="button"
                          className={`ast-tint-swatch ${active ? 'is-active' : ''}`}
                          aria-label={tr('预览着色：{0}', preset.label)}
                          aria-pressed={active}
                          style={{
                            background:
                              preset.color ??
                              'conic-gradient(from 0deg, #1b4ed8, #007a55, #b45309, #c10007, #1b4ed8)',
                          }}
                          onClick={() => {
                            setSelectedTint(preset.color);
                            if (preset.color === '#ffffff' && previewBg === 'light') {
                              setPreviewBg('dark');
                            }
                          }}
                        />
                      </Tooltip>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={`ast-detail-stage ${stageBgClass}`}>
              {previewImgSrc && !imgError ? (
                <img
                  src={previewImgSrc}
                  alt={asset.name}
                  onError={() => setImgError(true)}
                />
              ) : (
                <span className="ast-card__fallback">
                  <RiImageLine size={28} />
                  <span>{tr('无法加载预览')}</span>
                </span>
              )}
            </div>

            {asset.svgMeta?.hasText && (
              <div className="ast-detail-notice" role="note">
                <RiErrorWarningLine size={15} style={{ flex: 'none', marginTop: 1 }} aria-hidden="true" />
                <span>{tr('该 SVG 包含未转曲文字，跨设备渲染时可能出现字体偏移；建议在设计软件中转为轮廓后再导入。')}</span>
              </div>
            )}

            <div className="ast-spec-grid">
              <div className="ast-spec-cell">
                <span>{tr('尺寸')}</span>
                <strong>{dims}</strong>
              </div>
              <div className="ast-spec-cell">
                <span>{tr('格式 / 体积')}</span>
                <strong>
                  {asset.ext.toUpperCase()} · {formatAssetBytes(asset.sizeBytes)}
                </strong>
              </div>
              <div className="ast-spec-cell">
                <span>{tr('更新 / 复用')}</span>
                <strong>
                  {tr('{0} · {1} 次', formatAssetRelativeTime(asset.updatedAt), asset.usageCount)}
                </strong>
              </div>
            </div>
          </section>

          {/* Right: Inline Metadata Editor & Referenced PPTs */}
          <section className="ast-detail-inspector" aria-label={tr('素材元信息与引用')}>
            <div className="ast-field">
              <label className="ast-field__label" htmlFor="ast-detail-name">
                <span>{tr('素材名称')}</span>
                <span className="ast-field__hint">{name.trim().length}/80</span>
              </label>
              <input
                id="ast-detail-name"
                type="text"
                className="ast-input"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && isDirty) {
                    e.preventDefault();
                    void handleSave();
                  }
                }}
              />
            </div>

            <div className="ast-field-row">
              <div className="ast-field">
                <label className="ast-field__label" htmlFor="ast-detail-kind">
                  {tr('分类')}
                </label>
                <AssetSelect<AssetKind>
                  id="ast-detail-kind"
                  size="md"
                  ariaLabel={tr('分类')}
                  value={kind}
                  options={kindOptions}
                  onChange={setKind}
                />
              </div>

              {kind === 'logo' ? (
                <div className="ast-field">
                  <label className="ast-field__label" htmlFor="ast-detail-logo-var">
                    {tr('Logo 变体')}
                  </label>
                  <AssetSelect<LogoVariant>
                    id="ast-detail-logo-var"
                    size="md"
                    ariaLabel={tr('Logo 变体')}
                    value={logoVariant}
                    options={logoVariantOptions}
                    onChange={setLogoVariant}
                  />
                </div>
              ) : kind === 'icon' || asset.ext === 'svg' ? (
                <div className="ast-field">
                  <label className="ast-field__label" htmlFor="ast-detail-icon-mode">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <RiContrast2Line size={13} aria-hidden="true" />
                      {tr('着色模式')}
                    </span>
                  </label>
                  <AssetSelect<IconColorMode>
                    id="ast-detail-icon-mode"
                    size="md"
                    ariaLabel={tr('着色模式')}
                    value={iconColorMode}
                    options={iconColorModeOptions}
                    onChange={setIconColorMode}
                  />
                </div>
              ) : (
                <div className="ast-field">
                  <span className="ast-field__label">{tr('推荐底色')}</span>
                  <div className="ast-input" style={{ display: 'flex', alignItems: 'center', color: 'var(--ast-muted)' }}>
                    {asset.recommendedBg === 'dark'
                      ? tr('深色背景优先')
                      : asset.recommendedBg === 'light'
                        ? tr('浅色背景优先')
                        : tr('通用背景')}
                  </div>
                </div>
              )}
            </div>

            {kind === 'logo' && (
              <div className="ast-switch-row">
                <div className="ast-switch-row__copy">
                  <strong>{tr('设为默认品牌 Logo')}</strong>
                  <span>
                    {tr('绑定至「{0} · {1}」，新建 PPT 自动带入', scopeDesc, LOGO_VARIANT_LABELS[logoVariant].slotHint)}
                  </span>
                </div>
                <Switch
                  size="small"
                  checked={Boolean(asset.isBrandDefault)}
                  loading={togglingBrand}
                  onChange={(checked) => void handleToggleBrandDefault(checked)}
                />
              </div>
            )}

            <div className="ast-field-row">
              <div className="ast-field">
                <label className="ast-field__label" htmlFor="ast-detail-scope">
                  {tr('可见范围')}
                </label>
                <AssetSelect<AssetScope>
                  id="ast-detail-scope"
                  size="md"
                  ariaLabel={tr('可见范围')}
                  value={scope}
                  options={scopeOptions}
                  onChange={(next) => {
                    setScope(next);
                    if (next === 'project' && !wikiId && activeWikis[0]) {
                      setWikiId(activeWikis[0].id);
                    }
                  }}
                />
              </div>

              {scope === 'project' && (
                <div className="ast-field">
                  <label className="ast-field__label" htmlFor="ast-detail-wiki">
                    {tr('归属项目空间')}
                  </label>
                  <AssetSelect
                    id="ast-detail-wiki"
                    size="md"
                    ariaLabel={tr('归属项目空间')}
                    value={wikiId}
                    options={wikiOptions}
                    onChange={setWikiId}
                  />
                </div>
              )}
            </div>

            <div className="ast-field">
              <label className="ast-field__label" htmlFor="ast-detail-desc">
                <span>{tr('用途备注')}</span>
                <span className="ast-field__hint">{description.length}/500</span>
              </label>
              <textarea
                id="ast-detail-desc"
                className="ast-textarea"
                value={description}
                maxLength={500}
                placeholder={tr('填写适用页面或业务含义（如：产品主工作台全貌截图，用于架构页与价值页）…')}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="ast-field">
              <label className="ast-field__label" htmlFor="ast-detail-tags">
                <span>{tr('标签')}</span>
                <span className="ast-field__hint">{tr('回车或逗号添加，最多 20 个')}</span>
              </label>
              <div className="ast-tags-editor">
                {tags.map((tag) => (
                  <span key={tag} className="ast-tag-chip">
                    <span>#{tag}</span>
                    <button
                      type="button"
                      aria-label={tr('移除标签 {0}', tag)}
                      onClick={() => setTags((prev) => prev.filter((t) => t !== tag))}
                    >
                      <RiCloseLine size={11} />
                    </button>
                  </span>
                ))}
                <input
                  id="ast-detail-tags"
                  type="text"
                  value={tagDraft}
                  placeholder={tags.length ? tr('添加标签…') : tr('例如：封面、安全、客户 Logo…')}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      commitTagDraft(tagDraft);
                    } else if (e.key === 'Backspace' && !tagDraft && tags.length > 0) {
                      setTags((prev) => prev.slice(0, -1));
                    }
                  }}
                  onBlur={() => {
                    if (tagDraft.trim()) commitTagDraft(tagDraft);
                  }}
                />
              </div>
            </div>

            {/* AI Semantic Recognition Panel (secondary info + re-analyze action) */}
            {(() => {
              const isAiPending = analyzing || asset.aiStatus === 'pending';
              const aiDescription = (uiLocale() === 'en' && asset.aiDescriptionEn) || asset.aiDescription;
              const hasAiResult = Boolean(
                aiDescription ||
                  (asset.aiTags && asset.aiTags.length > 0) ||
                  asset.aiStatus === 'done',
              );
              const trimmedAiDesc = (aiDescription || '').trim();
              const showDiffAiDesc = Boolean(trimmedAiDesc && trimmedAiDesc !== description.trim());
              const existingTagKeys = new Set(tags.map((t) => t.toLowerCase()));
              const diffAiTags = (asset.aiTags ?? []).filter(
                (t) => t && !existingTagKeys.has(t.toLowerCase()),
              );
              const hasLockedUserFields = Boolean(asset.lockedFields && asset.lockedFields.length > 0);
              const sourceLabel = asset.aiSource ? AI_SOURCE_LABELS[asset.aiSource] : null;

              return (
                <div className="ast-ai-panel">
                  <div className="ast-ai-panel__head">
                    <div className="ast-ai-panel__title">
                      <RiSparkling2Line size={13} aria-hidden="true" />
                      <span>{tr('AI 语义识别')}</span>
                      {sourceLabel && !isAiPending && (
                        <span className="ast-ai-panel__source">{sourceLabel}</span>
                      )}
                      {isAiPending && (
                        <span className="ast-ai-panel__status">
                          <RiLoader4Line size={11} className="spin" aria-hidden="true" />
                          <span>{tr('识别中')}</span>
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="ast-ai-panel__btn"
                      disabled={isAiPending || replacing}
                      onClick={() => void handleAnalyzeAsset()}
                    >
                      {isAiPending ? (
                        <RiLoader4Line size={12} className="spin" aria-hidden="true" />
                      ) : (
                        <RiRefreshLine size={12} aria-hidden="true" />
                      )}
                      <span>{hasAiResult ? tr('重新识别') : tr('AI 识别')}</span>
                    </button>
                  </div>

                  {showDiffAiDesc && (
                    <div className="ast-ai-panel__row">
                      <p className="ast-ai-panel__desc">{tr('AI 参考：{0}', trimmedAiDesc)}</p>
                      <button
                        type="button"
                        className="ast-ai-panel__apply"
                        onClick={() => setDescription(trimmedAiDesc.slice(0, 500))}
                      >
                        {tr('填入备注')}
                      </button>
                    </div>
                  )}

                  {diffAiTags.length > 0 && (
                    <div className="ast-ai-panel__tags" role="group" aria-label={tr('AI 建议标签')}>
                      <span className="ast-ai-panel__tags-k">{tr('建议标签')}</span>
                      {diffAiTags.slice(0, 8).map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          className="ast-ai-panel__tag-pill"
                          title={tr('添加标签「{0}」', tag)}
                          onClick={() => commitTagDraft(tag)}
                        >
                          +#{tag}
                        </button>
                      ))}
                    </div>
                  )}

                  {asset.aiStatus === 'failed' && !isAiPending && (
                    <p className="ast-ai-panel__note">{tr('上次识别未完成，可检查模型配置后重试。')}</p>
                  )}

                  {(hasLockedUserFields || showDiffAiDesc || diffAiTags.length > 0) && (
                    <p className="ast-ai-panel__lock">
                      <RiLockLine size={11} aria-hidden="true" />
                      <span>{tr('手写字段已锁定，AI 不会覆盖')}</span>
                    </p>
                  )}
                </div>
              );
            })()}

            {/* Referenced Studio PPTs */}
            <div className="ast-usages-sec">
              <div className="ast-field__label">
                <span>{tr('被引用 PPT')}</span>
                <span className="ast-field__hint ast-card__num">
                  {usagesLoading ? tr('扫描中…') : tr('{0} 份', usages.length)}
                </span>
              </div>

              {usagesLoading ? (
                <div className="ast-field__hint" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <RiLoader4Line size={13} className="spin" aria-hidden="true" />
                  <span>{tr('正在查找引用此素材的演示文稿…')}</span>
                </div>
              ) : usagesError ? (
                <span className="ast-field__hint">{tr('引用查询失败：{0}', usagesError)}</span>
              ) : usages.length === 0 ? (
                <span className="ast-field__hint">
                  {tr('暂未被 PPT 引用；可在 PPT 创作坊输入')} <code>@</code> {tr('或配图中心直接选用。')}
                </span>
              ) : (
                <div className="ast-usages-list">
                  {usages.map((u) => {
                    const roles: string[] = [];
                    if (u.asLogo) roles.push(tr('品牌 Logo'));
                    if (u.asLogoDark) roles.push(tr('深底 Logo'));
                    if (u.slideNumbers.length > 0) {
                      roles.push(tr('第 {0}{1} 页', u.slideNumbers.slice(0, 6).join(tr('、')), u.slideNumbers.length > 6 ? '…' : ''));
                    }
                    const projName = u.wikiId ? wikiNameMap.get(u.wikiId) : undefined;
                    return (
                      <button
                        key={u.studioId}
                        type="button"
                        className="ast-usage-row"
                        disabled={!onOpenStudioProject}
                        onClick={() => {
                          if (!onOpenStudioProject) return;
                          onOpenStudioProject(u.studioId, u.wikiId ?? null);
                          onClose();
                        }}
                      >
                        <div className="ast-usage-row__copy">
                          <strong>
                            <RiSlideshow2Line
                              size={12}
                              style={{ marginRight: 5, verticalAlign: '-2px' }}
                              aria-hidden="true"
                            />
                            {u.studioTitle}
                          </strong>
                          <span>
                            {[projName, roles.join(' · ') || tr('已挂载资料'), formatAssetRelativeTime(u.updatedAt)]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </div>
                        {onOpenStudioProject && <RiArrowRightUpLine size={14} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>

        <footer className="ast-modal__foot">
          <div className="ast-modal__foot-group">
            <input
              ref={replaceInputRef}
              type="file"
              accept={ASSET_FILE_INPUT_ACCEPT}
              style={{ display: 'none' }}
              onChange={(e) => void handleReplaceFileSelected(e)}
            />
            <button
              type="button"
              className="ast-modal-btn"
              disabled={replacing || saving}
              title={tr('原地替换素材文件并保留 ID 与手写元数据，已有 PPT 可一键同步')}
              onClick={() => replaceInputRef.current?.click()}
            >
              {replacing ? (
                <RiLoader4Line size={14} className="spin" aria-hidden="true" />
              ) : (
                <RiUpload2Line size={14} aria-hidden="true" />
              )}
              <span>{tr('替换文件')}</span>
            </button>
            <button type="button" className="ast-modal-btn" onClick={handleOpenInFinder}>
              <RiFolderOpenLine size={14} aria-hidden="true" />
              <span>{isWindowsChrome() ? tr('在资源管理器中显示') : tr('在访达中显示')}</span>
            </button>
            <button type="button" className="ast-modal-btn ast-modal-btn--danger" onClick={handleDelete}>
              <RiDeleteBinLine size={14} aria-hidden="true" />
              <span>{tr('移至{0}', isWindowsChrome() ? tr('回收站') : tr('废纸篓'))}</span>
            </button>
          </div>
          <div className="ast-modal__foot-group">
            <button type="button" className="ast-modal-btn" onClick={onClose}>
              {tr('关闭')}
            </button>
            <button
              type="button"
              className="ast-modal-btn ast-modal-btn--primary"
              disabled={!isDirty || saving}
              onClick={() => void handleSave()}
            >
              {saving ? (
                <RiLoader4Line size={14} className="spin" aria-hidden="true" />
              ) : (
                <RiCheckLine size={14} aria-hidden="true" />
              )}
              <span>{tr('保存更改')}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );

  const portalRoot =
    typeof document !== 'undefined' ? (document.querySelector('.app') ?? document.body) : null;
  return portalRoot ? createPortal(content, portalRoot) : content;
});
