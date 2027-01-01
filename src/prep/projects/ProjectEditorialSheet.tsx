import { displayQaBadge } from '../../../electron/wiki-locale';
import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiArrowRightUpLine,
  RiChat3Line,
  RiChatQuoteLine,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiErrorWarningLine,
  RiEyeLine,
  RiFileCopyLine,
  RiFileTextLine,
  RiFolderOpenLine,
  RiLoader4Line,
  RiRobot2Line,
  RiSearchLine,
  RiStickyNoteAddLine,
  RiUploadCloud2Line,
} from '@remixicon/react';
import { Dropdown, Input, Popconfirm, Tooltip } from 'antd';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useFileDrop } from '../shared/useFileDrop';
import { createPortal } from 'react-dom';
import type {
  AssetKind,
  MeetingListItem,
  WikiDetail,
  WikiPageSlug,
  WikiPathTarget,
  WikiQaItem,
  WikiSummary,
  WikiTaskStatus,
} from '../../../electron/types';
import { ErrorBoundary } from '../../shared/ErrorBoundary';
import { isOverlayElementVisible } from '../../shared/overlayGuard';
import { AssetBrowser } from '../assets/AssetBrowser';
import { useOptionalAssetLibraryContext } from '../assets/AssetLibraryContext';
import {
  AssetUploadModal,
  buildStagedUploadItems,
  type StagedUploadItem,
} from '../assets/AssetUploadModal';
import { ChatText } from '../studio/ChatText';
import { isWindowsChrome } from '../../shared/platform';
import { ProjectMeetingsPane } from './ProjectMeetingsPane';
import {
  EDITORIAL_PAGE_META,
  isWikiPagePlaceholder,
  type EditorialSheetTarget,
} from './ProjectMemoryRail';

/** Overlays stacked ABOVE ProjectEditorialSheet (excludes `.wk-ed-sheet-backdrop` itself). */
const SHEET_BLOCKING_OVERLAY_SELECTOR = [
  '.settings-modal-backdrop',
  '.tpl-modal-backdrop',
  '.ast-modal-backdrop',
  '.ant-modal-wrap:not([style*="display: none"])',
  '.ant-modal-root .ant-modal',
  '.ant-drawer-open',
  '.ant-popover:not(.ant-popover-hidden)',
  '.ant-dropdown:not(.ant-dropdown-hidden)',
  '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
  '[role="listbox"]',
].join(', ');

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return tr('{0} 月 {1} 日', d.getMonth() + 1, d.getDate());
}

export interface ProjectEditorialSheetProps {
  project: WikiDetail;
  allWikis?: WikiSummary[];
  target: EditorialSheetTarget | null;
  meetings: MeetingListItem[];
  recordingActive: boolean;
  stanceChars: number;
  isBusyHere: boolean;
  busy?: WikiTaskStatus | null;
  copiedPathKey: string | null;
  // Wiki editing state (owned by WikiPage so dirty-guard stays unified)
  editingSlug: WikiPageSlug | null;
  editDraft: string;
  editBaseMarkdown: string | null;
  savingEdit: boolean;
  onStartEditPage(slug: WikiPageSlug, currentMarkdown: string, title: string, empty: boolean): void;
  onChangeEditDraft(val: string): void;
  onCancelEditPage(): void;
  onReloadExternalMarkdown(markdown: string): void;
  onSaveEditPage(slug: WikiPageSlug, hasExternalUpdate: boolean): void;
  // Q&A state & actions
  qaBadges: Array<[string, number]>;
  qaBadgeFilter: string;
  qaQuery: string;
  filteredQa: WikiQaItem[];
  highlightedQaId: string | null;
  onQaBadgeFilterChange(badge: string): void;
  onQaQueryChange(q: string): void;
  onOpenQaModal(item?: WikiQaItem): void;
  onDeleteQa(qaId: string): void;
  // Raw sources state & actions
  rawQuery: string;
  filteredRawSources: WikiDetail['rawSources'];
  loadingRawId: string | null;
  onRawQueryChange(q: string): void;
  onOpenRawPreview(sourceId: string): void;
  onDeleteRaw(sourceId: string): void;
  onChooseFiles(): void;
  onOpenNoteModal(): void;
  onDropFiles(paths: string[]): Promise<void>;
  onClickSourceChip(label: string): void;
  // Conflicts & Meetings & Navigation
  highlightedConflictId: string | null;
  onResolveConflict(conflictId: string, choice: 'keep' | 'adopt'): void;
  onStartRecording(mode: 'online' | 'offline'): void;
  onImportAudio(): void;
  onOpenMeeting(meetingId: string): void;
  onOpenStudioProject?(studioId: string, wikiId?: string | null): void;
  onOpenGlobalAssets?(wikiId?: string | null): void;
  onGoLive(): void;
  onCopyWikiPath(target: WikiPathTarget, feedbackKey?: string): void;
  onCopyAgentGuide(feedbackKey?: string): void;
  onOpenFinder(): void;
  onAskInChat(prompt: string): void;
  onSelectTarget(next: EditorialSheetTarget): void;
  onClose(): void;
  quickIngestSlot: ReactNode;
}

