import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiCheckDoubleLine,
  RiCheckLine,
  RiFileCopyLine,
  RiFileTextLine,
  RiLayoutGridLine,
  RiPaletteLine,
} from '@remixicon/react';
import { App as AntApp, Button, Tag } from 'antd';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { StudioDesignSource, StudioSlide, StudioTemplateDraft } from '../../../electron/types';
import { copyTextToClipboard } from '../../shared/clipboard';
import { ChatText } from './ChatText';
import './templates.css';

function inferLayoutRoleLabel(layoutId?: string): string {
  const id = (layoutId || '').toLowerCase();
  if (id.includes('cover') || id === 'title') return tr('封面');
  if (id.includes('toc') || id.includes('agenda') || id.includes('contents')) return tr('目录');
  if (id.includes('chapter') || id.includes('divider') || id.includes('section')) return tr('章节');
  if (id.includes('closing') || id.includes('ending') || id.includes('thanks')) return tr('封底');
  return tr('内容');
}

interface TemplateSpecViewProps {
  draft?: StudioTemplateDraft;
  designSources?: StudioDesignSource[];
  slides: StudioSlide[];
  running: boolean;
  onAddDesignSources(): void;
  onJumpSlide(idx: number): void;
  onPublish(): void;
}

export const TemplateSpecView = memo(function TemplateSpecView({
  draft,
  designSources = [],
  slides,
  running,
  onAddDesignSources,
  onJumpSlide,
  onPublish,
}: TemplateSpecViewProps) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const [copiedHex, setCopiedHex] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );

  const palette = draft?.palette?.length
    ? draft.palette
    : draft
      ? [draft.accentColor, draft.pageBg]
      : [];

  const handleCopyHex = useCallback(
    (hex: string) => {
      void copyTextToClipboard(hex)
        .then(() => {
          setCopiedHex(hex);
          message.success(tr('已复制色值 {0}', hex));
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = window.setTimeout(() => {
            copyTimerRef.current = null;
            setCopiedHex((prev) => (prev === hex ? null : prev));
          }, 1400);
        })
        .catch(() => {
          message.error(tr('复制失败，请检查剪贴板权限'));
        });
    },
    [message],
  );

  return (
    <div className="studio-stage-scroll">
      <div className="tpl-workbench-spec">
        <div className="tpl-spec-card">
          <div className="tpl-spec-card__head">
            <div className="tpl-spec-card__title">
              <RiPaletteLine size={16} />
              <h3>{draft?.name || tr('模板设计系统')}</h3>
              {draft?.publishedAt ? (
                <Tag color={draft.dirtySincePublish ? 'orange' : 'green'} bordered={false}>
                  {draft.dirtySincePublish
                    ? tr('已发布 v{0} · 有未发布改动', draft.publishedVersion ?? 1)
                    : tr('已发布 v{0}', draft.publishedVersion ?? 1)}
                </Tag>
              ) : (
                <Tag color="blue" bordered={false}>
                  {tr('制作中草稿')}
                </Tag>
              )}
            </div>
            {slides.length > 0 && (
              <Button
                size="small"
                type="primary"
                icon={<RiCheckDoubleLine size={14} />}
                disabled={running}
                onClick={onPublish}
              >
                {draft?.publishedAt ? tr('更新到模板库') : tr('发布到模板库')}
              </Button>
            )}
          </div>

          {draft?.vibe && (
            <div className="tpl-spec-card__sub">
              <strong>{tr('气质定位：')}</strong>
              {draft.vibe}
              {draft.suitableFor && (
                <>
                  {' '}<strong>{tr('｜ 适合：')}</strong>
                  {draft.suitableFor}
                </>
              )}
            </div>
          )}

          {palette.length > 0 && (
            <div className="tpl-palette-row">
              {palette.map((hex, idx) => (
                <button
                  key={`${hex}-${idx}`}
                  type="button"
                  className="tpl-palette-pill"
                  title={tr('点击复制色值')}
                  onClick={() => handleCopyHex(hex)}
                >
                  <span className="tpl-palette-pill__box" style={{ background: hex }} />
                  <span>{hex}</span>
                  <span className="tpl-palette-pill__ico">
                    {copiedHex === hex ? <RiCheckLine size={12} /> : <RiFileCopyLine size={11} />}
                  </span>
                </button>
              ))}
            </div>
          )}

          {draft?.dnaSummary && (
            <div className="tpl-dna-callout">
              <strong>{tr('视觉基因（DNA）：')}</strong>
              {draft.dnaSummary}
            </div>
          )}
        </div>

        {/* Design Sources */}
        <div className="tpl-spec-card">
          <div className="tpl-spec-card__head">
            <div className="tpl-spec-card__title">
              <RiFileTextLine size={15} />
              <h3>{tr('设计源文档（PDF / HTML）')}</h3>
            </div>
            <Button
              size="small"
              icon={<RiAddLine size={14} />}
              disabled={running}
              onClick={onAddDesignSources}
            >
              {tr('追加参考文档')}
            </Button>
          </div>
          {designSources.length === 0 ? (
            <div className="tpl-spec-card__sub">
              {tr('当前未挂载外部 PDF / HTML 设计源文档（你可以点右上角追加，或直接在右侧对话描述你想改造的设计风格）。')}
            </div>
          ) : (
            <div className="tpl-source-list">
              {designSources.map((src) => (
                <div key={src.id} className="tpl-source-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <Tag color={src.kind === 'pdf' ? 'red' : 'geekblue'} bordered={false} style={{ margin: 0 }}>
                      {src.isClaudeDesign ? 'Claude Design' : src.kind.toUpperCase()}
                    </Tag>
                    <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {src.name}
                    </strong>
                  </div>
                  <span className="tpl-spec-card__sub" style={{ flexShrink: 0 }}>
                    {tr('共 {0} 页', src.pageCount)}
                    {src.extractedAssets?.length ? (' ' + tr('· 提取 {0} 个素材', src.extractedAssets.length)) : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Generated Layouts Quick Jump */}
        {slides.length > 0 && (
          <div className="tpl-spec-card">
            <div className="tpl-spec-card__head">
              <div className="tpl-spec-card__title">
                <RiLayoutGridLine size={15} />
                <h3>{tr('已生成模板版式（{0} 个 · 点击跳转画布）', slides.length)}</h3>
              </div>
            </div>
            <div className="tpl-layout-list-grid">
              {slides.map((s, idx) => {
                const roleLabel = inferLayoutRoleLabel(s.templateMeta?.id || s.layoutId);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className="tpl-layout-mini"
                    onClick={() => onJumpSlide(idx)}
                  >
                    <div className="tpl-layout-mini__top">
                      <strong>
                        L{String(idx + 1).padStart(2, '0')} · {s.templateMeta?.name || s.title}
                      </strong>
                      <span className="tpl-layout-mini__role">{roleLabel}</span>
                    </div>
                    <span>
                      @{s.templateMeta?.id || s.layoutId}
                      {s.templateMeta?.usage ? ` · ${s.templateMeta.usage}` : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Complete style.md rendered as rich Markdown */}
        <div className="tpl-spec-card">
          <div className="tpl-spec-card__head">
            <div className="tpl-spec-card__title">
              <h3>{tr('完整设计系统规范（style.md）')}</h3>
            </div>
          </div>
          <div className="tpl-spec-md">
            {draft?.styleMd?.trim() ? (
              <ChatText text={draft.styleMd} onJumpSlide={onJumpSlide} />
            ) : (
              <span className="tpl-spec-card__sub">
                {tr('Agent 正在分析设计源文档并提炼完整设计规范（色板、字号、页框、组件与禁忌），稍后将显示在此处…')}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
