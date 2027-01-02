// Deck-wide tweaks: style, title, brand and timing.
import { tr } from '../../../electron/i18n';
import {
  RiImage2Line,
  RiUpload2Line,
} from '@remixicon/react';
import { App as AntApp, Button, Input, InputNumber } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type {
  AssetSummary,
  PptStyleId,
  StudioOutline,
  StyleCatalog,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { LazyAssetPickerModal as AssetPickerModal } from './LazyAssetPickerModal';

function cleanRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export function TweaksPanel({
  projectId,
  outline,
  catalogs,
  wikis = [],
  activeWikiId = null,
  hasSlides,
  hasKey = true,
  busy,
  pickerZIndex,
  onGuardKey,
  onOpenSettings,
  onBeforeApply,
  onClose,
}: {
  projectId?: string;
  outline: StudioOutline;
  catalogs: StyleCatalog[];
  wikis?: WikiSummary[];
  activeWikiId?: string | null;
  hasSlides: boolean;
  hasKey?: boolean;
  busy: boolean;
  pickerZIndex?: number;
  onGuardKey?(): boolean;
  onOpenSettings?(): void;
  onBeforeApply?(): Promise<void>;
  onClose(): void;
}) {
  const { message } = AntApp.useApp();
  const [styleId, setStyleId] = useState<PptStyleId>(outline.styleId);
  const [projectName, setProjectName] = useState(outline.projectName);
  const [brandName, setBrandName] = useState(outline.brandName);
  const [talkMin, setTalkMin] = useState(Math.round(outline.talkSec / 60));
  const [qaMin, setQaMin] = useState(Math.round(outline.qaSec / 60));
  const [saving, setSaving] = useState(false);
  const [choosingLogo, setChoosingLogo] = useState(false);
  const [applyingLibraryLogo, setApplyingLibraryLogo] = useState(false);
  const [logoPickerOpen, setLogoPickerOpen] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // The fields start from the outline when the popover opens (it is destroyed on close), and are
  // not reset by later state pushes, which would wipe what is being typed.

  const styleChanged = styleId !== outline.styleId;
  const hasLogo = Boolean(outline.logoAsset || outline.logoAssetDark);
  const hasDualLogo = Boolean(outline.logoAsset && outline.logoAssetDark);

  const handleApplyLibraryLogo = async (asset: AssetSummary) => {
    if (busy || saving || choosingLogo || applyingLibraryLogo) return;
    setApplyingLibraryLogo(true);
    try {
      if (onBeforeApply) await onBeforeApply();
      if (!mountedRef.current) return;
      await api.studioApplyAssetAsLogo(asset.id, projectId);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      if (mountedRef.current) setApplyingLibraryLogo(false);
    }
  };

  return (
    <div className="studio-popover">
      <div className="studio-popover__head">
        <strong>{tr('全局视觉与品牌微调')}</strong>
        {hasLogo && (
          <span className="studio-badge studio-badge--success">
            {hasDualLogo ? tr('已设浅/深双态 Logo') : tr('已设 Logo')}
          </span>
        )}
      </div>

      <div className="studio-field">
        <label>{tr('整套视觉风格')}{styleChanged && hasSlides ? tr('（保存后将自动无损迁移全部页面）') : ''}</label>
        <div className="studio-style-pills">
          {catalogs.map((c) => {
            const swatches = (
              c.palette && c.palette.length > 0 ? c.palette : [c.accentColor, c.pageBg]
            ).slice(0, 5);
            return (
              <button
                key={c.id}
                type="button"
                className={`studio-style-pill ${styleId === c.id ? 'is-active' : ''}`}
                onClick={() => setStyleId(c.id)}
              >
                <span className="studio-style-pill__swatches" aria-hidden="true">
                  {swatches.map((hex, i) => (
                    <i key={`${hex}-${i}`} style={{ background: hex }} />
                  ))}
                </span>
                <strong>{c.name}</strong>
                <span>{tr('{0} 版式', c.layouts.length)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="studio-field">
        <label>{tr('方案主标题')}</label>
        <Input size="small" value={projectName} onChange={(e) => setProjectName(e.target.value)} />
      </div>

      <div className="studio-field">
        <label>{tr('品牌署名与页眉 Logo')}</label>
        <div className="studio-logo-field-stack">
          <Input
            size="small"
            value={brandName}
            placeholder={tr('例如：华宇数智')}
            onChange={(e) => setBrandName(e.target.value)}
          />
          <div className="studio-logo-dual-acts">
            <Button
              size="small"
              icon={<RiImage2Line size={13} />}
              loading={applyingLibraryLogo}
              disabled={busy || saving || choosingLogo || applyingLibraryLogo}
              onClick={() => setLogoPickerOpen(true)}
            >
              {tr('从资源库选 Logo')}
            </Button>
            <Button
              size="small"
              icon={<RiUpload2Line size={13} />}
              loading={choosingLogo}
              disabled={busy || saving || choosingLogo || applyingLibraryLogo}
              onClick={() => {
                if (busy || saving || choosingLogo || applyingLibraryLogo) return;
                setChoosingLogo(true);
                void api
                  .studioChooseLogo()
                  .catch((err) => message.error(cleanRpcError(err)))
                  .finally(() => {
                    if (mountedRef.current) setChoosingLogo(false);
                  });
              }}
            >
              {tr('上传本地文件')}
            </Button>
          </div>
        </div>
      </div>

      <div className="studio-field-grid">
        <div className="studio-field">
          <label>{tr('讲演时长（分钟）')}</label>
          <InputNumber
            size="small"
            min={1}
            max={120}
            className="studio-full-width"
            value={talkMin}
            onChange={(v) => v && setTalkMin(v)}
          />
        </div>
        <div className="studio-field">
          <label>{tr('答辩时长（分钟）')}</label>
          <InputNumber
            size="small"
            min={0}
            max={90}
            className="studio-full-width"
            value={qaMin}
            onChange={(v) => v !== null && setQaMin(v)}
          />
        </div>
      </div>

      <div className="studio-actions-end">
        <Button size="small" disabled={saving} onClick={onClose}>
          {tr('关闭')}
        </Button>
        <Button
          size="small"
          type="primary"
          loading={saving}
          disabled={busy || saving}
          onClick={async () => {
            if (busy || saving) return;
            const requiresAiMigration = styleChanged && hasSlides;
            if (requiresAiMigration) {
              if (!hasKey) {
                if (onGuardKey) {
                  onGuardKey();
                } else {
                  message.warning(tr('请先在「模型服务」中配置可用的 API Key'));
                  onOpenSettings?.();
                }
                return;
              }
              if (onGuardKey && !onGuardKey()) return;
            }
            setSaving(true);
            try {
              if (onBeforeApply) await onBeforeApply();
              if (!mountedRef.current) return;
              const patch = {
                styleId,
                projectName,
                brandName,
                talkSec: talkMin * 60,
                qaSec: qaMin * 60,
              };
              if (requiresAiMigration) {
                // Close immediately so outer canvas progress bar & Stop button remain visible during AI migration
                void api.studioApplyTweaks(patch).catch((err) => {
                  message.error(cleanRpcError(err));
                });
                if (mountedRef.current) {
                  setSaving(false);
                  onClose();
                }
                return;
              }
              await api.studioApplyTweaks(patch);
              if (mountedRef.current) onClose();
            } catch (err) {
              message.error(cleanRpcError(err));
            } finally {
              if (mountedRef.current) setSaving(false);
            }
          }}
        >
          {styleChanged && hasSlides ? tr('应用并迁移整套风格') : tr('应用微调')}
        </Button>
      </div>

      <AssetPickerModal
        open={logoPickerOpen}
        mode="single"
        title={tr('从资源库选择品牌 Logo')}
        subtitle={tr('支持浅底标准版与深底反白版自动配对，单色 SVG 将自动生成深底反白版本')}
        wikis={wikis}
        activeWikiId={activeWikiId}
        defaultKind="logo"
        zIndex={pickerZIndex}
        onSelect={(picked) => {
          setLogoPickerOpen(false);
          if (picked[0]) void handleApplyLibraryLogo(picked[0]);
        }}
        onClose={() => setLogoPickerOpen(false)}
      />
    </div>
  );
}