export const ProjectEditorialSheet = memo(function ProjectEditorialSheet({
  project,
  allWikis = [],
  target,
  meetings,
  recordingActive,
  stanceChars,
  isBusyHere,
  busy = null,
  copiedPathKey,
  editingSlug,
  editDraft,
  editBaseMarkdown,
  savingEdit,
  onStartEditPage,
  onChangeEditDraft,
  onCancelEditPage,
  onReloadExternalMarkdown,
  onSaveEditPage,
  qaBadges,
  qaBadgeFilter,
  qaQuery,
  filteredQa,
  highlightedQaId,
  onQaBadgeFilterChange,
  onQaQueryChange,
  onOpenQaModal,
  onDeleteQa,
  rawQuery,
  filteredRawSources,
  loadingRawId,
  onRawQueryChange,
  onOpenRawPreview,
  onDeleteRaw,
  onChooseFiles,
  onOpenNoteModal,
  onDropFiles,
  onClickSourceChip,
  highlightedConflictId,
  onResolveConflict,
  onStartRecording,
  onImportAudio,
  onOpenMeeting,
  onOpenStudioProject,
  onOpenGlobalAssets,
  onGoLive,
  onCopyWikiPath,
  onCopyAgentGuide,
  onOpenFinder,
  onAskInChat,
  onSelectTarget,
  onClose,
  quickIngestSlot,
}: ProjectEditorialSheetProps) {
  useUiLocale();
  const [highlightedRawId, setHighlightedRawId] = useState<string | null>(null);
  const rawHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rawQueryRef = useRef(rawQuery);
  rawQueryRef.current = rawQuery;
  const filteredRawSourcesRef = useRef(filteredRawSources);
  filteredRawSourcesRef.current = filteredRawSources;

  useEffect(() => {
    if (rawHighlightTimerRef.current) {
      clearTimeout(rawHighlightTimerRef.current);
      rawHighlightTimerRef.current = null;
    }
    if (target?.section !== 'raw' || !target.sourceId) {
      setHighlightedRawId(null);
      return;
    }
    const targetSourceId = target.sourceId;
    if (rawQueryRef.current && !filteredRawSourcesRef.current.some((s) => s.id === targetSourceId)) {
      onRawQueryChange('');
    }
    setHighlightedRawId(targetSourceId);
    let cancelled = false;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (cancelled) return;
        const el = document.querySelector(`[data-raw-id="${CSS.escape(targetSourceId)}"]`);
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    });
    rawHighlightTimerRef.current = setTimeout(() => {
      setHighlightedRawId((cur) => (cur === targetSourceId ? null : cur));
      rawHighlightTimerRef.current = null;
    }, 2400);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (rawHighlightTimerRef.current) {
        clearTimeout(rawHighlightTimerRef.current);
        rawHighlightTimerRef.current = null;
      }
    };
  }, [target, onRawQueryChange]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const blocking = document.querySelectorAll(SHEET_BLOCKING_OVERLAY_SELECTOR);
      for (let i = 0; i < blocking.length; i += 1) {
        if (isOverlayElementVisible(blocking[i])) return;
      }
      const isEditable = (el: Element | null) => {
        if (!el) return false;
        if (el instanceof HTMLElement && el.isContentEditable) return true;
        const tag = el.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      };
      if (
        isEditable(e.target instanceof Element ? e.target : null) ||
        isEditable(document.activeElement)
      ) {
        return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, target]);

  const pendingMemoryMeetings = useMemo(
    () => meetings.filter((m) => m.pendingMemoryCount > 0),
    [meetings],
  );
  const pendingMemoryCount = useMemo(
    () => pendingMemoryMeetings.reduce((acc, m) => acc + m.pendingMemoryCount, 0),
    [pendingMemoryMeetings],
  );
  const triageTotal = project.conflicts.length + pendingMemoryCount;

  const assetCtx = useOptionalAssetLibraryContext();
  const projectAssetCount = useMemo(
    () => (assetCtx?.assets ?? []).filter((a) => a.scope === 'project' && a.wikiId === project.id).length,
    [assetCtx?.assets, project.id],
  );
  const [assetUploadOpen, setAssetUploadOpen] = useState(false);
  const [assetUploadDefaultKind, setAssetUploadDefaultKind] = useState<AssetKind | 'auto'>('auto');
  const [stagedAssetItems, setStagedAssetItems] = useState<StagedUploadItem[]>([]);

  const { dragCount: docDragCount, dropProps: docDropProps } = useFileDrop({
    target: 'documents',
    disabled: isBusyHere || target?.section === 'assets',
    disabledHint: tr('当前有资料正在编译，请等待本批完成后再拖入'),
    onFiles: ({ paths }) => onDropFiles(paths),
  });

  const { dragCount: assetDragCount, dropProps: assetDropProps } = useFileDrop({
    target: 'asset',
    disabled: target?.section !== 'assets' || assetUploadOpen,
    onFiles: ({ paths, images }) => {
      const staged = buildStagedUploadItems(paths, images);
      if (staged.length === 0) return;
      setStagedAssetItems(staged);
      setAssetUploadDefaultKind('auto');
      setAssetUploadOpen(true);
    },
  });

  const isAssetSection = target?.section === 'assets';
  const dragCount = isAssetSection ? assetDragCount : docDragCount;
  const dropProps = isAssetSection ? assetDropProps : docDropProps;
  const isDragOver = dragCount > 0;
  const dropLabel = isAssetSection
    ? dragCount > 1
      ? tr('松开添加 {0} 个项目素材', dragCount)
      : tr('松开添加项目素材')
    : dragCount > 1
      ? tr('松开导入 {0} 个文件并更新项目记忆', dragCount)
      : tr('松开导入资料并更新项目记忆');
  if (!target) return null;

  const activePage =
    target.section === 'wiki'
      ? project.pages.find((p) => p.slug === target.slug) ?? project.pages[0]
      : null;

  const crumbTitle =
    target.section === 'wiki' && activePage
      ? `${EDITORIAL_PAGE_META[activePage.slug].num} ${EDITORIAL_PAGE_META[activePage.slug].title}`
      : target.section === 'triage'
        ? tr('待确认动态')
        : target.section === 'qa'
          ? tr('答辩真题库')
          : target.section === 'raw'
            ? tr('原始资料')
            : target.section === 'assets'
              ? tr('项目素材')
              : tr('关联会议');

  const sheetContent = (
    <div
      className="wk-ed-sheet-backdrop wiki-portal-scope"
      role="dialog"
      aria-modal="true"
      aria-label={`${project.name} · ${crumbTitle}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="wk-ed-sheet">
        {/* Left Clean Navigation Rail (template-detail.png parity) */}
        <nav className="wk-ed-sheet__nav" aria-label={tr('项目知识目录')}>
          <div className="wk-ed-sheet__nav-group">
            <div className="wk-ed-sheet__nav-label">{tr('知识脉络')}</div>
            {project.pages.map((p) => {
              const meta = EDITORIAL_PAGE_META[p.slug];
              const isSelected = target.section === 'wiki' && target.slug === p.slug;
              const empty = isWikiPagePlaceholder(p.markdown);
              return (
                <button
                  key={p.slug}
                  type="button"
                  className={`wk-ed-sheet__nav-item ${isSelected ? 'is-active' : ''}`}
                  onClick={() => onSelectTarget({ section: 'wiki', slug: p.slug })}
                >
                  <span className="wk-ed-sheet__nav-num">{meta.num}</span>
                  <span className="wk-ed-sheet__nav-text">{meta.title}</span>
                  <span className={`wk-ed-rail__dot ${empty ? '' : 'is-filled'}`} aria-hidden="true" />
                </button>
              );
            })}
          </div>

          <div className="wk-ed-sheet__nav-group">
            <div className="wk-ed-sheet__nav-label">{tr('项目资产')}</div>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'triage' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'triage' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('待确认动态')}</span>
              {triageTotal > 0 && (
                <span className="wk-ed-rail__warn-count">{triageTotal}</span>
              )}
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'qa' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'qa' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('答辩真题库')}</span>
              <span className="wk-ed-sheet__nav-cnt">{project.qaItems.length}</span>
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'raw' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'raw' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('原始资料')}</span>
              <span className="wk-ed-sheet__nav-cnt">{project.rawSources.length}</span>
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'meetings' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'meetings' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('关联会议')}</span>
              <span className="wk-ed-sheet__nav-cnt">{meetings.length}</span>
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'assets' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'assets' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('项目素材')}</span>
              <span className="wk-ed-sheet__nav-cnt">{projectAssetCount}</span>
            </button>
          </div>
        </nav>

        {/* Right Spacious Editorial Canvas */}
        <div
          className={`wk-ed-sheet__main ${isDragOver ? 'is-drag-over' : ''}`}
          {...dropProps}
        >
          <header className="wk-ed-sheet__head">
            <div className="wk-ed-sheet__crumb">
              <span className="wk-ed-sheet__proj">{project.name}</span>
              <span className="wk-crumb-sep">/</span>
              <strong>{crumbTitle}</strong>
            </div>
            <div className="wk-ed-sheet__head-acts">
              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: [
                    {
                      key: 'copy-dir',
                      icon: <RiFileCopyLine size={14} />,
                      label: tr('复制知识库目录地址'),
                      onClick: () => onCopyWikiPath({ kind: 'dir' }, 'drawer:path'),
                    },
                    {
                      key: 'copy-index',
                      icon: <RiFileTextLine size={14} />,
                      label: tr('复制目录索引地址 (index.md)'),
                      onClick: () => onCopyWikiPath({ kind: 'index' }, 'drawer:path'),
                    },
                    {
                      key: 'copy-agent',
                      icon: <RiRobot2Line size={14} />,
                      label: tr('复制给外部 Agent 的读取指引'),
                      onClick: () => onCopyAgentGuide('drawer:path'),
                    },
                    { type: 'divider' },
                    {
                      key: 'finder',
                      icon: <RiFolderOpenLine size={14} />,
                      label: isWindowsChrome() ? tr('在资源管理器中打开目录') : tr('在 Finder 中打开目录'),
                      onClick: onOpenFinder,
                    },
                  ],
                }}
              >
                <button
                  type="button"
                  className={`wk-drawer-act-btn ${copiedPathKey === 'drawer:path' ? 'is-copied' : ''}`}
                >
                  {copiedPathKey === 'drawer:path' ? <RiCheckLine size={13} /> : <RiFileCopyLine size={13} />}
                  <span>{copiedPathKey === 'drawer:path' ? tr('已复制') : tr('地址')}</span>
                </button>
              </Dropdown>
              {target.section === 'assets' ? (
                <>
                  {onOpenGlobalAssets && (
                    <button
                      type="button"
                      className="wk-drawer-act-btn"
                      onClick={() => {
                        onClose();
                        onOpenGlobalAssets(project.id);
                      }}
                    >
                      <span>{tr('全局资源库')}</span>
                      <RiArrowRightUpLine size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="wk-drawer-act-btn"
                    onClick={() => {
                      setStagedAssetItems([]);
                      setAssetUploadOpen(true);
                    }}
                  >
                    <RiAddLine size={13} />
                    <span>{tr('上传素材')}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="wk-drawer-act-btn"
                  disabled={isBusyHere}
                  onClick={onOpenNoteModal}
                >
                  <RiAddLine size={13} />
                  <span>{tr('笔记')}</span>
                </button>
              )}
              <button
                type="button"
                className="wk-icon-btn wk-drawer-close-btn"
                aria-label={tr('关闭精读弹层')}
                onClick={onClose}
              >
                <RiCloseLine size={16} />
              </button>
            </div>
          </header>

          {isBusyHere && busy && target.section !== 'raw' && (
            <div className="wk-ed-sheet__busy-bar" role="status">
              <RiLoader4Line size={13} className="spin" aria-hidden="true" />
              <span title={busy.label}>{busy.label}</span>
              {busy.total && busy.total > 1 && (
                <span className="wk-drop-strip__step">
                  {busy.current ?? 1} / {busy.total}
                </span>
              )}
            </div>
          )}

          {isDragOver && target.section !== 'raw' && (
            <div className="wk-ed-sheet__drop-veil" aria-hidden="true">
              <div className="wk-ed-sheet__drop-veil-card">
                <RiUploadCloud2Line size={22} />
                <strong>{dropLabel}</strong>
                <span>
                  {isAssetSection
                    ? tr('支持 PNG、JPG、WebP、GIF、AVIF 与单色 / 多色 SVG')
                    : tr('支持 PDF、Word、PPTX、Markdown、HTML 与纯文本')}
                </span>
              </div>
            </div>
          )}

          <div className="wk-ed-sheet__body">
            <div className="wk-ed-sheet__col">
              <ErrorBoundary
                label={tr('精读内容区')}
                resetKey={`${project.id}:${target.section}:${target.section === 'wiki' ? target.slug : ''}`}
              >
              {/* ── Section 1: Wide Wiki Page Reader / Inline Editor ── */}
              {target.section === 'wiki' && activePage && (() => {
                const info = EDITORIAL_PAGE_META[activePage.slug];
                const editing = editingSlug === activePage.slug;
                const empty = isWikiPagePlaceholder(activePage.markdown);
                const hasExternalUpdate =
                  editing && editBaseMarkdown !== null && activePage.markdown !== editBaseMarkdown;

                return (
                  <div className="wk-ed-doc">
                    <div className="wk-ed-doc__head">
                      <div>
                        <div className="wk-ed-doc__eyebrow">
                          <span>{tr('脉络 {0}', info.num)}</span>
                          {activePage.slug === 'stance-and-redlines' && (
                            <span>{tr('· 常驻缓存 {0} / 2,500 字', stanceChars.toLocaleString())}</span>
                          )}
                        </div>
                        <h2 className="wk-ed-doc__title">{info.title}</h2>
                        <p className="wk-ed-doc__hint">{info.hint}</p>
                      </div>

                      <div className="wk-ed-doc__acts">
                        {editing ? (
                          <>
                            <button
                              type="button"
                              className="wk-ghost-btn"
                              disabled={savingEdit}
                              onClick={onCancelEditPage}
                            >
                              {tr('取消')}
                            </button>
                            <button
                              type="button"
                              className="wk-btn wk-btn--primary wk-btn--sm"
                              disabled={savingEdit}
                              onClick={() => onSaveEditPage(activePage.slug, hasExternalUpdate)}
                            >
                              {tr('保存')}
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="wk-ghost-btn"
                              onClick={() =>
                                onCopyWikiPath({ kind: 'page', slug: activePage.slug }, `page:${activePage.slug}`)
                              }
                            >
                              {copiedPathKey === `page:${activePage.slug}` ? (
                                <RiCheckLine size={13} />
                              ) : (
                                <RiFileCopyLine size={13} />
                              )}
                              <span>{copiedPathKey === `page:${activePage.slug}` ? tr('已复制') : tr('地址')}</span>
                            </button>
                            {!empty && (
                              <button
                                type="button"
                                className="wk-ghost-btn wk-ghost-btn--primary"
                                onClick={() =>
                                  onAskInChat(
                                    tr('结合「{0}」的内容，帮我提炼成一段 30 秒口播要点', info.title),
                                  )
                                }
                              >
                                <RiChat3Line size={13} />
                                <span>{tr('去对话追问')}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="wk-btn wk-btn--sm"
                              onClick={() =>
                                onStartEditPage(activePage.slug, activePage.markdown, activePage.title, empty)
                              }
                            >
                              <RiEditLine size={13} />
                              <span>{tr('编辑')}</span>
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {editing ? (
                      <div className="wk-editor-wrap">
                        {hasExternalUpdate && (
                          <div className="wk-editor-conflict" role="alert">
                            <RiErrorWarningLine size={14} />
                            <span>{tr('后台 AI 编译已更新此板块；直接保存将以你的草稿为准。')}</span>
                            <button
                              type="button"
                              className="wk-btn wk-btn--sm"
                              onClick={() => onReloadExternalMarkdown(activePage.markdown)}
                            >
                              {tr('载入新版')}
                            </button>
                          </div>
                        )}
                        <Input.TextArea
                          value={editDraft}
                          onChange={(e) => onChangeEditDraft(e.target.value)}
                          autoSize={{ minRows: 10, maxRows: 24 }}
                          autoFocus
                        />
                      </div>
                    ) : empty ? (
                      <div className="wk-ed-doc__empty">
                        <p>{tr('尚未沉淀内容。可点击右上角「笔记」补充口述背景，或拖入项目文档自动编译填充。')}</p>
                        <button
                          type="button"
                          className="wk-btn wk-btn--sm"
                          disabled={isBusyHere}
                          onClick={onChooseFiles}
                        >
                          <RiUploadCloud2Line size={13.5} />
                          <span>{tr('选择文档投喂')}</span>
                        </button>
                      </div>
                    ) : (
                      <div className="wk-ed-doc__prose">
                        <ChatText
                          text={activePage.markdown}
                          onClickSourceChip={onClickSourceChip}
                        />
                      </div>
                    )}

                    <div className="wk-ed-doc__ingest">{quickIngestSlot}</div>
                  </div>
                );
              })()}

              {/* ── Section 2: Triage (Conflicts + Pending Meeting Memories) ── */}
              {target.section === 'triage' && (
                <div className="wk-ed-triage">
                  <div className="wk-ed-triage__head">
                    <h2>{tr('待确认动态与口径裁决')}</h2>
                    <p>{tr('确认后的新口径与会议记忆会自动写入对应知识脉络或答辩真题库。')}</p>
                  </div>

                  {triageTotal === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiCheckLine size={18} />
                      <div>{tr('当前没有待裁决的口径冲突或待入库会议记忆，项目知识已全部对齐。')}</div>
                    </div>
                  ) : (
                    <>
                      {project.conflicts.map((cf) => (
                        <div
                          key={cf.id}
                          data-conflict-id={cf.id}
                          className={`wk-conflict wk-conflict--hub ${
                            highlightedConflictId === cf.id ? 'is-cite-highlight' : ''
                          }`}
                        >
                          <div className="wk-conflict__head">
                            <span className="wk-conflict__title">
                              <RiErrorWarningLine size={14} />
                              <span>{tr('口径冲突：{0}', cf.topic)}</span>
                            </span>
                            <div className="wk-conflict__acts">
                              <button
                                type="button"
                                className="wk-btn wk-btn--sm wk-conflict-keep-btn"
                                disabled={isBusyHere}
                                onClick={() => onResolveConflict(cf.id, 'keep')}
                              >
                                {tr('保留旧口径')}
                              </button>
                              <button
                                type="button"
                                className="wk-btn wk-btn--primary wk-btn--sm"
                                disabled={isBusyHere}
                                onClick={() => onResolveConflict(cf.id, 'adopt')}
                              >
                                {tr('采纳新文档')}
                              </button>
                            </div>
                          </div>
                          <div className="wk-conflict__vs">
                            <div className="wk-conflict__box">
                              <strong>{tr('原口径：')}</strong>
                              {cf.existingClaim}
                              <small>{tr('来源：{0}', cf.existingSource)}</small>
                            </div>
                            <div className="wk-conflict__box">
                              <strong>{tr('新导入口径：')}</strong>
                              {cf.incomingClaim}
                              <small>{tr('来源：{0}', cf.incomingSource)}</small>
                            </div>
                          </div>
                        </div>
                      ))}

                      {pendingMemoryMeetings.length > 0 && (
                        <ProjectMeetingsPane
                          project={project}
                          meetings={pendingMemoryMeetings}
                          recordingActive={recordingActive}
                          onStartRecording={onStartRecording}
                          onImportAudio={onImportAudio}
                          onOpenMeeting={onOpenMeeting}
                          onGoLive={onGoLive}
                        />
                      )}
                    </>
                  )}
                </div>
              )}

              {/* ── Section 3: Q&A Defense Bank ── */}
              {target.section === 'qa' && (
                <div className="wk-ed-qa">
                  <div className="wk-ed-qa__bar">
                    <div className="wk-drawer-search">
                      <RiSearchLine size={13} className="wk-drawer-search__icon" aria-hidden="true" />
                      <input
                        type="text"
                        className="wk-drawer-search__input"
                        aria-label={tr('搜索真题')}
                        value={qaQuery}
                        onChange={(e) => onQaQueryChange(e.target.value)}
                        placeholder={tr('搜索真题或关键词…')}
                      />
                      {qaQuery && (
                        <button
                          type="button"
                          className="wk-drawer-search__clear"
                          aria-label={tr('清除搜索')}
                          onClick={() => onQaQueryChange('')}
                        >
                          <RiCloseLine size={13} />
                        </button>
                      )}
                    </div>
                    <Tooltip title={tr('复制答辩真题库文件地址 (pages/qa-bank.md)')}>
                      <button
                        type="button"
                        className={`wk-qa-path-btn ${copiedPathKey === 'qa:file' ? 'is-copied' : ''}`}
                        onClick={() => onCopyWikiPath({ kind: 'qa' }, 'qa:file')}
                      >
                        {copiedPathKey === 'qa:file' ? <RiCheckLine size={13} /> : <RiFileCopyLine size={13} />}
                      </button>
                    </Tooltip>
                    <button
                      type="button"
                      className="wk-btn wk-btn--sm wk-btn--primary"
                      onClick={() => onOpenQaModal()}
                    >
                      <RiAddLine size={13} />
                      <span>{tr('新增真题')}</span>
                    </button>
                  </div>

                  {qaBadges.length > 0 && (
                    <div className="wk-ed-qa__tags">
                      <button
                        type="button"
                        className={`wk-subtab ${qaBadgeFilter === 'all' ? 'is-active' : ''}`}
                        onClick={() => onQaBadgeFilterChange('all')}
                      >
                        {tr('全部 {0}', project.qaItems.length)}
                      </button>
                      {qaBadges.map(([badge, count]) => (
                        <button
                          key={badge}
                          type="button"
                          className={`wk-subtab ${qaBadgeFilter === badge ? 'is-active' : ''}`}
                          onClick={() => onQaBadgeFilterChange(badge)}
                        >
                          {displayQaBadge(badge)} {count}
                        </button>
                      ))}
                    </div>
                  )}

                  {filteredQa.length === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiChatQuoteLine size={18} />
                      <div>
                        {project.qaItems.length === 0
                          ? tr('还没有沉淀的答辩真题，可在对话后一键转存或手动录入。')
                          : tr('没有匹配的问题记录。')}
                      </div>
                    </div>
                  ) : (
                    <div className="wk-qa-stream">
                      {filteredQa.map((item) => (
                        <article
                          key={item.id}
                          data-qa-id={item.id}
                          className={`wk-qa-row ${
                            highlightedQaId === item.id ||
                            (target.section === 'qa' && target.qaId === item.id)
                              ? 'is-cite-highlight'
                              : ''
                          }`}
                        >
                          <div className="wk-qa-row__head">
                            <div className="wk-qa-row__meta">
                              <span className="wk-qa-badge">{displayQaBadge(item.badge)}</span>
                              <span className="wk-qa-hits">
                                {item.hits > 0 ? tr('实战 {0} 次', item.hits) : tr('待实战')}
                                {item.variants.length > 0 ? (' ' + tr('· {0} 种问法', item.variants.length + 1)) : ''}
                              </span>
                            </div>
                            <div className="wk-qa-row__ops">
                              <button
                                type="button"
                                className="wk-ghost-btn wk-ghost-btn--primary wk-qa-row__op"
                                onClick={() =>
                                  onAskInChat(
                                    tr('针对答辩真题「{0}」，请扮演严厉的客户或评委做一次二轮追问，并给出拆招话术。', item.question),
                                  )
                                }
                              >
                                <RiChat3Line size={12} />
                                <span>{tr('追问演练')}</span>
                              </button>
                              <button
                                type="button"
                                className="wk-ghost-btn wk-qa-row__op"
                                onClick={() => onOpenQaModal(item)}
                              >
                                <RiEditLine size={12} />
                                <span>{tr('编辑')}</span>
                              </button>
                              <Popconfirm
                                title={tr('删除这条答辩真题？')}
                                okText={tr('删除')}
                                cancelText={tr('取消')}
                                okButtonProps={{ danger: true }}
                                onConfirm={() => onDeleteQa(item.id)}
                              >
                                <button
                                  type="button"
                                  className="wk-ghost-btn wk-qa-row__op wk-qa-row__op--danger"
                                  aria-label={tr('删除真题')}
                                >
                                  <RiDeleteBinLine size={12} />
                                </button>
                              </Popconfirm>
                            </div>
                          </div>
                          <h3 className="wk-qa-q">{item.question}</h3>
                          {item.lead && <p className="wk-qa-lead-prose">{item.lead}</p>}
                          {item.items.length > 0 && (
                            <ul className="wk-qa-bullets">
                              {item.items.map((pt, idx) => (
                                <li key={idx}>{pt}</li>
                              ))}
                            </ul>
                          )}
                          {(item.variants.length > 0 || item.note || item.deckName) && (
                            <div className="wk-qa-foot">
                              <span>
                                {item.variants.length > 0
                                  ? tr('相似问法：{0}', item.variants.join(' / '))
                                  : item.deckName
                                    ? tr('来源：《{0}》', item.deckName)
                                    : ''}
                              </span>
                              {item.note && <span>{tr('提醒：{0}', item.note)}</span>}
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* ── Section 4: Raw Sources Library ── */}
              {target.section === 'raw' && (
                <div className="wk-ed-raw">
                  <div
                    className={`wk-drop-strip ${isDragOver ? 'is-drag' : ''} ${isBusyHere ? 'is-busy' : ''}`}
                  >
                    <div className="wk-drop-strip__row">
                      <div className="wk-drop-strip__copy">
                        {isBusyHere ? (
                          <RiLoader4Line size={14} className="spin" aria-hidden="true" />
                        ) : (
                          <RiUploadCloud2Line size={14} aria-hidden="true" />
                        )}
                        <span title={busy?.label}>
                          {isDragOver
                            ? dropLabel
                            : isBusyHere && busy
                              ? busy.label
                              : tr('拖入 PDF / Word / PPTX / Markdown 留档并增量编译')}
                        </span>
                      </div>
                      <div className="wk-drop-strip__acts">
                        {isBusyHere && busy?.total && busy.total > 0 ? (
                          <span className="wk-drop-strip__step">
                            {busy.current ?? 1} / {busy.total}
                          </span>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="wk-ghost-btn"
                              disabled={isBusyHere}
                              onClick={onOpenNoteModal}
                            >
                              {tr('粘贴笔记')}
                            </button>
                            <button
                              type="button"
                              className="wk-ghost-btn wk-ghost-btn--primary"
                              disabled={isBusyHere}
                              onClick={onChooseFiles}
                            >
                              {tr('选择文件')}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    {isBusyHere && (
                      <div className="wk-drop-strip__track" role="progressbar" aria-label={tr('资料编译进度')}>
                        <div
                          className="wk-drop-strip__bar"
                          style={
                            busy?.total && busy.total > 0
                              ? {
                                  width: `${Math.max(
                                    18,
                                    Math.min(94, Math.round((((busy.current ?? 1) - 0.35) / busy.total) * 100)),
                                  )}%`,
                                }
                              : undefined
                          }
                        />
                      </div>
                    )}
                  </div>

                  {(project.rawSources.length >= 2 || rawQuery) && (
                    <div className="wk-drawer-search">
                      <RiSearchLine size={13} className="wk-drawer-search__icon" aria-hidden="true" />
                      <input
                        type="text"
                        className="wk-drawer-search__input"
                        aria-label={tr('搜索原始资料')}
                        value={rawQuery}
                        onChange={(e) => onRawQueryChange(e.target.value)}
                        placeholder={tr('筛选资料名称或摘要…')}
                      />
                      {rawQuery && (
                        <button
                          type="button"
                          className="wk-drawer-search__clear"
                          aria-label={tr('清除搜索')}
                          onClick={() => onRawQueryChange('')}
                        >
                          <RiCloseLine size={13} />
                        </button>
                      )}
                    </div>
                  )}

                  {filteredRawSources.length === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiFileTextLine size={18} />
                      <div>
                        {project.rawSources.length === 0
                          ? tr('暂未导入任何原始资料，可直接拖入文件或点击上方「选择文件」。')
                          : tr('未找到与「{0}」匹配的资料', rawQuery.trim())}
                      </div>
                    </div>
                  ) : (
                    <div className="wk-raw-list">
                      {filteredRawSources.map((src) => (
                        <div
                          key={src.id}
                          data-raw-id={src.id}
                          className={`wk-raw-row ${loadingRawId === src.id ? 'is-loading' : ''} ${
                            highlightedRawId === src.id ? 'is-cite-highlight' : ''
                          }`}
                        >
                          <button
                            type="button"
                            className="wk-raw-row__hit"
                            aria-label={tr('预览 {0}', src.name)}
                            disabled={loadingRawId === src.id}
                            onClick={() => onOpenRawPreview(src.id)}
                          />
                          <span className="wk-raw-row__ico" aria-hidden="true">
                            {src.kind === 'session' ? (
                              <RiChatQuoteLine size={14} />
                            ) : src.kind === 'note' ? (
                              <RiStickyNoteAddLine size={14} />
                            ) : (
                              <RiFileTextLine size={14} />
                            )}
                          </span>
                          <div className="wk-raw-row__copy">
                            <div className="wk-raw-row__line1">
                              <strong title={src.name}>{src.name}</strong>
                              <div className="wk-raw-row__ops">
                                <Tooltip title={tr('复制该资料本地 Markdown 地址')}>
                                  <button
                                    type="button"
                                    className="wk-ghost-btn wk-raw-row__op"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onCopyWikiPath({ kind: 'raw', sourceId: src.id }, `raw:${src.id}`);
                                    }}
                                  >
                                    {copiedPathKey === `raw:${src.id}` ? (
                                      <RiCheckLine size={12} />
                                    ) : (
                                      <RiFileCopyLine size={12} />
                                    )}
                                  </button>
                                </Tooltip>
                                <button
                                  type="button"
                                  className="wk-ghost-btn wk-raw-row__op"
                                  disabled={loadingRawId === src.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenRawPreview(src.id);
                                  }}
                                >
                                  {loadingRawId === src.id ? (
                                    <RiLoader4Line size={12} className="spin" />
                                  ) : (
                                    <RiEyeLine size={12} />
                                  )}
                                  <span>{tr('预览')}</span>
                                </button>
                                <Popconfirm
                                  title={tr('移除这条原始资料记录？')}
                                  description={tr('已编译进知识脉络的内容会保留。')}
                                  okText={tr('移除')}
                                  cancelText={tr('取消')}
                                  onConfirm={() => onDeleteRaw(src.id)}
                                >
                                  <button
                                    type="button"
                                    className="wk-ghost-btn wk-raw-row__op wk-raw-row__op--danger"
                                    aria-label={tr('移除记录')}
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <RiDeleteBinLine size={12} />
                                  </button>
                                </Popconfirm>
                              </div>
                            </div>
                            <div className="wk-raw-row__line2">
                              {src.summary && <span className="wk-raw-row__summary">{src.summary}</span>}
                              <span className="wk-raw-row__meta">
                                {tr('{0} 字 · {1}', src.chars.toLocaleString(), formatShortDate(src.addedAt))}
                              </span>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {project.logTail && (
                    <section className="wk-log-sec">
                      <div className="wk-log-sec__head">
                        <span className="wk-log-sec__title">{tr('最近演进日志')}</span>
                        <div className="wk-log-sec__acts">
                          <button
                            type="button"
                            className="wk-ghost-btn"
                            onClick={onOpenFinder}
                          >
                            <RiFolderOpenLine size={12} />
                            <span>{tr('本地目录')}</span>
                          </button>
                        </div>
                      </div>
                      <pre className="wk-log-pre wk-log-pre--flat">{project.logTail}</pre>
                    </section>
                  )}
                </div>
              )}

              {/* ── Section 5: Project-Linked Meetings ── */}
              {target.section === 'meetings' && (
                <ProjectMeetingsPane
                  project={project}
                  meetings={meetings}
                  recordingActive={recordingActive}
                  focusedMeetingId={target.meetingId}
                  onStartRecording={onStartRecording}
                  onImportAudio={onImportAudio}
                  onOpenMeeting={onOpenMeeting}
                  onGoLive={onGoLive}
                />
              )}

              {/* ── Section 6: Project Visual Assets ── */}
              {target.section === 'assets' && (
                <div className="wk-ed-sheet__assets-pane">
                  <AssetBrowser
                    mode="manage"
                    wikis={allWikis}
                    activeWikiId={project.id}
                    lockScope={{ scope: 'project', wikiId: project.id }}
                    highlightedAssetId={target.assetId ?? null}
                    searchShortcut={false}
                    persistState={false}
                    onUploadClick={(defaultKind) => {
                      setStagedAssetItems([]);
                      setAssetUploadDefaultKind(defaultKind ?? 'auto');
                      setAssetUploadOpen(true);
                    }}
                    onOpenStudioProject={
                      onOpenStudioProject
                        ? (studioId, wikiId) => {
                            onClose();
                            onOpenStudioProject(studioId, wikiId);
                          }
                        : undefined
                    }
                    onOpenFullLibrary={
                      onOpenGlobalAssets
                        ? () => {
                            onClose();
                            onOpenGlobalAssets(project.id);
                          }
                        : undefined
                    }
                  />
                  <AssetUploadModal
                    open={assetUploadOpen}
                    initialItems={stagedAssetItems}
                    wikis={allWikis}
                    defaultScope="project"
                    defaultWikiId={project.id}
                    defaultKind={assetUploadDefaultKind}
                    lockScope={{ scope: 'project', wikiId: project.id }}
                    onClose={() => {
                      setAssetUploadOpen(false);
                      setAssetUploadDefaultKind('auto');
                    }}
                  />
                </div>
              )}
              </ErrorBoundary>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  const portalContainer =
    typeof document !== 'undefined' ? (document.querySelector('.app') ?? document.body) : null;
  return portalContainer ? createPortal(sheetContent, portalContainer) : sheetContent;
});
