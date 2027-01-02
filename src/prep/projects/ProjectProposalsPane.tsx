import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowDownSLine,
  RiArrowUpLine,
  RiAttachment2,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiDownload2Line,
  RiEditLine,
  RiFilePpt2Line,
  RiFileTextLine,
  RiFolderTransferLine,
  RiHtml5Line,
  RiLoader4Line,
  RiMagicLine,
  RiMoreFill,
  RiPaletteLine,
  RiPlayFill,
  RiSave3Line,
  RiSlideshowLine,
  RiSparkling2Line,
  RiUploadCloud2Line,
} from '@remixicon/react';
import { App as AntApp, Button, Dropdown, Input, Modal, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FileDropHint } from '../shared/FileDropHint';
import { useStudioFileDrop } from '../studio/useStudioFileDrop';
import { deckTitle } from '../../../electron/deck-match';
import type { ProjectProposal } from '../../../electron/project-proposals';
import type {
  DeckSummary,
  PptStyleId,
  PresentationInfo,
  StudioHubAttachment,
  StyleCatalog,
  WikiDetail,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { formatShortcutLabel } from '../../shared/platform';
import { usePdfCoverUrl } from '../pdf';
import {
  clearStudioProjectPersistence,
  deleteSession,
  getSession,
  isNonEmptyString,
  PERSIST_KEYS,
  SESSION_KEYS,
  setSession,
  usePersistedState,
} from '../statePersist';
import {
  InlineAttachmentEditor,
  type InlineAttachmentEditorHandle,
} from '../studio/InlineAttachmentEditor';
import { formatRelativeTime } from '../studio/StudioHub';
import { ProjectIcon } from './ProjectIcon';

const MAX_PASTE_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

interface ProjectPptDraft {
  prompt: string;
  attachments: StudioHubAttachment[];
}

const EMPTY_PROJECT_PPT_DRAFT: ProjectPptDraft = { prompt: '', attachments: [] };

const FALLBACK_STYLES: Array<{ id: PptStyleId; name: string; dotColor: string }> = [
  { id: 'cobalt-white', get name() { return tr('钴蓝极白 · 科技白皮书'); }, dotColor: '#1B1AB4' },
  { id: 'obsidian-editorial', get name() { return tr('曜石黑 · 瑞士编辑极简'); }, dotColor: '#0A0A0A' },
  { id: 'teal-paper', get name() { return tr('青黛纸白 · 智研编辑'); }, dotColor: '#20808D' },
  { id: 'ink-grid', get name() { return tr('墨黑极简 · 瑞士网格'); }, dotColor: '#141517' },
  { id: 'violet-pioneer', get name() { return tr('电光紫 · 黑白先锋咨询'); }, dotColor: '#A100FF' },
  { id: 'vitality-green', get name() { return tr('锐黑生机绿 · 科技趋势报告'); }, dotColor: '#76BC21' },
  { id: 'soft-glow-editorial', get name() { return tr('柔光编辑 · 年度趋势洞察'); }, dotColor: '#19A1B1' },
  { id: 'cobalt-risograph', get name() { return tr('电光蓝 · 暖米纸编辑网格'); }, dotColor: '#0E3BFA' },
];

const STYLE_SWATCH_DOT: Record<string, string> = {
  'cobalt-white': '#1B1AB4',
  'obsidian-editorial': '#0A0A0A',
  'teal-paper': '#20808D',
  'ink-grid': '#141517',
  'violet-pioneer': '#A100FF',
  'vitality-green': '#76BC21',
  'soft-glow-editorial': '#19A1B1',
  'cobalt-risograph': '#0E3BFA',
};

const DRAFT_SKELETON_WIDTHS = ['68%', '54%', '62%', '46%'];

function cleanRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ── Inline Project-Context PPT Composer ─────────────────────────────────────

export function ProjectPptComposer({
  project,
  activePagesCount,
  catalogs,
  hasKey,
  running,
  autoFocus,
  initialPrompt,
  onOpenSettings,
  onGoRawTab,
  onStartedStudio,
  onOpenedStudio,
}: {
  project: WikiDetail;
  activePagesCount: number;
  catalogs: StyleCatalog[];
  hasKey: boolean;
  running: boolean;
  autoFocus?: boolean;
  initialPrompt?: string;
  onOpenSettings(): void;
  onGoRawTab(): void;
  onStartedStudio(studioProjectId: string): void;
  onOpenedStudio(studioProjectId: string): void;
}) {
  const { message } = AntApp.useApp();
  const draftKey = `${SESSION_KEYS.wikiPptComposerDraftPrefix}:${project.id}`;
  const [prompt, setPromptRaw] = useState<string>(() =>
    typeof initialPrompt === 'string'
      ? initialPrompt
      : getSession<ProjectPptDraft>(draftKey, EMPTY_PROJECT_PPT_DRAFT).prompt,
  );
  const [attachments, setAttachmentsRaw] = useState<StudioHubAttachment[]>(() =>
    typeof initialPrompt === 'string'
      ? []
      : getSession<ProjectPptDraft>(draftKey, EMPTY_PROJECT_PPT_DRAFT).attachments,
  );
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  const setPrompt = useCallback(
    (next: string | ((prev: string) => string)) => {
      const val = typeof next === 'function' ? next(promptRef.current) : next;
      if (val === promptRef.current) return;
      promptRef.current = val;
      setPromptRaw(val);
      setSession<ProjectPptDraft>(`${SESSION_KEYS.wikiPptComposerDraftPrefix}:${projectIdRef.current}`, {
        prompt: val,
        attachments: attachmentsRef.current,
      });
    },
    [],
  );

  const setAttachments = useCallback(
    (next: StudioHubAttachment[] | ((prev: StudioHubAttachment[]) => StudioHubAttachment[])) => {
      const val = typeof next === 'function' ? next(attachmentsRef.current) : next;
      if (val === attachmentsRef.current) return;
      attachmentsRef.current = val;
      setAttachmentsRaw(val);
      setSession<ProjectPptDraft>(`${SESSION_KEYS.wikiPptComposerDraftPrefix}:${projectIdRef.current}`, {
        prompt: promptRef.current,
        attachments: val,
      });
    },
    [],
  );

  const clearProjectPptDraft = useCallback(() => {
    promptRef.current = '';
    attachmentsRef.current = [];
    setPromptRaw('');
    setAttachmentsRaw([]);
    deleteSession(`${SESSION_KEYS.wikiPptComposerDraftPrefix}:${projectIdRef.current}`);
  }, []);

  const [styleId, setStyleId] = usePersistedState<PptStyleId>(
    PERSIST_KEYS.studioPreferredStyle,
    'cobalt-white',
    { validate: isNonEmptyString },
  );
  const [submitting, setSubmitting] = useState(false);
  const editorRef = useRef<InlineAttachmentEditorHandle>(null);
  const projectIdRef = useRef(project.id);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Heal stale/deleted custom style once catalogs have hydrated
  useEffect(() => {
    if (catalogs.length === 0) return;
    if (!catalogs.some((c) => c.id === styleId)) {
      setStyleId(catalogs[0].id);
    }
  }, [catalogs, styleId, setStyleId]);

  // Sync initialPrompt when caller opens modal with a pre-filled chat idea
  useEffect(() => {
    if (typeof initialPrompt === 'string') {
      promptRef.current = initialPrompt;
      setPromptRaw(initialPrompt);
    }
  }, [initialPrompt]);

  // Isolate composer draft per project so switching projects restores each project's own draft.
  useEffect(() => {
    if (projectIdRef.current !== project.id) {
      projectIdRef.current = project.id;
      const loaded =
        typeof initialPrompt === 'string'
          ? { prompt: initialPrompt, attachments: [] }
          : getSession<ProjectPptDraft>(`${SESSION_KEYS.wikiPptComposerDraftPrefix}:${project.id}`, EMPTY_PROJECT_PPT_DRAFT);
      promptRef.current = loaded.prompt;
      attachmentsRef.current = loaded.attachments;
      setPromptRaw(loaded.prompt);
      setAttachmentsRaw(loaded.attachments);
    }
  }, [project.id, initialPrompt]);

  useEffect(() => {
    if (autoFocus) {
      window.requestAnimationFrame(() => editorRef.current?.focus());
    }
  }, [autoFocus, project.id]);

  const styleOptions = useMemo(() => {
    const base = catalogs.length > 0 ? catalogs : FALLBACK_STYLES;
    return base.map((c) => ({
      id: c.id,
      name: c.name,
      dotColor: STYLE_SWATCH_DOT[c.id] ?? ('accentColor' in c ? c.accentColor : '#1A56C2'),
      isCustom: 'source' in c && c.source === 'custom',
    }));
  }, [uiLocale(), catalogs]);

  const currentStyle = styleOptions.find((s) => s.id === styleId) ?? styleOptions[0];

  const appendAttachments = useCallback((incoming: StudioHubAttachment[]) => {
    if (incoming.length === 0) return;
    setAttachments((prev) => {
      const next = [...prev];
      for (const item of incoming) {
        if (item.filePath) {
          const idx = next.findIndex((x) => x.filePath === item.filePath);
          if (idx >= 0) {
            next[idx] = item;
            continue;
          }
        }
        next.push(item);
      }
      return next;
    });
  }, []);

  const readImageFile = useCallback(
    (file: File) => {
      if (file.size > MAX_PASTE_IMAGE_BYTES) {
        message.warning(tr('图片「{0}」超过 10 MB，请压缩后再添加', file.name || tr('粘贴图片')));
        return;
      }
      const targetProjectId = projectIdRef.current;
      const reader = new FileReader();
      reader.onload = () => {
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
        if (typeof reader.result !== 'string') return;
        setAttachments((prev) => [
          ...prev,
          {
            id: `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            kind: 'image',
            name: file.name || tr('粘贴图片.png'),
            sizeBytes: file.size || undefined,
            dataUrl: reader.result as string,
          },
        ]);
      };
      reader.onerror = () => {
        if (!mountedRef.current) return;
        message.error(tr('读取图片「{0}」失败', file.name || tr('粘贴图片')));
      };
      reader.readAsDataURL(file);
    },
    [message],
  );

  const handlePickFiles = async (kind: 'any' | 'doc' | 'image' | 'video') => {
    if (submitting) return;
    try {
      const picked = await api.studioPickHubFiles(kind);
      if (picked?.length) {
        appendAttachments(picked);
        requestAnimationFrame(() => editorRef.current?.focus());
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    }
  };

  const handleImportPptx = async (pptxPath?: string) => {
    if (submitting || running) return;
    setSubmitting(true);
    try {
      const opts = {
        styleId,
        wikiId: project.id,
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        autoRunAgent: hasKey,
      };
      const res = pptxPath
        ? await api.studioImportPptx(pptxPath, opts)
        : await api.studioChooseImportPptx(opts);
      if (res?.projectId) {
        clearProjectPptDraft();
        if (hasKey) onStartedStudio(res.projectId);
        else onOpenedStudio(res.projectId);
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async () => {
    if ((!prompt.trim() && attachments.length === 0) || submitting || running) return;
    if (!hasKey) {
      message.warning(tr('请先在「模型服务」中配置可用的 API Key 或 CLI 通道'));
      onOpenSettings();
      return;
    }
    if (attachments.length === 1 && attachments[0].filePath?.toLowerCase().endsWith('.pptx')) {
      await handleImportPptx(attachments[0].filePath);
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.studioStartFromHub({
        prompt: prompt.trim(),
        styleId,
        attachments,
        wikiId: project.id,
      });
      if (res?.projectId) {
        clearProjectPptDraft();
        onStartedStudio(res.projectId);
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const { dragCount, dropProps } = useStudioFileDrop({
    scope: project.id,
    disabled: submitting,
    importPptx: !attachments.length && !running ? handleImportPptx : undefined,
    addAttachments(items) {
      appendAttachments(items);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
  });

  const removeAttachments = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    setAttachments((prev) => prev.filter((x) => !drop.has(x.id)));
  }, []);

  const canSend = (prompt.trim().length > 0 || attachments.length > 0) && !submitting && !running;
  const hasContext = project.rawSources.length > 0 || activePagesCount > 0 || project.qaItems.length > 0;

  return (
    <div
      className={`wk-composer wk-composer--collapsible is-expanded ${dragCount ? 'is-dragging' : ''}`}
      {...dropProps}
    >
      <FileDropHint count={dragCount} label={tr('松开添加参考资料')} />
      <div className="wk-composer__main">
        <InlineAttachmentEditor
          ref={editorRef}
          className="wk-composer__input"
          value={prompt}
          attachments={attachments}
          disabled={submitting || running}
          ariaLabel={tr('输入本场汇报主题与要求')}
          placeholder={tr('基于「{0}」的资料与口径，描述本场汇报主题、听众与时长…（{1} 发送，或拖入旧 .pptx 翻新）', project.name, formatShortcutLabel('⌘↩'))}
          onChange={setPrompt}
          onRemoveAttachments={removeAttachments}
          onPaste={(e) => {
            const items = Array.from(e.clipboardData?.items ?? []);
            const imgs = items
              .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
              .map((it) => it.getAsFile())
              .filter((f): f is File => f !== null);
            if (imgs.length === 0) return;
            if (!e.clipboardData.getData('text/plain')) e.preventDefault();
            imgs.forEach(readImageFile);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
        />
      </div>

      <div className="wk-composer__foot">
        <div className="wk-composer__tools">
          <Tooltip title={tr('添加文件（文档 / 图片 / 视频 / 旧 PPTX，支持拖入或 {0} 粘贴图片）', formatShortcutLabel('⌘V'))}>
            <button
              type="button"
              className="wk-composer__tool-btn"
              aria-label={tr('添加文件')}
              disabled={submitting || running}
              onClick={() => void handlePickFiles('any')}
            >
              <RiAttachment2 size={15} />
            </button>
          </Tooltip>
          {!hasContext && (
            <button type="button" className="wk-composer__ctx-hint" onClick={onGoRawTab}>
              {tr('暂未投喂资料 · 去投喂 →')}
            </button>
          )}
        </div>

        <div className="wk-composer__right">
          <Dropdown
            trigger={['click']}
            placement="topRight"
            disabled={submitting || running}
            menu={{
              items: styleOptions.map((opt) => ({
                key: opt.id,
                label: (
                  <span className="wk-style-opt">
                    <i className="wk-color-dot" style={{ background: opt.dotColor }} />
                    <span>
                      {opt.name}
                      {opt.isCustom && (
                        <em style={{ fontStyle: 'normal', fontSize: 10.5, opacity: 0.65, marginLeft: 5 }}>
                          {tr('自定义')}
                        </em>
                      )}
                    </span>
                    {opt.id === styleId && <RiCheckLine size={13} style={{ marginLeft: 'auto' }} />}
                  </span>
                ),
                onClick: () => setStyleId(opt.id),
              })),
            }}
          >
            <button type="button" className="wk-composer__style-btn" title={tr('选择 PPT 视觉模板风格')}>
              <RiPaletteLine size={13} />
              <i className="wk-color-dot" style={{ background: currentStyle?.dotColor }} />
              <span>{currentStyle?.name}</span>
              <RiArrowDownSLine size={13} />
            </button>
          </Dropdown>

          <button
            type="button"
            className="wk-composer__send"
            disabled={!canSend}
            aria-label={tr('在项目内生成 PPT')}
            title={canSend ? tr('开始创作（{0}）', formatShortcutLabel('⌘↩')) : tr('请输入本场汇报主题')}
            onClick={() => void handleSubmit()}
          >
            {submitting ? <RiLoader4Line size={14} className="spin" /> : <RiArrowUpLine size={15} />}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Unified Proposal Card (Merged Studio + Prep Deck) ───────────────────────

type SharedInViewPool = {
  observer: IntersectionObserver;
  listeners: Map<Element, (inView: boolean) => void>;
};

const sharedInViewPools = new Map<string, SharedInViewPool>();

function subscribeSharedInView(
  el: Element,
  rootMargin: string,
  cb: (inView: boolean) => void,
): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    cb(true);
    return () => {};
  }
  let pool = sharedInViewPools.get(rootMargin);
  if (!pool) {
    const listeners = new Map<Element, (inView: boolean) => void>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const listener = listeners.get(entry.target);
          if (listener) listener(entry.isIntersecting);
        }
      },
      { rootMargin },
    );
    pool = { observer, listeners };
    sharedInViewPools.set(rootMargin, pool);
  }
  pool.listeners.set(el, cb);
  pool.observer.observe(el);
  return () => {
    const activePool = sharedInViewPools.get(rootMargin);
    if (!activePool) return;
    activePool.listeners.delete(el);
    activePool.observer.unobserve(el);
    if (activePool.listeners.size === 0) {
      activePool.observer.disconnect();
      sharedInViewPools.delete(rootMargin);
    }
  };
}

export function useInView(ref: React.RefObject<Element>, rootMargin = '600px 0px'): boolean {
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return subscribeSharedInView(el, rootMargin, setInView);
  }, [ref, rootMargin]);
  return inView;
}

const COVER_LOGICAL_W = 640;
const COVER_LOGICAL_H = 360;

export const ProposalThumb = memo(function ProposalThumb({
  proposal,
  inView,
  compact = false,
  className,
}: {
  proposal: ProjectProposal;
  inView: boolean;
  compact?: boolean;
  className?: string;
}) {
  const { studio, deck } = proposal;
  const showLiveCover = Boolean(
    studio && (studio.hasDeckHtml || (studio.phase === 'ready' && studio.slideCount > 0 && studio.hasDeckHtml !== false)),
  );
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const latestTransformRef = useRef<string>('');
  const [hasFit, setHasFit] = useState(false);

  useLayoutEffect(() => {
    if (!showLiveCover || !inView) return;
    const el = boxRef.current;
    if (!el) return;
    let rafId: number | null = null;
    let lastScale = -1;
    let lastLeft = -1;
    let lastTop = -1;

    const applySize = (w: number, h: number) => {
      if (w <= 0 || h <= 0) return;
      const scale = Math.min(w / COVER_LOGICAL_W, h / COVER_LOGICAL_H);
      const left = (w - COVER_LOGICAL_W * scale) / 2;
      const top = (h - COVER_LOGICAL_H * scale) / 2;
      if (
        Math.abs(lastScale - scale) < 0.0005 &&
        Math.abs(lastLeft - left) < 0.25 &&
        Math.abs(lastTop - top) < 0.25
      ) {
        return;
      }
      lastScale = scale;
      lastLeft = left;
      lastTop = top;
      const nextTransform = `translate3d(${left}px, ${top}px, 0) scale(${scale})`;
      latestTransformRef.current = nextTransform;
      const frame = frameRef.current;
      if (frame) {
        frame.style.transform = nextTransform;
      } else {
        setHasFit(true);
      }
    };

    applySize(el.clientWidth, el.clientHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const w = rect ? rect.width : el.clientWidth;
      const h = rect ? rect.height : el.clientHeight;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        applySize(w, h);
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [showLiveCover, inView]);

  // Only extract a lightweight page-1 thumbnail when no Studio live cover is shown and the card is near the viewport.
  const coverUrl = usePdfCoverUrl(deck?.pdfExportedAt, deck?.id, !showLiveCover && inView, compact ? 220 : 280);

  const boxCls = `wk-prop-thumb-box${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`;

  if (showLiveCover && studio) {
    return (
      <div ref={boxRef} className={boxCls} aria-hidden="true">
        {inView && hasFit && (
          <iframe
            ref={frameRef}
            className="wk-prop-card__frame wk-prop-card__frame--scaled"
            src={`studio://project/${encodeURIComponent(studio.id)}/deck/cover.html?v=${studio.deckVersion || 1}`}
            title={proposal.title}
            tabIndex={-1}
            aria-hidden="true"
            loading="lazy"
            sandbox="allow-scripts"
            style={{
              width: COVER_LOGICAL_W,
              height: COVER_LOGICAL_H,
              transform: latestTransformRef.current,
            }}
          />
        )}
      </div>
    );
  }
  if (deck && coverUrl) {
    return (
      <div className={boxCls} aria-hidden="true">
        <img
          className="wk-prop-card__frame wk-prop-card__img"
          src={coverUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
        />
      </div>
    );
  }

  const maxLines = compact ? 2 : 4;
  const titles = (studio?.cover?.outlineTitles ?? []).map((t) => t.trim()).filter(Boolean).slice(0, maxLines);
  return (
    <div className={`wk-prop-draft${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`} aria-hidden="true">
      {titles.length > 0
        ? titles.map((line, i) => (
            <div key={i} className="wk-prop-draft__line">
              <i>{`P${String(i + 1).padStart(2, '0')}`}</i>
              <span>{line}</span>
            </div>
          ))
        : DRAFT_SKELETON_WIDTHS.slice(0, maxLines).map((w, i) => (
            <div key={i} className="wk-prop-draft__line">
              <i>{`P${String(i + 1).padStart(2, '0')}`}</i>
              <b style={{ width: w }} />
            </div>
          ))}
    </div>
  );
});

export function ProposalCard({
  proposal,
  projects,
  projectBadge,
  viewMode = 'grid',
  listActions,
  busy,
  studioHasKey,
  currentProjectId,
  selectable = false,
  selecting = false,
  selected = false,
  onToggleSelect,
  duplicateMetaSuffix,
  draggableForProject,
  onDragProposalStart,
  onDragProposalEnd,
  onOpenStudio,
  onOpenDeck,
  onOpenProject,
  onStartDeckShow,
  onDeleteDeck,
  onStartedStudio,
  onRefresh,
}: {
  proposal: ProjectProposal;
  projects: WikiSummary[];
  projectBadge?: WikiSummary | null;
  viewMode?: 'grid' | 'list';
  listActions?: ReactNode;
  busy: boolean;
  studioHasKey: boolean;
  currentProjectId: string | null;
  selectable?: boolean;
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?(proposal: ProjectProposal): void;
  duplicateMetaSuffix?: string | null;
  draggableForProject?: boolean;
  onDragProposalStart?(proposal: ProjectProposal): void;
  onDragProposalEnd?(): void;
  onOpenStudio(studioId: string): void;
  onOpenDeck(deckId: string): void;
  onOpenProject?(projectId: string): void;
  onStartDeckShow(sourcePath: string): void;
  onDeleteDeck(deck: DeckSummary): void;
  onStartedStudio(studioId: string): void;
  onRefresh(): void;
}) {
  useUiLocale();
  const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);
  const { message, modal } = AntApp.useApp();
  const cardRef = useRef<HTMLElement>(null);
  const inView = useInView(cardRef);
  const [menuOpen, setMenuOpen] = useState(false);
  const [draggingCard, setDraggingCard] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [redesigning, setRedesigning] = useState(false);

  const { studio, deck } = proposal;
  const studioReady = Boolean(studio && studio.phase === 'ready' && studio.slideCount > 0);
  const canPlay = studioReady || Boolean(deck);
  const canRedesignExternal = !studio && Boolean(deck && deck.sourcePath.toLowerCase().endsWith('.pptx'));
  const showSelectCheckbox = Boolean(selectable && onToggleSelect);
  const isSelecting = showSelectCheckbox && Boolean(selecting);

  const handlePrimaryClick = () => {
    if (isSelecting) {
      onToggleSelect?.(proposal);
      return;
    }
    if (studio) onOpenStudio(studio.id);
    else if (deck) onOpenDeck(deck.id);
  };

  const handlePlay = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (busy) return;
    try {
      if (studioReady && studio) {
        await api.studioStartProjectShow(studio.id, 1);
      } else if (deck) {
        onStartDeckShow(deck.sourcePath);
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    }
  };

  const handleRedesign = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!deck || busy || redesigning) return;
    setRedesigning(true);
    const key = `proj-redesign-pptx-${deck.id}`;
    message.open({ key, type: 'loading', content: tr('正在提取 PPT 内容与图片…'), duration: 0 });
    try {
      const res = await api.studioImportPptx(deck.sourcePath, {
        ...(currentProjectId ? { wikiId: currentProjectId } : deck.wikiId ? { wikiId: deck.wikiId } : {}),
        autoRunAgent: studioHasKey,
      });
      message.destroy(key);
      if (res?.projectId) {
        onStartedStudio(res.projectId);
      }
    } catch (err) {
      message.open({ key, type: 'error', content: cleanRpcError(err) });
    } finally {
      setRedesigning(false);
    }
  };

  const handleMoveToProject = async (targetProjectId: string | null) => {
    try {
      let ok = false;
      if (studio) {
        ok = await api.studioAssignProjectWiki(studio.id, targetProjectId);
      } else if (deck) {
        ok = await api.assignDeckWiki(deck.id, targetProjectId);
      } else {
        return;
      }
      onRefresh();
      if (!ok) {
        message.warning(tr('该文稿正在生成中或已不存在，暂无法更改项目归属'));
        return;
      }
      const targetName = targetProjectId ? projects.find((p) => p.id === targetProjectId)?.name : null;
      message.success(targetName ? tr('已移入项目「{0}」', targetName) : tr('已移至未归类文稿'));
    } catch (err) {
      message.error(cleanRpcError(err));
    }
  };

  const handleConfirmRename = async () => {
    if (!studio || renaming) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      message.warning(tr('请输入方案名称'));
      return;
    }
    setRenaming(true);
    try {
      await api.studioRenameProject(studio.id, trimmed);
      setRenameOpen(false);
      onRefresh();
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setRenaming(false);
    }
  };

  const activeProjects = projects.filter((p) => !p.archived);
  const moveChildren: MenuProps['items'] = [
    ...activeProjects.map((p) => ({
      key: `move:${p.id}`,
      label: (
        <span className="wk-style-opt">
          <ProjectIcon icon={p.icon} size={14} className="wk-proj-icon" />
          <span>{p.name}</span>
          {proposal.projectId === p.id && <RiCheckLine size={13} style={{ marginLeft: 'auto' }} />}
        </span>
      ),
      disabled: proposal.projectId === p.id,
      onClick: () => void handleMoveToProject(p.id),
    })),
    ...(proposal.projectId
      ? [
          ...(activeProjects.length > 0 ? [{ type: 'divider' as const }] : []),
          {
            key: 'move:__none__',
            label: tr('移至未归类文稿'),
            onClick: () => void handleMoveToProject(null),
          },
        ]
      : []),
  ];

  const menuItems: MenuProps['items'] = [
    ...(studio
      ? [
          {
            key: 'edit-studio',
            icon: <RiSparkling2Line size={14} />,
            label: tr('在创作坊编辑 PPT'),
          },
        ]
      : []),
    ...(deck
      ? [
          {
            key: 'open-deck',
            icon: <RiFileTextLine size={14} />,
            label: tr('打开备战台讲稿'),
          },
        ]
      : []),
    ...(canRedesignExternal
      ? [
          {
            key: 'redesign',
            icon: <RiMagicLine size={14} />,
            label: tr('导入创作坊翻新排版'),
          },
        ]
      : []),
    ...(studioReady
      ? [
          { type: 'divider' as const },
          {
            key: 'export-pptx',
            icon: <RiSlideshowLine size={14} />,
            label: tr('导出可编辑 PPTX'),
          },
          {
            key: 'export-pdf',
            icon: <RiDownload2Line size={14} />,
            label: tr('导出 PDF'),
          },
          {
            key: 'export-html',
            icon: <RiHtml5Line size={14} />,
            label: tr('导出独立演示 HTML'),
          },
        ]
      : []),
    ...(studio
      ? [
          {
            key: 'rename',
            icon: <RiEditLine size={14} />,
            label: tr('重命名…'),
          },
        ]
      : []),
    ...(moveChildren.length > 0
      ? [
          { type: 'divider' as const },
          {
            key: 'move',
            icon: <RiFolderTransferLine size={14} />,
            label: proposal.projectId ? tr('移动到其他项目') : tr('归入项目'),
            children: moveChildren,
          },
        ]
      : []),
    { type: 'divider' as const },
    {
      key: 'delete',
      danger: true,
      icon: <RiDeleteBinLine size={14} />,
      label: studio ? tr('删除创作坊方案') : tr('删除提词卡'),
    },
  ];

  const stageTag =
    proposal.sourceKind === 'studio'
      ? proposal.stage === 'synced'
        ? tr('创作坊 · 含提词卡')
        : proposal.stage === 'slides'
          ? tr('创作坊')
          : tr('大纲草稿')
      : proposal.sourceKind === 'pdf'
        ? 'PDF'
        : 'PPTX';

  const metaParts: string[] = [];
  if (proposal.slideCount > 0) metaParts.push(tr('{0} 页', proposal.slideCount));
  if (deck?.timing) metaParts.push(tr('{0} 分钟', Math.round(deck.timing.talkSec / 60)));
  metaParts.push(formatRelativeTime(proposal.updatedAt));

  const canDragCard = Boolean(draggableForProject && (studio || deck) && !busy);

  const moreDropdown = (
    <Dropdown
      trigger={['click']}
      placement="bottomRight"
      open={menuOpen}
      onOpenChange={setMenuOpen}
      menu={{
        items: menuItems,
        onClick: async ({ key, domEvent }) => {
          domEvent.stopPropagation();
          setMenuOpen(false);
          if (key === 'edit-studio' && studio) onOpenStudio(studio.id);
          else if (key === 'open-deck' && deck) onOpenDeck(deck.id);
          else if (key === 'redesign') await handleRedesign();
          else if (key === 'export-pptx' && studio) {
            await api.studioExportProjectPptx(studio.id).catch((e) => message.error(cleanRpcError(e)));
          } else if (key === 'export-pdf' && studio) {
            await api.studioExportProjectPdf(studio.id).catch((e) => message.error(cleanRpcError(e)));
          } else if (key === 'export-html' && studio) {
            await api.studioExportProjectHtml(studio.id).catch((e) => message.error(cleanRpcError(e)));
          } else if (key === 'rename' && studio) {
            setRenameValue(studio.title || '');
            setRenameOpen(true);
          } else if (key === 'delete') {
            if (studio) {
              modal.confirm({
                title: tr('删除方案「{0}」？', proposal.title),
                content: tr('该方案的大纲与 HTML 画布文件将移入废纸篓；如已同步备战台，备战台提词卡可独立保留或另行删除。'),
                okText: tr('删除方案'),
                okButtonProps: { danger: true },
                cancelText: tr('取消'),
                onOk: async () => {
                  try {
                    await api.studioDeleteProject(studio.id);
                    clearStudioProjectPersistence(studio.id);
                    onRefresh();
                  } catch (err) {
                    message.error(cleanRpcError(err));
                  }
                },
              });
            } else if (deck) {
              onDeleteDeck(deck);
            }
          }
        },
      }}
    >
      <button
        type="button"
        className="overview-more"
        aria-label={tr('「{0}」更多操作', proposal.title)}
        onClick={(e) => e.stopPropagation()}
      >
        <RiMoreFill size={14} />
      </button>
    </Dropdown>
  );

  const selectLabel = selected
    ? t(`取消选中文稿「${proposal.title}」`, `Deselect "${proposal.title}"`)
    : t(`选中文稿「${proposal.title}」`, `Select "${proposal.title}"`);
  const listReadyLabel =
    viewMode === 'list' && proposal.readyCount > 0 && proposal.slideCount > 0
      ? proposal.readyCount >= proposal.slideCount
        ? t('提词已就绪', 'Script ready')
        : uiLocale() === 'en'
          ? `Script ${proposal.readyCount}/${proposal.slideCount}`
          : `提词 ${proposal.readyCount}/${proposal.slideCount}`
      : null;

  return (
    <>
      <article
        ref={cardRef}
        role="button"
        tabIndex={0}
        aria-label={isSelecting ? selectLabel : tr('打开「{0}」', proposal.title)}
        aria-pressed={isSelecting ? Boolean(selected) : undefined}
        draggable={canDragCard}
        className={`wk-prop-card ${viewMode === 'list' ? 'is-list' : ''} ${showSelectCheckbox ? 'is-selectable' : ''} ${isSelecting ? 'is-selecting' : ''} ${selected ? 'is-selected' : ''} ${menuOpen ? 'is-menu-open' : ''} ${draggingCard ? 'is-dragging' : ''}`}
        onClick={handlePrimaryClick}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handlePrimaryClick();
          }
        }}
        onDragStart={(e) => {
          if (!canDragCard) return;
          setDraggingCard(true);
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/aside-proposal-key', proposal.key);
          onDragProposalStart?.(proposal);
        }}
        onDragEnd={() => {
          setDraggingCard(false);
          onDragProposalEnd?.();
        }}
      >
        {viewMode === 'list' && showSelectCheckbox && (
          <button
            type="button"
            className={`wk-prop-card__list-check ${selected ? 'is-checked' : ''}`}
            aria-label={selectLabel}
            aria-pressed={Boolean(selected)}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect?.(proposal);
            }}
          >
            <RiCheckLine size={10} aria-hidden="true" />
          </button>
        )}

        <div className="wk-prop-card__thumb">
          <div className="wk-prop-card__sheet">
            <ProposalThumb proposal={proposal} inView={inView} compact={viewMode === 'list'} />
          </div>
          {viewMode !== 'list' && showSelectCheckbox && (
            <button
              type="button"
              className={`wk-prop-card__select-box ${selected ? 'is-checked' : ''}`}
              aria-label={selectLabel}
              aria-pressed={Boolean(selected)}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSelect?.(proposal);
              }}
            >
              <RiCheckLine size={10} aria-hidden="true" />
            </button>
          )}
          <div className="wk-prop-card__overlay">
            {canPlay ? (
              <Tooltip title={tr('放映')}>
                <button
                  type="button"
                  className="wk-prop-card__play"
                  disabled={busy}
                  onClick={(e) => void handlePlay(e)}
                >
                  <RiPlayFill size={13} />
                  <span>{tr('放映')}</span>
                </button>
              </Tooltip>
            ) : (
              <span />
            )}

            <div className="wk-prop-card__quick">
              {studio && deck && (
                <Tooltip title={tr('打开备战台讲稿与排练')}>
                  <button
                    type="button"
                    className="wk-prop-card__pill"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenDeck(deck.id);
                    }}
                  >
                    <RiFileTextLine size={12} />
                    <span>{tr('讲稿')}</span>
                  </button>
                </Tooltip>
              )}
              {canRedesignExternal && (
                <Tooltip title={tr('导入创作坊翻新排版与讲稿')}>
                  <button
                    type="button"
                    className="wk-prop-card__pill"
                    disabled={busy || redesigning}
                    onClick={(e) => void handleRedesign(e)}
                  >
                    <RiMagicLine size={12} />
                    <span>{tr('翻新')}</span>
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
        </div>

        <div className="wk-prop-card__body">
          <div className="wk-prop-card__row">
            <div className="wk-prop-card__title-group">
              <h3
                className="wk-prop-card__title"
                title={duplicateMetaSuffix ? `${proposal.title} · ${duplicateMetaSuffix}` : proposal.title}
              >
                <button
                  type="button"
                  className="wk-prop-card__title-btn"
                  style={{
                    all: 'unset',
                    cursor: 'pointer',
                    display: 'block',
                    width: '100%',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    handlePrimaryClick();
                  }}
                >
                  {proposal.title}
                </button>
              </h3>
              {duplicateMetaSuffix && (
                <span className="wk-prop-card__dup-suffix" title={duplicateMetaSuffix}>
                  {duplicateMetaSuffix}
                </span>
              )}
            </div>
            {viewMode !== 'list' && moreDropdown}
          </div>
          <div className="wk-prop-card__meta">
            <span className={`wk-prop-tag wk-prop-tag--${proposal.sourceKind}`}>{stageTag}</span>
            {listReadyLabel && (
              <span
                className={`wk-prop-ready-pill ${proposal.readyCount >= proposal.slideCount ? 'is-ready' : ''}`}
              >
                {listReadyLabel}
              </span>
            )}
            {projectBadge && (
              <button
                type="button"
                className="wk-proj-pill"
                title={tr('进入项目「{0}」', projectBadge.name)}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenProject?.(projectBadge.id);
                }}
              >
                <ProjectIcon icon={projectBadge.icon} size={11} className="wk-proj-icon" />
                <span>{projectBadge.name}</span>
              </button>
            )}
            <span className="wk-prop-card__stat">{metaParts.join(' · ')}</span>
          </div>
        </div>

        {viewMode === 'list' && (
          <div
            className="wk-prop-card__list-end"
            onClick={(e) => e.stopPropagation()}
          >
            {listActions}
            {moreDropdown}
          </div>
        )}
      </article>

      <Modal
        title={tr('重命名方案')}
        open={renameOpen}
        onCancel={() => !renaming && setRenameOpen(false)}
        onOk={() => void handleConfirmRename()}
        okText={tr('保存')}
        cancelText={tr('取消')}
        confirmLoading={renaming}
        width={400}
        destroyOnHidden
      >
        <div style={{ paddingTop: 8 }}>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onPressEnter={(e) => {
              if (!e.nativeEvent.isComposing) void handleConfirmRename();
            }}
            placeholder={tr('请输入方案名称')}
            maxLength={80}
            autoFocus
          />
        </div>
      </Modal>
    </>
  );
}

