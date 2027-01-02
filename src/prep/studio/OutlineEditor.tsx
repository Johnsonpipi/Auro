// Step 1 ("大纲") main stage: document-first reading view ("一览全文 · 点击编辑") with
// single-line global properties strip, full scannable editorial slides, and click-to-edit inline editor.
import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import { DragDropProvider, DragOverlay } from '@dnd-kit/react';
import { isSortable, useSortable } from '@dnd-kit/react/sortable';
import {
  RiAddLine,
  RiArrowDownLine,
  RiArrowDownSLine,
  RiArrowRightLine,
  RiArrowUpLine,
  RiCheckLine,
  RiDeleteBinLine,
  RiDownload2Line,
  RiDraggable,
  RiEditLine,
  RiImage2Line,
  RiRefreshLine,
  RiSparkling2Line,
  RiUpload2Line,
} from '@remixicon/react';
import { App as AntApp, Button, ConfigProvider, Input, InputNumber, Popconfirm, Select, Tooltip } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import type {
  AssetSummary,
  PptStyleId,
  StudioOutline,
  StudioOutlineSlide,
  StyleCatalog,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { hasBlockingOverlayOpen } from '../../shared/overlayGuard';
import { LazyAssetPickerModal as AssetPickerModal } from './LazyAssetPickerModal';
import { layoutName, layoutSummary } from './layoutNames';

function parseBoundaries(raw: string): string[] {
  return raw
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Normalize literal escaped `\n` sequences from LLM output into real newlines for multi-line display & editing. */
function normalizeEscapedNewlines(raw?: string): string {
  if (!raw) return '';
  return raw.replace(/\\r\\n|\\n/g, '\n');
}

/** Normalize literal escaped `\n` or line breaks into spaces for single-line inputs & headings. */
function normalizeSingleLineText(raw?: string): string {
  if (!raw) return '';
  return raw.replace(/(?:\\r\\n|\\n|\r?\n)+/g, ' ');
}

const TABLE_DIVIDER_RE = /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/;
const LEADING_BULLET_RE = /^(?:[-*+•·▪▸]\s+|[•·▪▸]\s*)/;

/** Normalize escaped newlines, split lines cleanly, and strip leading markdown list markers to prevent double bullets. */
function formatOutlineBulletLines(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const chunks = Array.isArray(raw) ? raw : [raw];
  const lines: string[] = [];
  for (const chunk of chunks) {
    const normalized = normalizeEscapedNewlines(chunk);
    for (const part of normalized.split('\n')) {
      const trimmed = part.trim();
      if (!trimmed || TABLE_DIVIDER_RE.test(trimmed)) continue;
      const cleaned = trimmed.replace(LEADING_BULLET_RE, '').trim();
      if (cleaned) lines.push(cleaned);
    }
  }
  return lines;
}

/** Render simple inline `**bold**` spans cleanly in reading view without raw markdown asterisks. */
function renderInlineBold(text: string): ReactNode {
  if (!text.includes('**')) return text;
  const parts = text.split(/(\*\*[^*\n]+\*\*)/g);
  if (parts.length === 1) return text;
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={i} className="studio-ol-doc__strong">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return part;
  });
}

function formatSlideSec(sec?: number): string {
  const value = sec && sec > 0 ? Math.round(sec) : 60;
  return `${value}s`;
}

