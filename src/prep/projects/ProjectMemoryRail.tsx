import {
  RiAddLine,
  RiArrowRightSLine,
  RiErrorWarningLine,
  RiFileTextLine,
  RiMicLine,
  RiStickyNoteAddLine,
  RiUploadCloud2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { Dropdown } from 'antd';
import { memo, useMemo, useState } from 'react';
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
  | { section: 'meetings'; meetingId?: string };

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
  onDropFiles(e: React.DragEvent): void;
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
}: ProjectMemoryRailProps) {
  const [dragging, setDragging] = useState(false);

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
      className={`wk-ed-rail ${dragging ? 'is-drag' : ''}`}
      aria-label="项目记忆索引栏"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragging(false);
        }
      }}
      onDrop={(e) => {
        setDragging(false);
        onDropFiles(e);
      }}
    >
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
      </div>
    </aside>
  );
});
