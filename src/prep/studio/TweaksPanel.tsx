// Deck-wide tweaks: style, title, brand and timing.
import {
  RiUpload2Line,
} from '@remixicon/react';
import { App as AntApp, Button, Input, InputNumber } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { PptStyleId, StyleCatalog, StudioOutline } from '../../../electron/types';
import { api } from '../../api';

function cleanRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '操作失败');
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export function TweaksPanel({
  outline,
  catalogs,
  hasSlides,
  hasKey = true,
  busy,
  onGuardKey,
  onOpenSettings,
  onBeforeApply,
  onClose,
}: {
  outline: StudioOutline;
  catalogs: StyleCatalog[];
  hasSlides: boolean;
  hasKey?: boolean;
  busy: boolean;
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

  return (
    <div className="studio-popover">
      <div className="studio-popover__head">
        <strong>全局视觉与品牌微调</strong>
        {outline.logoAsset && (
          <span className="studio-badge studio-badge--success">
            已设 Logo
          </span>
        )}
      </div>

      <div className="studio-field">
        <label>整套视觉风格{styleChanged && hasSlides ? '（保存后将自动无损迁移全部页面）' : ''}</label>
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
                <span>{c.layouts.length} 版式</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="studio-field">
        <label>方案主标题</label>
        <Input size="small" value={projectName} onChange={(e) => setProjectName(e.target.value)} />
      </div>

      <div className="studio-field">
        <label>品牌署名与页眉 Logo</label>
        <div className="studio-inline-row">
          <Input
            size="small"
            value={brandName}
            placeholder="例如：华宇数智"
            onChange={(e) => setBrandName(e.target.value)}
          />
          <Button
            size="small"
            icon={<RiUpload2Line size={13} />}
            loading={choosingLogo}
            disabled={busy || saving || choosingLogo}
            onClick={() => {
              if (busy || saving || choosingLogo) return;
              setChoosingLogo(true);
              void api
                .studioChooseLogo()
                .catch((err) => message.error(cleanRpcError(err)))
                .finally(() => {
                  if (mountedRef.current) setChoosingLogo(false);
                });
            }}
          >
            换 Logo
          </Button>
        </div>
      </div>

      <div className="studio-field-grid">
        <div className="studio-field">
          <label>讲演时长（分钟）</label>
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
          <label>答辩时长（分钟）</label>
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
          关闭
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
                  message.warning('请先在「模型与服务」中配置可用的 API Key');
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
          {styleChanged && hasSlides ? '应用并迁移整套风格' : '应用微调'}
        </Button>
      </div>
    </div>
  );
}