let slideIdSeq = 0;
function nextOutlineSlideId(): string {
  slideIdSeq += 1;
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${slideIdSeq}`;
  return `s-${rand}`;
}

function SortableOutlineList({
  slides, containerRef, onMove, children,
}: {
  slides: StudioOutlineSlide[];
  containerRef: RefObject<HTMLDivElement>;
  onMove(from: number, to: number): void;
  children: ReactNode;
}) {
  return (
    <DragDropProvider
      onDragOver={(event) => {
        // Moving unequal-height rows under the pointer can repeatedly reverse the
        // target. Keep the document still and mark the insertion edge until drop.
        if (!(event.operation.activatorEvent instanceof KeyboardEvent)) event.preventDefault();
      }}
      onDragEnd={({ canceled, operation: { source, target, activatorEvent } }) => {
        if (canceled || !isSortable(source) || !isSortable(target)) return;
        const from = slides.findIndex((slide) => slide.id === source.id);
        onMove(from, activatorEvent instanceof KeyboardEvent ? source.index : target.index);
      }}
    >
      <div className="studio-outline-slides" ref={containerRef}>{children}</div>
      <DragOverlay dropAnimation={null} className="studio-ol-preview">
        {(source) => {
          const idx = slides.findIndex((slide) => slide.id === source.id);
          if (idx === -1) return null;
          return (
            <>
              <RiDraggable size={16} aria-hidden="true" />
              <span className="studio-slide-num">P{String(idx + 1).padStart(2, '0')}</span>
              <strong>{slides[idx].title || tr('未填写标题')}</strong>
            </>
          );
        }}
      </DragOverlay>
    </DragDropProvider>
  );
}

function SortableSlide({
  id, index, disabled, className, onClick, children,
}: {
  id: string;
  index: number;
  disabled: boolean;
  className: string;
  onClick?(event: MouseEvent<HTMLElement>): void;
  children: ReactNode;
}) {
  const { ref, handleRef, isDragSource, isDropTarget } = useSortable({ id, index, disabled });
  return (
    <article
      ref={ref}
      data-outline-slide-id={id}
      data-sorting={isDragSource || undefined}
      data-drop={(!isDragSource && isDropTarget) || undefined}
      className={className}
      onClick={onClick}
    >
      <button
        ref={handleRef}
        className="studio-ol-grip"
        type="button"
        disabled={disabled}
        aria-label={tr('移动第 {0} 页', index + 1)}
        title={tr('拖动排序，也可按空格拿起，用方向键移动，再按空格放下')}
        onClick={(event) => event.stopPropagation()}
      >
        <RiDraggable size={16} aria-hidden="true" />
      </button>
      {children}
    </article>
  );
}

export const OutlineEditor = memo(function OutlineEditor({
  projectId,
  outline,
  catalogs,
  activeCatalog,
  wikis = [],
  activeWikiId = null,
  hasSlides,
  pendingSlideIds,
  expandedId,
  disabled,
  onExpand,
  onChange,
  onCreateBlank,
  onPickStyle,
  onChooseLogo,
  onChooseLibraryLogo,
  onExportOutline,
  onGenerateDeck,
  onGeneratePendingSlides,
  onGoSlides,
  onJumpSlide,
}: {
  projectId?: string;
  outline: StudioOutline | null;
  catalogs: StyleCatalog[];
  activeCatalog?: StyleCatalog;
  wikis?: WikiSummary[];
  activeWikiId?: string | null;
  hasSlides: boolean;
  pendingSlideIds?: ReadonlySet<string>;
  expandedId: string | null;
  onExpand(id: string | null): void;
  disabled: boolean;
  onChange(next: StudioOutline, immediate?: boolean): void;
  onCreateBlank(): void;
  onPickStyle(styleId: PptStyleId): void;
  onChooseLogo?: () => void | Promise<void>;
  onChooseLibraryLogo?: (assetId: string) => void | Promise<void>;
  onExportOutline(): void;
  onGenerateDeck(): void;
  onGeneratePendingSlides?: () => void;
  onGoSlides(): void;
  onJumpSlide(slideId: string): void;
}) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logoPickerOpen, setLogoPickerOpen] = useState(false);
  const [applyingLibraryLogo, setApplyingLibraryLogo] = useState(false);
  // Document-first reading view by default: editingId starts null so all slides show full content at rest.
  const [editingId, setEditingId] = useState<string | null>(null);
  const slidesContainerRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollSlideIdRef = useRef<string | null>(null);
  const lastAutoScrolledPendingIdRef = useRef<string | null>(null);
  const [boundariesDraft, setBoundariesDraft] = useState<string>(() =>
    (outline?.boundaries ?? []).join('\n'),
  );

  const handlePickLibraryLogo = useCallback(
    async (asset: AssetSummary) => {
      if (disabled || applyingLibraryLogo) return;
      setApplyingLibraryLogo(true);
      try {
        if (onChooseLibraryLogo) {
          await onChooseLibraryLogo(asset.id);
        } else {
          await api.studioApplyAssetAsLogo(asset.id, projectId);
        }
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
        message.error(raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      } finally {
        setApplyingLibraryLogo(false);
      }
    },
    [disabled, applyingLibraryLogo, onChooseLibraryLogo, projectId, message],
  );

  const exitEdit = useCallback(() => {
    setEditingId(null);
    onExpand(null);
  }, [onExpand]);

  const enterEdit = useCallback(
    (slideId: string, isPending: boolean) => {
      if (disabled) return;
      setEditingId(slideId);
      onExpand(slideId);
      if (!isPending) onJumpSlide(slideId);
    },
    [disabled, onExpand, onJumpSlide],
  );

  // Exit edit mode if streaming starts or the edited slide no longer exists (e.g. project switch / deletion).
  useEffect(() => {
    if (!editingId) return;
    if (disabled || !outline?.slides.some((s) => s.id === editingId)) {
      setEditingId(null);
    }
  }, [disabled, editingId, outline?.slides]);

  // Escape exits edit mode cleanly unless an AntD Select/Popconfirm overlay is open or focus is outside the outline.
  useEffect(() => {
    if (!editingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const container = slidesContainerRef.current;
      if (container?.querySelector('[data-sorting]')) return;
      if (hasBlockingOverlayOpen() || Boolean(container?.querySelector('.ant-select-open'))) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const targetEl = e.target as HTMLElement | null;
      const isOutsideEditable = (el: HTMLElement | null) => {
        if (!el || !container) return false;
        if (container.contains(el)) return false;
        const tag = el.tagName;
        return el.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      };
      if (isOutsideEditable(activeEl) || isOutsideEditable(targetEl)) return;
      e.preventDefault();
      exitEdit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingId, exitEdit]);

  useEffect(() => {
    const manualTargetId = pendingScrollSlideIdRef.current;
    const isPendingExpanded = Boolean(expandedId && pendingSlideIds?.has(expandedId));
    const autoPendingTargetId =
      isPendingExpanded && expandedId !== lastAutoScrolledPendingIdRef.current ? expandedId : null;
    const targetId = manualTargetId && editingId === manualTargetId ? manualTargetId : autoPendingTargetId;
    if (!targetId) return;
    if (manualTargetId === targetId) pendingScrollSlideIdRef.current = null;
    if (autoPendingTargetId === targetId) lastAutoScrolledPendingIdRef.current = targetId;
    requestAnimationFrame(() => {
      const container = slidesContainerRef.current;
      if (!container) return;
      const cards = Array.from(container.querySelectorAll<HTMLElement>('[data-outline-slide-id]'));
      for (const el of cards) {
        if (el.dataset.outlineSlideId === targetId) {
          el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          break;
        }
      }
    });
  }, [editingId, expandedId, outline?.slides.length, pendingSlideIds]);

  useEffect(() => {
    const incoming = outline?.boundaries ?? [];
    setBoundariesDraft((prev) =>
      sameStringArray(parseBoundaries(prev), incoming) ? prev : incoming.join('\n'),
    );
  }, [outline?.boundaries]);

  const resolvedCatalog = outline
    ? activeCatalog ?? catalogs.find((c) => c.id === outline.styleId)
    : undefined;
  const layouts = resolvedCatalog?.layouts ?? [];

  const layoutSelectOptions = useMemo(
    () => [
      {
        value: 'auto',
        label: tr('随内容自适应'),
        shortLabel: tr('自适应'),
        desc: tr('按本页真实要点自由编排组件'),
      },
      ...layouts.map((l) => {
        const desc = layoutSummary(l);
        return {
          value: l.id,
          label: `${l.name}${desc ? ` · ${desc}` : ''}`,
          shortLabel: l.name,
          desc,
        };
      }),
    ],
    [uiLocale(), layouts],
  );

  if (!outline || outline.slides.length === 0) {
    return (
      <div className="studio-stage-scroll">
        <div className="studio-stage-page">
          <div className="studio-empty-state">
            <h3>{tr('尚未生成演示大纲')}</h3>
            <p>
              {tr('在右侧「AI 助手」输入你的汇报主题、听众与时长（或先导入业务文档），AI 会自动梳理出每页结论与版式结构。你也可以直接手动新建空白大纲。')}
            </p>
            <Button icon={<RiAddLine size={15} />} disabled={disabled} onClick={onCreateBlank}>
              {tr('手动创建空白大纲')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const rawSwatches =
    resolvedCatalog?.palette && resolvedCatalog.palette.length > 0
      ? resolvedCatalog.palette.filter((hex): hex is string => typeof hex === 'string' && hex.trim().length > 0)
      : [];
  const activeSwatches = (
    rawSwatches.length > 0
      ? rawSwatches
      : [resolvedCatalog?.accentColor || '#1A56C2', resolvedCatalog?.pageBg || '#FFFFFF']
  ).slice(0, 3);
  const talkMin = Math.round(outline.talkSec / 60);
  const qaMin = Math.round(outline.qaSec / 60);
  const pendingCount = hasSlides && pendingSlideIds ? pendingSlideIds.size : 0;
  const brandLabel = outline.brandName?.trim() || '';
  const positioningText = outline.positioning?.trim() || '';

  const updateSlide = (idx: number, patch: Partial<StudioOutlineSlide>) => {
    const slides = outline.slides.map((s, i) => (i === idx ? { ...s, ...patch } : s));
    onChange({ ...outline, slides });
  };

  const moveSlide = (idx: number, target: number) => {
    if (disabled || idx < 0 || idx === target || target < 0 || target >= outline.slides.length) return;
    const slides = [...outline.slides];
    const [moved] = slides.splice(idx, 1);
    slides.splice(target, 0, moved);
    onChange({ ...outline, slides }, true);
  };

  const addSlideAfter = (idx: number) => {
    const newSlide: StudioOutlineSlide = {
      id: nextOutlineSlideId(),
      chapter: outline.slides[idx]?.chapter || tr('核心方案'),
      title: tr('输入这页的直接判断标题'),
      layoutId: 'auto',
      conclusion: tr('写讲完这页的收口实话或过门句（不复述标题）'),
      pointsMarkdown: tr('- 现有做法：写清谁在做什么动作或当前数字\n- 调整结果：写清改完之后带来的具体变化'),
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 60,
    };
    const slides = [...outline.slides];
    slides.splice(idx + 1, 0, newSlide);
    pendingScrollSlideIdRef.current = newSlide.id;
    onChange({ ...outline, slides });
    setEditingId(newSlide.id);
    onExpand(newSlide.id);
  };

  const removeSlide = (idx: number) => {
    if (outline.slides.length <= 1) return;
    const removedId = outline.slides[idx]?.id;
    const slides = outline.slides.filter((_, i) => i !== idx);
    if (removedId && editingId === removedId) {
      exitEdit();
    }
    onChange({ ...outline, slides });
  };

  const handleReadingBlockClick = (
    e: MouseEvent<HTMLElement>,
    slideId: string,
    isPending: boolean,
  ) => {
    if (disabled) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea, select, [role="button"]')) return;
    const selectedText = window.getSelection?.()?.toString().trim() ?? '';
    if (selectedText.length > 0) return;
    enterEdit(slideId, isPending);
  };

  const toggleSettings = () => setSettingsOpen((prev) => !prev);

  return (
    <div className="studio-stage-scroll">
      <div className="studio-stage-page studio-outline-page">
        {/* Calm Editorial Document Header */}
        <header className="studio-outline-header">
          <div className="studio-outline-header__copy">
            <h2 className="studio-outline-header__title">
              {outline.projectName?.trim() || tr('结构化演示大纲')}
            </h2>
            {positioningText && (
              <p className="studio-outline-header__subtitle">{positioningText}</p>
            )}
          </div>

          <div className="studio-outline-header__actions">
            <Tooltip title={tr('导出大纲 Markdown')}>
              <button
                type="button"
                className="studio-ol-ghost-btn"
                disabled={disabled}
                onClick={onExportOutline}
              >
                <RiDownload2Line size={13.5} aria-hidden="true" />
                <span>{tr('导出')}</span>
              </button>
            </Tooltip>

            {hasSlides ? (
              pendingCount > 0 && onGeneratePendingSlides ? (
                <>
                  <Tooltip title={tr('按当前大纲重新生成全部 {0} 页幻灯片', outline.slides.length)}>
                    <button
                      type="button"
                      className="studio-ol-ghost-btn"
                      disabled={disabled || outline.slides.length === 0}
                      onClick={onGenerateDeck}
                    >
                      <RiRefreshLine size={13.5} aria-hidden="true" />
                      <span>{tr('整套重做')}</span>
                    </button>
                  </Tooltip>
                  <button
                    type="button"
                    className="studio-ol-tonal-btn"
                    onClick={onGoSlides}
                  >
                    <span>{tr('查看画布')}</span>
                    <RiArrowRightLine size={13.5} aria-hidden="true" />
                  </button>
                  <Button
                    type="primary"
                    size="small"
                    className="studio-ol-primary-btn"
                    icon={<RiSparkling2Line size={14} />}
                    disabled={disabled}
                    onClick={onGeneratePendingSlides}
                  >
                    {tr('仅生成这 {0} 页', pendingCount)}
                  </Button>
                </>
              ) : (
                <>
                  <Tooltip title={tr('按当前大纲重新生成全部 {0} 页幻灯片', outline.slides.length)}>
                    <button
                      type="button"
                      className="studio-ol-ghost-btn"
                      disabled={disabled || outline.slides.length === 0}
                      onClick={onGenerateDeck}
                    >
                      <RiRefreshLine size={13.5} aria-hidden="true" />
                      <span>{tr('重新生成')}</span>
                    </button>
                  </Tooltip>
                  <button
                    type="button"
                    className="studio-ol-tonal-btn"
                    onClick={onGoSlides}
                  >
                    <span>{tr('查看画布')}</span>
                    <RiArrowRightLine size={13.5} aria-hidden="true" />
                  </button>
                </>
              )
            ) : (
              <Button
                type="primary"
                size="small"
                className="studio-ol-primary-btn"
                icon={<RiSparkling2Line size={14} />}
                disabled={disabled || outline.slides.length === 0}
                onClick={onGenerateDeck}
              >
                {tr('生成幻灯片（{0} 页）', outline.slides.length)}
              </Button>
            )}
          </div>
        </header>

        {/* Single-Line Borderless Global Properties Strip */}
        <button
          type="button"
          className={`studio-ol-meta-strip ${settingsOpen ? 'is-open' : ''}`}
          aria-expanded={settingsOpen}
          onClick={toggleSettings}
        >
          <span className="studio-ol-meta-items">
            <span className="studio-ol-meta-item studio-ol-meta-item--style">
              <span className="studio-ol-swatch" aria-hidden="true">
                {activeSwatches.map((hex, i) => (
                  <i key={`${hex}-${i}`} style={{ background: hex }} />
                ))}
              </span>
              <span className="studio-ol-meta-val">{resolvedCatalog?.name || outline.styleId}</span>
            </span>

            <span className="studio-ol-meta-dot" aria-hidden="true">·</span>

            <span className="studio-ol-meta-item">
              {tr('讲演 {0}m', talkMin)}{qaMin > 0 ? (' ' + tr('· 答辩 {0}m', qaMin)) : ''}
            </span>

            {(brandLabel || outline.logoAsset || outline.logoAssetDark) && (
              <>
                <span className="studio-ol-meta-dot" aria-hidden="true">·</span>
                <span
                  className="studio-ol-meta-item"
                  title={
                    outline.logoAsset && outline.logoAssetDark
                      ? tr('已设置浅/深双态品牌页眉 Logo')
                      : outline.logoAsset || outline.logoAssetDark
                        ? tr('已设置品牌页眉 Logo')
                        : undefined
                  }
                >
                  {brandLabel && <span>{brandLabel}</span>}
                  {(outline.logoAsset || outline.logoAssetDark) && (
                    <span className="studio-ol-meta-logo" aria-label={tr('已设置品牌 Logo')}>
                      <RiImage2Line size={12} aria-hidden="true" />
                      {!brandLabel && (
                        <span>{outline.logoAsset && outline.logoAssetDark ? tr('浅/深 Logo') : tr('已设 Logo')}</span>
                      )}
                    </span>
                  )}
                </span>
              </>
            )}

            {outline.boundaries.length > 0 && (
              <>
                <span className="studio-ol-meta-dot" aria-hidden="true">·</span>
                <span className="studio-ol-meta-item">
                  {tr('边界约束 {0} 条', outline.boundaries.length)}
                </span>
              </>
            )}
          </span>

          <span className="studio-ol-meta-toggle">
            <span>{settingsOpen ? tr('收起') : tr('设置')}</span>
            <RiArrowDownSLine
              size={14}
              className={`studio-outline-chevron ${settingsOpen ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </span>
        </button>

        <ConfigProvider componentDisabled={disabled}>
          <div className="studio-outline-stack">
            {/* Flat Collapsible Global Settings */}
            {settingsOpen && (
              <section className="studio-outline-settings" aria-label={tr('全局设置')}>
                <div className="studio-field">
                  <label>{tr('视觉风格')}</label>
                  <div className="studio-style-pills">
                    {catalogs.map((c) => {
                      const swatches = (
                        c.palette && c.palette.length > 0 ? c.palette : [c.accentColor, c.pageBg]
                      ).slice(0, 3);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          className={`studio-style-pill ${outline.styleId === c.id ? 'is-active' : ''}`}
                          disabled={disabled}
                          onClick={() => onPickStyle(c.id)}
                        >
                          <span className="studio-ol-swatch studio-ol-swatch--card" aria-hidden="true">
                            {swatches.map((hex, i) => (
                              <i key={`${hex}-${i}`} style={{ background: hex }} />
                            ))}
                          </span>
                          <strong>{c.name}</strong>
                          <span>{tr('{0} 种版式', c.layouts.length)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="studio-field-grid">
                  <div className="studio-field">
                    <label>{tr('方案名称')}</label>
                    <Input
                      size="small"
                      value={outline.projectName}
                      placeholder={tr('输入汇报总标题')}
                      onChange={(e) => onChange({ ...outline, projectName: e.target.value })}
                    />
                  </div>
                  <div className="studio-field">
                    <label>
                      {tr('品牌署名')}
                      {(outline.logoAsset || outline.logoAssetDark) && (
                        <span className="studio-ol-label-note">
                          {' '}· {outline.logoAsset && outline.logoAssetDark ? tr('已设浅/深双态 Logo') : tr('已设 Logo')}
                        </span>
                      )}
                    </label>
                    <div className="studio-logo-field-stack">
                      <Input
                        size="small"
                        value={outline.brandName}
                        placeholder={tr('页眉角标署名')}
                        onChange={(e) => onChange({ ...outline, brandName: e.target.value })}
                      />
                      <div className="studio-logo-dual-acts">
                        <Button
                          size="small"
                          icon={<RiImage2Line size={13} />}
                          loading={applyingLibraryLogo}
                          disabled={disabled || applyingLibraryLogo}
                          onClick={() => setLogoPickerOpen(true)}
                        >
                          {tr('从资源库选 Logo')}
                        </Button>
                        <Button
                          size="small"
                          icon={<RiUpload2Line size={13} />}
                          disabled={disabled || applyingLibraryLogo}
                          onClick={() => {
                            if (onChooseLogo) {
                              void onChooseLogo();
                            } else {
                              void api.studioChooseLogo().catch((err) => {
                                const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
                                message.error(raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
                              });
                            }
                          }}
                        >
                          {tr('上传本地文件')}
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="studio-field-grid">
                  <div className="studio-field">
                    <label>{tr('讲演时长')}</label>
                    <InputNumber
                      size="small"
                      min={1}
                      max={120}
                      suffix={tr('分钟')}
                      className="studio-full-width"
                      value={talkMin}
                      onChange={(v) => v && onChange({ ...outline, talkSec: v * 60 })}
                    />
                  </div>
                  <div className="studio-field">
                    <label>{tr('答辩时长')}</label>
                    <InputNumber
                      size="small"
                      min={0}
                      max={90}
                      suffix={tr('分钟')}
                      className="studio-full-width"
                      value={qaMin}
                      onChange={(v) => v !== null && onChange({ ...outline, qaSec: v * 60 })}
                    />
                  </div>
                </div>

                <div className="studio-field">
                  <label>{tr('核心定位')}</label>
                  <Input
                    size="small"
                    value={outline.positioning}
                    placeholder={tr('一句话概括整份方案的核心主张或定位')}
                    onChange={(e) => onChange({ ...outline, positioning: e.target.value })}
                  />
                </div>

                <div className="studio-field">
                  <label>{tr('边界约束')}</label>
                  <Input.TextArea
                    rows={2}
                    value={boundariesDraft}
                    placeholder={tr('每行一条安全或责任红线，将自动带入现场答辩助手')}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setBoundariesDraft(raw);
                      const nextBoundaries = parseBoundaries(raw);
                      if (!sameStringArray(nextBoundaries, outline.boundaries)) {
                        onChange({
                          ...outline,
                          boundaries: nextBoundaries,
                        });
                      }
                    }}
                    onBlur={() => {
                      const normalized = parseBoundaries(boundariesDraft);
                      setBoundariesDraft(normalized.join('\n'));
                      if (!sameStringArray(normalized, outline.boundaries)) {
                        onChange({
                          ...outline,
                          boundaries: normalized,
                        });
                      }
                    }}
                  />
                </div>
              </section>
            )}

            {/* Narrative Slides Section */}
            <section className="studio-outline-list-section" aria-label={tr('大纲页面列表')}>
              <div className="studio-outline-list-head">
                <div className="studio-outline-list-head__left">
                  <span className="studio-outline-list-head__label">
                    {tr('大纲 · {0} 页', outline.slides.length)}
                  </span>
                  {pendingCount > 0 && (
                    <span className="studio-ol-pending-badge">{tr('含 {0} 页待生成', pendingCount)}</span>
                  )}
                </div>
                <button
                  type="button"
                  className="studio-ol-ghost-btn studio-ol-ghost-btn--compact"
                  disabled={disabled}
                  onClick={() => addSlideAfter(outline.slides.length - 1)}
                >
                  <RiAddLine size={13.5} aria-hidden="true" />
                  <span>{tr('新增一页')}</span>
                </button>
              </div>

              <SortableOutlineList slides={outline.slides} containerRef={slidesContainerRef} onMove={moveSlide}>
                {outline.slides.map((s, idx) => {
                  const isEditing = !disabled && editingId === s.id;
                  const isPending = Boolean(hasSlides && pendingSlideIds?.has(s.id));
                  const slideCode = `P${String(idx + 1).padStart(2, '0')}`;
                  const titleText = normalizeSingleLineText(s.title).trim();
                  const chapterText = normalizeSingleLineText(s.chapter).trim();
                  const conclusionText = normalizeSingleLineText(s.conclusion).trim();
                  const bulletLines = !isEditing ? formatOutlineBulletLines(s.pointsMarkdown) : [];
                  const notesText = !isEditing ? normalizeEscapedNewlines(s.speakerIntent).trim() : '';
                  const hasReadingBody = Boolean(conclusionText || bulletLines.length > 0 || notesText);
                  const shortLayout = layoutName(s.layoutId, resolvedCatalog, catalogs);
                  const selectValue = s.layoutId === 'custom' ? 'auto' : s.layoutId;

                  if (!isEditing) {
                    return (
                      <SortableSlide
                        key={s.id}
                        id={s.id}
                        index={idx}
                        disabled={disabled || outline.slides.length < 2}
                        className={`studio-slide-item studio-ol-doc ${isPending ? 'is-pending' : ''} ${disabled ? 'is-disabled' : ''}`}
                        onClick={(e) => handleReadingBlockClick(e, s.id, isPending)}
                      >
                        <div className="studio-ol-doc__head">
                          <span className="studio-slide-num">{slideCode}</span>

                          <div className="studio-ol-doc__title-wrap">
                            <h3 className="studio-ol-doc__title">
                              {titleText || tr('未填写标题')}
                            </h3>
                            {isPending && (
                              <span className="studio-slide-item__pending-tag">{tr('待生成')}</span>
                            )}
                          </div>

                          <div className="studio-ol-doc__right">
                            <span className="studio-slide-item__meta-text">
                              {chapterText && (
                                <>
                                  <span className="studio-slide-item__meta-chap" title={chapterText}>
                                    {chapterText}
                                  </span>
                                  <span className="studio-ol-meta-dot" aria-hidden="true">·</span>
                                </>
                              )}
                              <span>{shortLayout}</span>
                              <span className="studio-ol-meta-dot" aria-hidden="true">·</span>
                              <span className="studio-slide-item__sec">{formatSlideSec(s.budgetSec)}</span>
                            </span>

                            <button
                              type="button"
                              className="studio-ol-edit-btn"
                              disabled={disabled}
                              aria-expanded={false}
                              aria-label={tr('编辑 {0}{1}', slideCode, titleText ? ` ${titleText}` : '')}
                              onClick={(e) => {
                                e.stopPropagation();
                                enterEdit(s.id, isPending);
                              }}
                            >
                              <RiEditLine size={12.5} aria-hidden="true" />
                              <span>{tr('编辑')}</span>
                            </button>
                          </div>
                        </div>

                        <div className="studio-ol-doc__body">
                          {conclusionText && (
                            <p className="studio-ol-doc__conclusion">
                              {renderInlineBold(conclusionText)}
                            </p>
                          )}

                          {bulletLines.length > 0 && (
                            <ul className="studio-ol-doc__bullets">
                              {bulletLines.map((line, lineIdx) => (
                                <li key={`${s.id}-b-${lineIdx}`}>{renderInlineBold(line)}</li>
                              ))}
                            </ul>
                          )}

                          {notesText && (
                            <div className="studio-ol-doc__notes">
                              <span className="studio-ol-doc__notes-label">{tr('口播')}</span>
                              <p className="studio-ol-doc__notes-text">{notesText}</p>
                            </div>
                          )}

                          {!hasReadingBody && (
                            <p className="studio-ol-doc__empty">{tr('点击补充本页要点…')}</p>
                          )}
                        </div>
                      </SortableSlide>
                    );
                  }

                  return (
                    <SortableSlide
                      key={s.id}
                      id={s.id}
                      index={idx}
                      disabled={disabled || outline.slides.length < 2}
                      className={`studio-slide-item is-active is-editing ${isPending ? 'is-pending' : ''}`}
                    >
                      <div
                        className="studio-slide-item__head"
                        onClick={(e) => {
                          const target = e.target as HTMLElement | null;
                          if (target?.closest('button, a, input, textarea, select')) return;
                          exitEdit();
                        }}
                      >
                        <span className="studio-slide-num">{slideCode}</span>

                        <div className="studio-slide-item__main">
                          <div className="studio-slide-item__title-line">
                            <span className="studio-slide-item__title" title={titleText}>
                              {titleText || tr('未填写标题')}
                            </span>
                            {isPending && (
                              <span className="studio-slide-item__pending-tag">{tr('待生成')}</span>
                            )}
                          </div>
                        </div>

                        <div className="studio-slide-item__meta">
                          <span className="studio-slide-item__meta-text">
                            {chapterText && (
                              <>
                                <span className="studio-slide-item__meta-chap" title={chapterText}>
                                  {chapterText}
                                </span>
                                <span className="studio-ol-meta-dot" aria-hidden="true">·</span>
                              </>
                            )}
                            <span>{shortLayout}</span>
                            <span className="studio-ol-meta-dot" aria-hidden="true">·</span>
                            <span className="studio-slide-item__sec">{formatSlideSec(s.budgetSec)}</span>
                          </span>
                          <button
                            type="button"
                            className="studio-ol-edit-btn is-done"
                            aria-expanded={true}
                            aria-label={tr('完成编辑 {0}', slideCode)}
                            onClick={(e) => {
                              e.stopPropagation();
                              exitEdit();
                            }}
                          >
                            <RiCheckLine size={13} aria-hidden="true" />
                            <span>{tr('完成')}</span>
                          </button>
                        </div>
                      </div>

                      <div className="studio-slide-item__body">
                        {/* Row 1: Full-width Slide Title */}
                        <div className="studio-field studio-ol-title-field">
                          <label>{tr('页标题')}</label>
                          <Input
                            className="studio-ol-title-input"
                            value={s.title}
                            placeholder={tr('输入本页结论式标题')}
                            onChange={(e) => updateSlide(idx, { title: e.target.value })}
                          />
                        </div>

                        {/* Row 2: Compact 1-Line Property Strip (Chapter · Layout · Duration) */}
                        <div className="studio-ol-props-row">
                          <div className="studio-field studio-ol-prop studio-ol-prop--chapter">
                            <label>{tr('章节')}</label>
                            <Input
                              size="small"
                              value={s.chapter}
                              placeholder={tr('所属章节')}
                              onChange={(e) => updateSlide(idx, { chapter: e.target.value })}
                            />
                          </div>

                          <div className="studio-field studio-ol-prop studio-ol-prop--layout">
                            <label>{tr('版式')}</label>
                            <Select
                              size="small"
                              className="studio-ol-layout-select"
                              value={selectValue}
                              onChange={(layoutId) => updateSlide(idx, { layoutId })}
                              optionLabelProp="shortLabel"
                              labelRender={(props) => {
                                const rawVal = typeof props.value === 'string' ? props.value : selectValue;
                                if (rawVal === 'auto' || rawVal === 'custom') return tr('自适应');
                                return layoutName(rawVal, resolvedCatalog, catalogs);
                              }}
                              options={layoutSelectOptions}
                              optionRender={(option) => (
                                <div
                                  className="studio-ol-layout-opt"
                                  title={option.data.desc || option.data.shortLabel}
                                >
                                  <span className="studio-ol-layout-opt__name">
                                    {option.data.shortLabel}
                                  </span>
                                  {option.data.desc && (
                                    <span className="studio-ol-layout-opt__desc">
                                      {option.data.desc}
                                    </span>
                                  )}
                                </div>
                              )}
                              popupMatchSelectWidth={false}
                            />
                          </div>

                          <div className="studio-field studio-ol-prop studio-ol-prop--sec">
                            <label>{tr('时长')}</label>
                            <InputNumber
                              size="small"
                              min={10}
                              max={600}
                              step={5}
                              suffix={tr('秒')}
                              className="studio-full-width"
                              value={s.budgetSec}
                              onChange={(v) => v && updateSlide(idx, { budgetSec: v })}
                            />
                          </div>
                        </div>

                        {/* Concise Content Fields */}
                        <div className="studio-field">
                          <label>{tr('核心结论')}</label>
                          <Input
                            size="small"
                            value={normalizeSingleLineText(s.conclusion)}
                            placeholder={tr('一句话概括本页核心结论（建议 40 字以内）')}
                            onChange={(e) => updateSlide(idx, { conclusion: e.target.value })}
                          />
                        </div>

                        <div className="studio-field">
                          <label>{tr('页面要点')}</label>
                          <Input.TextArea
                            autoSize={{ minRows: 3, maxRows: 8 }}
                            value={normalizeEscapedNewlines(s.pointsMarkdown)}
                            placeholder={tr('每行一条结构化要点，按版式容量精炼')}
                            onChange={(e) => updateSlide(idx, { pointsMarkdown: e.target.value })}
                          />
                        </div>

                        <div className="studio-field">
                          <label>{tr('口播备注')}</label>
                          <Input.TextArea
                            className="studio-ol-notes-input"
                            autoSize={{ minRows: 2, maxRows: 5 }}
                            value={normalizeEscapedNewlines(s.speakerIntent)}
                            placeholder={tr('画面放不下的论据与过渡细节，仅作口播参考')}
                            onChange={(e) => updateSlide(idx, { speakerIntent: e.target.value })}
                          />
                        </div>

                        <div className="studio-slide-item__tools">
                          <div className="studio-slide-item__tools-left">
                            <button
                              type="button"
                              className="studio-ol-tool-btn"
                              disabled={disabled || idx === 0}
                              onClick={() => moveSlide(idx, idx - 1)}
                            >
                              <RiArrowUpLine size={13} aria-hidden="true" />
                              <span>{tr('上移')}</span>
                            </button>
                            <button
                              type="button"
                              className="studio-ol-tool-btn"
                              disabled={disabled || idx === outline.slides.length - 1}
                              onClick={() => moveSlide(idx, idx + 1)}
                            >
                              <RiArrowDownLine size={13} aria-hidden="true" />
                              <span>{tr('下移')}</span>
                            </button>
                            <button
                              type="button"
                              className="studio-ol-tool-btn"
                              disabled={disabled}
                              onClick={() => addSlideAfter(idx)}
                            >
                              <RiAddLine size={13} aria-hidden="true" />
                              <span>{tr('下方插一页')}</span>
                            </button>
                          </div>

                          <div className="studio-slide-item__tools-right">
                            <Popconfirm
                              title={tr('删除第 {0} 页「{1}」？', idx + 1, titleText || tr('未命名页面'))}
                              description={tr('该页大纲要点、结论与讲演意图将被移除，且无法撤销。')}
                              okText={tr('删除')}
                              cancelText={tr('取消')}
                              okButtonProps={{ danger: true }}
                              disabled={disabled || outline.slides.length <= 1}
                              onConfirm={() => removeSlide(idx)}
                            >
                              <button
                                type="button"
                                className="studio-ol-tool-btn studio-ol-tool-btn--danger"
                                disabled={disabled || outline.slides.length <= 1}
                              >
                                <RiDeleteBinLine size={13} aria-hidden="true" />
                                <span>{tr('删除')}</span>
                              </button>
                            </Popconfirm>

                            <button
                              type="button"
                              className="studio-ol-done-btn"
                              onClick={exitEdit}
                            >
                              <RiCheckLine size={13} aria-hidden="true" />
                              <span>{tr('完成')}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    </SortableSlide>
                  );
                })}
              </SortableOutlineList>
            </section>
          </div>
        </ConfigProvider>
      </div>

      <AssetPickerModal
        open={logoPickerOpen}
        mode="single"
        title={tr('从资源库选择品牌 Logo')}
        subtitle={tr('支持浅底标准版与深底反白版自动配对，单色 SVG 将自动生成深底反白版本')}
        wikis={wikis}
        activeWikiId={activeWikiId}
        defaultKind="logo"
        onSelect={(picked) => {
          setLogoPickerOpen(false);
          if (picked[0]) void handlePickLibraryLogo(picked[0]);
        }}
        onClose={() => setLogoPickerOpen(false)}
      />
    </div>
  );
});