// ── Live PowerPoint Presentation Row (shown on Overview when PowerPoint is open) ──

export function isAbsolutePresentationPath(p: string): boolean {
  if (!p) return false;
  return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);
}

export function folderOf(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2) return '';
  const parent = parts[parts.length - 2];
  return /^[a-zA-Z]:$/.test(parent) ? '' : parent;
}

export function OpenPresentationRow({
  info,
  deck,
  project,
  busy,
  onPrepare,
  onOpenDeck,
  onOpenProject,
  onDeleteDeck,
  onStartShow,
  onRedesign,
}: {
  info: PresentationInfo;
  deck?: DeckSummary;
  project?: WikiSummary;
  busy: boolean;
  onPrepare(): void;
  onOpenDeck(id: string): void;
  onOpenProject?(projectId: string): void;
  onDeleteDeck(deck: DeckSummary): void;
  onStartShow(): void;
  onRedesign(): void;
}) {
  const neverSaved = !isAbsolutePresentationPath(info.path);
  const canRedesign = !neverSaved && info.path.toLowerCase().endsWith('.pptx');
  const ready = deck && deck.readyCount === deck.slideCount && deck.slideCount === info.slideCount;
  const coverUrl = usePdfCoverUrl(deck?.pdfExportedAt, deck?.id, true, 280);
  const name = deckTitle(info.name);

  return (
    <article className="wk-open-row">
      <div className="wk-open-row__cover">
        {coverUrl ? (
          <img
            src={coverUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
          />
        ) : (
          <span className="wk-open-row__blank">
            <RiFilePpt2Line size={22} />
            <span>{deck ? '' : tr('准备后显示封面')}</span>
          </span>
        )}
      </div>
      <div className="wk-open-row__body">
        <div className="wk-open-row__title-line">
          <h3 title={info.name}>{name}</h3>
          <span className="wk-open-row__tags">
            {project && (
              <button
                type="button"
                className="wk-proj-pill"
                title={tr('进入项目「{0}」', project.name)}
                onClick={() => onOpenProject?.(project.id)}
              >
                <ProjectIcon icon={project.icon} size={11} className="wk-proj-icon" />
                <span>{project.name}</span>
              </button>
            )}
            {deck &&
              (ready ? (
                <em className="wk-open-tag wk-open-tag--ok">{tr('已就绪')}</em>
              ) : (
                <em className="wk-open-tag">{tr('还差 {0} 页', deck.slideCount - deck.readyCount)}</em>
              ))}
            {!info.saved && !neverSaved && <em className="wk-open-tag wk-open-tag--warn">{tr('有未保存修改')}</em>}
            {neverSaved && <em className="wk-open-tag wk-open-tag--warn">{tr('未保存')}</em>}
          </span>
        </div>
        <span className="wk-open-row__meta">
          {tr('{0} 页', info.slideCount)}{!neverSaved && folderOf(info.path) ? ` · ${folderOf(info.path)}` : ''}
        </span>
        <div className="wk-open-row__actions">
          {neverSaved ? (
            <Tooltip title={tr('在 PowerPoint 里按 {0} 保存后就能准备', formatShortcutLabel('⌘S'))}>
              <Button size="small" icon={<RiSave3Line size={14} />} disabled>
                {tr('请先保存')}
              </Button>
            </Tooltip>
          ) : deck && deck.slideCount > 0 ? (
            <>
              <Button size="small" type="primary" icon={<RiPlayFill size={14} />} onClick={onStartShow} disabled={busy}>
                {tr('放映')}
              </Button>
              <Button size="small" icon={<RiFileTextLine size={14} />} onClick={() => onOpenDeck(deck.id)} disabled={busy}>
                {deck.readyCount > 0 ? tr('打开讲稿') : tr('进入工作台')}
              </Button>
            </>
          ) : (
            <Button size="small" type="primary" icon={<RiSparkling2Line size={14} />} onClick={onPrepare} disabled={busy}>
              {tr('开始准备')}
            </Button>
          )}
          {canRedesign && (
            <Tooltip title={tr('导入 PPT 创作坊重新排版并优化讲稿')}>
              <Button size="small" icon={<RiMagicLine size={14} />} onClick={onRedesign} disabled={busy}>
                {tr('翻新')}
              </Button>
            </Tooltip>
          )}
          {deck && (
            <Tooltip title={tr('删除这份演示文稿的提词卡和记录，原文件不会动')}>
              <button
                type="button"
                className="wk-icon-btn wk-icon-btn--danger"
                onClick={() => onDeleteDeck(deck)}
                disabled={busy}
                aria-label={tr('删除提词卡')}
              >
                <RiDeleteBinLine size={15} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
    </article>
  );
}

// Re-export icon for convenience in ProjectSpace empty actions
export { RiUploadCloud2Line };
