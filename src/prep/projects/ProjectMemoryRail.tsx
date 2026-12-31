import {
  RiAddLine,
  RiArrowRightSLine,
  RiArrowRightUpLine,
  RiErrorWarningLine,
  RiFileTextLine,
  RiImage2Line,
  RiImageAddLine,
  RiMicLine,
  RiStickyNoteAddLine,
  RiUploadCloud2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { App as AntApp, Dropdown, Tooltip } from 'antd';
import { memo, useCallback, useMemo } from 'react';
import { api } from '../../api';
import { useOptionalAssetLibraryContext } from '../assets/AssetLibraryContext';
import { cleanAssetRpcError, resolveSafeAssetUrl } from '../assets/assetUrl';
import { rankAssetsForWiki } from '../assets/useAssetLibrary';
import { useFileDrop } from '../shared/useFileDrop';
import { FileDropHint } from '../shared/FileDropHint';
import type {
  MeetingListItem,
  WikiDetail,
  WikiPageSlug,
} from '../../../electron/types';
import { formatRelativeTime } from '../studio/StudioHub';

export type EditorialSheetTarget =
  | { section: 'wiki'; slug: WikiPageSlug }
  | { section: 'triage' }
  | { section: 'qa'; qaId?: string }
  | { section: 'raw'; sourceId?: string }
  | { section: 'meetings'; meetingId?: string }
  | { section: 'assets'; assetId?: string };

export const EDITORIAL_PAGE_META: Record<
  WikiPageSlug,
  { num: string; short: string; title: string; hint: string }
> = {
  'stance-and-redlines': {
    num: '01',
    short: '立场与红线',
    title: '立场与底线红线',
    hint: '常驻答辩缓存 · 定位主张与绝不松口的商务/安全底线',
  },
  'facts-and-metrics': {
    num: '02',
    short: '核心数据',
    title: '核心数据与事实',
    hint: '已验证的指标、客户案例与数字口径',
  },
  'product-and-tech': {
    num: '03',
    short: '产品与架构',
    title: '产品与技术架构',
    hint: '功能边界、私有化部署形态、集成方式与交付周期',
  },
  'objections-and-comp': {
    num: '04',
    short: '竞品与异议',
    title: '竞品与异议拆解',
    hint: '竞品差异化口径与常见质疑防守框架',
  },
};

export function isWikiPagePlaceholder(md: string): boolean {
  const t = md.trim();
  return !t || t.includes('（尚未导入资料，拖入项目文档或补充口述背景后将自动编译生成。）');
}

function formatCompactChars(count: number): string {
  if (count <= 0) return '空';
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

export interface ProjectMemoryRailProps {
  project: WikiDetail;
  meetings: MeetingListItem[];
  isBusyHere: boolean;
  recordingActive: boolean;
  onOpenSheet(target: EditorialSheetTarget): void;
  onChooseFiles(): void;
  onOpenNoteModal(): void;
  onStartMeeting(mode: 'online' | 'offline'): void;
  onDropFiles(paths: string[]): Promise<void>;
  onOpenGlobalAssets?(wikiId: string): void;
}

export const ProjectMemoryRail = memo(function ProjectMemoryRail({
  project,
  meetings,
  isBusyHere,
  recordingActive,
  onOpenSheet,
  onChooseFiles,
  onOpenNoteModal,
  onStartMeeting,
  onDropFiles,
  onOpenGlobalAssets,
}: ProjectMemoryRailProps) {
  const { message } = AntApp.useApp();
  const assetCtx = useOptionalAssetLibraryContext();

  const { dragCount, dropProps } = useFileDrop({
    target: 'documents',
    disabled: isBusyHere,
    disabledHint: '当前有资料正在编译，请等待本批完成后再拖入',
    onFiles: ({ paths }) => onDropFiles(paths),
  });

  const handleUploadProjectAssets = useCallback(async () => {
    try {
      const res = await api.assetChooseFiles({ scope: 'project', wikiId: project.id });
      if (res.added.length > 0) {
        message.success(`已将 ${res.added.length} 项素材归入「${project.name}」`);
      } else if (res.duplicates.length > 0) {
        message.info(`项目中已存在相同素材（${res.duplicates.map((d) => d.name).join('、')}）`);
      } else if (res.skipped.length > 0) {
        message.warning(`已跳过 ${res.skipped.length} 个文件：${res.skipped[0].reason}`);
      }
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    }
  }, [project.id, project.name, message]);

  const { dragCount: assetDragCount, dropProps: assetDropProps } = useFileDrop({
    target: 'asset',
    onFiles: async ({ paths, images }) => {
      let addedCount = 0;
      let dupCount = 0;
      let skippedCount = 0;
      if (paths.length > 0) {
        const res = await api.assetIngestPaths(paths, { scope: 'project', wikiId: project.id });
        addedCount += res.added.length;
        dupCount += res.duplicates.length;
        skippedCount += res.skipped.length;
      }
      for (const file of images) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const res = await api.assetIngestBytes({
            name: file.name || 'project-image.png',
            bytes,
            scope: 'project',
            wikiId: project.id,
          });
          if (res.duplicated) dupCount += 1;
          else addedCount += 1;
        } catch {
          skippedCount += 1;
        }
      }
      if (addedCount > 0) {
        message.success(`已将 ${addedCount} 项素材归入「${project.name}」`);
      } else if (dupCount > 0) {
        message.info(`项目中已存在 ${dupCount} 项相同素材`);
      } else if (skippedCount > 0) {
        message.warning(`有 ${skippedCount} 个素材未能入库`);
      }
    },
  });

  const projectAssets = useMemo(() => {
    const raw = (assetCtx?.assets ?? []).filter(
      (a) => a.scope === 'project' && a.wikiId === project.id,
    );
    return rankAssetsForWiki(raw, project.id);
  }, [assetCtx?.assets, project.id]);

  const compiledCount = useMemo(
    () => project.pages.filter((p) => !isWikiPagePlaceholder(p.markdown)).length,
    [project.pages],
  );

  const pendingMemoryCount = useMemo(
    () => meetings.reduce((acc, m) => acc + (m.pendingMemoryCount || 0), 0),
    [meetings],
  );

  const triageTotal = project.conflicts.length + pendingMemoryCount;

  // Unified chronological feed of raw sources + project-linked meetings (compact index)
  const unifiedFeed = useMemo(() => {
    const items: Array<{
      key: string;
      kind: 'raw' | 'meeting';
      id: string;
      name: string;
      meta: string;
      hasPending?: boolean;
      ts: number;
    }> = [];

    for (const m of meetings) {
      const ts = new Date(m.updatedAt).getTime() || m.startedAt || 0;
      const modeText = m.mode === 'online' ? '线上双路' : m.mode === 'offline' ? '线下静默' : '导入音频';
      const metaParts = [modeText];
      if (m.pendingMemoryCount > 0) metaParts.push(`${m.pendingMemoryCount} 待入库`);
      else if (m.committedMemoryCount > 0) metaParts.push(`已入库 ${m.committedMemoryCount}`);
      metaParts.push(formatRelativeTime(m.updatedAt));
      items.push({
        key: `m:${m.id}`,
        kind: 'meeting',
        id: m.id,
        name: m.title,
        meta: metaParts.join(' · '),
        hasPending: m.pendingMemoryCount > 0,
        ts,
      });
    }

    for (const src of project.rawSources) {
      const ts = new Date(src.addedAt).getTime() || 0;
      items.push({
        key: `r:${src.id}`,
        kind: 'raw',
        id: src.id,
        name: src.name,
        meta: `${src.chars.toLocaleString()} 字 · ${formatRelativeTime(src.addedAt)}`,
        ts,
      });
    }

    items.sort((a, b) => b.ts - a.ts);
    return items;
  }, [meetings, project.rawSources]);

  return (
    <aside
      className={`wk-ed-rail ${dragCount ? 'is-drag' : ''}`}
      aria-label="项目记忆索引栏"
      {...dropProps}
    >
      <FileDropHint count={dragCount} label="松开导入项目资料" />
      <div className="wk-ed-rail__head">
        <span className="wk-ed-rail__title">项目记忆</span>
        <Dropdown
          trigger={['click']}
          placement="bottomRight"
          menu={{
            items: [
              {
                key: 'files',
                icon: <RiUploadCloud2Line size={14} />,
                label: '上传文档（PDF / Word / PPTX / MD）',
                disabled: isBusyHere,
                onClick: onChooseFiles,
              },
              {
                key: 'note',
                icon: <RiStickyNoteAddLine size={14} />,
                label: '粘贴口述笔记 / 背景…',
                disabled: isBusyHere,
                onClick: onOpenNoteModal,
              },
              {
                key: 'asset',
                icon: <RiImageAddLine size={14} />,
                label: '上传项目素材（Logo / 截图 / 图标）',
                onClick: () => void handleUploadProjectAssets(),
              },
              { type: 'divider' },
              {
                key: 'rec-online',
                icon: <RiVoiceprintLine size={14} />,
                label: '发起线上双路录音',
                disabled: recordingActive,
                onClick: () => onStartMeeting('online'),
              },
              {
                key: 'rec-offline',
                icon: <RiMicLine size={14} />,
                label: '发起线下静默录音',
                disabled: recordingActive,
                onClick: () => onStartMeeting('offline'),
              },
            ],
          }}
        >
          <button
            type="button"
            className="wk-ed-rail__add-btn"
            disabled={isBusyHere}
          >
            <RiAddLine size={13} aria-hidden="true" />
            <span>投喂 / 录音</span>
          </button>
        </Dropdown>
      </div>

      <div className="wk-ed-rail__scroll">
        {/* Conditional Triage Index Card */}
        {triageTotal > 0 && (
          <div className="wk-ed-rail__sec">
            <div className="wk-ed-rail__sec-head">
              <span>待确认</span>
              <span className="wk-ed-rail__warn-count">{triageTotal}</span>
            </div>
            <button
              type="button"
              className="wk-ed-rail__triage-card"
              onClick={() => onOpenSheet({ section: 'triage' })}
            >
              <div className="wk-ed-rail__triage-top">
                <span className="wk-ed-rail__triage-lead">
                  <RiErrorWarningLine size={13.5} aria-hidden="true" />
                  <span>
                    {[
                      project.conflicts.length > 0 ? `${project.conflicts.length} 冲突` : '',
                      pendingMemoryCount > 0 ? `${pendingMemoryCount} 会议记忆` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <RiArrowRightSLine size={14} className="wk-ed-rail__chev" aria-hidden="true" />
              </div>
              <span className="wk-ed-rail__triage-sub">展开宽屏对照裁决与一键入库</span>
            </button>
          </div>
        )}

        {/* 1. Four-Dimension Wiki Index */}
        <div className="wk-ed-rail__sec">
          <div className="wk-ed-rail__sec-head">
            <span>知识脉络</span>
            <span className="wk-ed-rail__num">{compiledCount}/4</span>
          </div>
          <div className="wk-ed-rail__group">
            {project.pages.map((p) => {
              const meta = EDITORIAL_PAGE_META[p.slug];
              const empty = isWikiPagePlaceholder(p.markdown);
              const chars = empty ? 0 : p.markdown.trim().length;
              return (
                <button
                  key={p.slug}
                  type="button"
                  className="wk-ed-rail__wiki-row"
                  title={`点击宽屏精读「${meta.title}」`}
                  onClick={() => onOpenSheet({ section: 'wiki', slug: p.slug })}
                >
                  <span className="wk-ed-rail__wiki-num">{meta.num}</span>
                  <span className="wk-ed-rail__wiki-name">{meta.title}</span>
                  <span className="wk-ed-rail__wiki-meta">{formatCompactChars(chars)}</span>
                  <span
                    className={`wk-ed-rail__dot ${empty ? '' : 'is-filled'}`}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
        </div>

        {/* 2. Q&A Defense Bank Index */}
        <div className="wk-ed-rail__sec">
          <div className="wk-ed-rail__sec-head">
            <span>答辩真题</span>
            <button
              type="button"
              className="wk-ed-rail__link"
              onClick={() => onOpenSheet({ section: 'qa' })}
            >
              {project.qaItems.length > 0 ? `全部 ${project.qaItems.length}` : '去录入'}
            </button>
          </div>
          {project.qaItems.length === 0 ? (
            <button
              type="button"
              className="wk-ed-rail__empty"
              onClick={() => onOpenSheet({ section: 'qa' })}
            >
              暂无沉淀真题，可在对话后一键转存
            </button>
          ) : (
            <div className="wk-ed-rail__list">
              {project.qaItems.slice(0, 3).map((q) => (
                <button
                  key={q.id}
                  type="button"
                  className="wk-ed-rail__qa-item"
                  onClick={() => onOpenSheet({ section: 'qa', qaId: q.id })}
                >
                  <strong>{q.question}</strong>
                  <span>
                    {q.badge || '答辩真题'} · {q.hits > 0 ? `实战 ${q.hits} 次` : '待实战'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 3. Unified Files & Meetings Index */}
        <div className="wk-ed-rail__sec">
          <div className="wk-ed-rail__sec-head">
            <span>资料与会议</span>
            <span className="wk-ed-rail__num">{unifiedFeed.length}</span>
          </div>
          {unifiedFeed.length === 0 ? (
            <button
              type="button"
              className="wk-ed-rail__empty"
              disabled={isBusyHere}
              onClick={onChooseFiles}
            >
              拖入文档或点击上方「投喂 / 录音」
            </button>
          ) : (
            <div className="wk-ed-rail__list">
              {unifiedFeed.slice(0, 8).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="wk-ed-rail__src-item"
                  onClick={() =>
                    item.kind === 'meeting'
                      ? onOpenSheet({ section: 'meetings', meetingId: item.id })
                      : onOpenSheet({ section: 'raw', sourceId: item.id })
                  }
                >
                  <span className="wk-ed-rail__src-ico" aria-hidden="true">
                    {item.kind === 'meeting' ? (
                      <RiVoiceprintLine size={13.5} />
                    ) : (
                      <RiFileTextLine size={13.5} />
                    )}
                  </span>
                  <div className="wk-ed-rail__src-copy">
                    <strong>{item.name}</strong>
                    <span>{item.meta}</span>
                  </div>
                  {item.hasPending && (
                    <span className="wk-ed-rail__pending-dot" aria-label="有待入库记忆" />
                  )}
                </button>
              ))}
              {unifiedFeed.length > 8 && (
                <button
                  type="button"
                  className="wk-ed-rail__more"
                  onClick={() => onOpenSheet({ section: 'raw' })}
                >
                  查看全部 {unifiedFeed.length} 条资料与会议
                </button>
              )}
            </div>
          )}
        </div>

        {/* 4. Project Visual Assets Section (drag-drop image/SVG straight into project space) */}
        <div
          className={`wk-ed-rail__sec wk-ed-rail__assets-zone ${assetDragCount ? 'is-asset-drag' : ''}`}
          {...assetDropProps}
        >
          <FileDropHint count={assetDragCount} label="松开归入本项目素材" />
          <div className="wk-ed-rail__sec-head">
            <span>项目素材</span>
            <div className="wk-ed-rail__sec-acts">
              <button
                type="button"
                className="wk-ed-rail__link"
                onClick={() => onOpenSheet({ section: 'assets' })}
              >
                {projectAssets.length > 0 ? `全部 ${projectAssets.length}` : '管理'}
              </button>
              {onOpenGlobalAssets && (
                <Tooltip title="在全局资源库中查看与管理">
                  <button
                    type="button"
                    className="wk-ed-rail__link-ico"
                    aria-label="在全局资源库中打开"
                    onClick={() => onOpenGlobalAssets(project.id)}
                  >
                    <RiArrowRightUpLine size={13} />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          {projectAssets.length === 0 ? (
            <button
              type="button"
              className="wk-ed-rail__empty"
              onClick={() => void handleUploadProjectAssets()}
            >
              拖入图片 / SVG 或点击上传项目 Logo、截图与图标
            </button>
          ) : (
            <>
              <div className="wk-ed-rail__assets-grid">
                {projectAssets.slice(0, 6).map((asset) => {
                  const safeSrc = resolveSafeAssetUrl(asset.thumbUrl || asset.rawUrl);
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      className="wk-ed-rail__asset-tile"
                      title={asset.name}
                      onClick={() => onOpenSheet({ section: 'assets', assetId: asset.id })}
                    >
                      {safeSrc ? (
                        <img src={safeSrc} alt={asset.name} loading="lazy" decoding="async" />
                      ) : (
                        <RiImage2Line size={15} aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className="wk-ed-rail__more"
                onClick={() => onOpenSheet({ section: 'assets' })}
              >
                管理 {projectAssets.length} 项项目素材…
              </button>
            </>
          )}
        </div>
      </div>
    </aside>
  );
});
