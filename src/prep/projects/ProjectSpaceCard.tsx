import {
  RiArchiveLine,
  RiChat3Line,
  RiDeleteBinLine,
  RiEditLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiMoreFill,
  RiPushpin2Line,
  RiRobot2Line,
  RiSparkling2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { Dropdown, Tooltip } from 'antd';
import { memo, useRef, useState } from 'react';
import type { ProjectProposal } from '../../../electron/project-proposals';
import type { WikiSummary } from '../../../electron/types';
import { formatRelativeTime } from '../studio/StudioHub';
import { ProjectIcon } from './ProjectIcon';
import { ProposalThumb, useInView } from './ProjectProposalsPane';

export interface ProjectSpaceCardProps {
  project: WikiSummary;
  proposals: ProjectProposal[];
  pendingMemoryCount?: number;
  viewMode?: 'grid' | 'list';
  canAcceptDrop?: boolean;
  isDragOver?: boolean;
  onDragEnterProject?(): void;
  onDragLeaveProject?(): void;
  onDropProposal?(): void;
  onOpen(id: string): void;
  onOpenChat(id: string): void;
  onNewPpt(id: string): void;
  onTogglePin(w: WikiSummary): void;
  onEdit(w: WikiSummary): void;
  onCopyPath?(w: WikiSummary): void;
  onCopyAgentGuide?(w: WikiSummary): void;
  onArchive(w: WikiSummary): void;
  onDelete(w: WikiSummary): void;
}

export const ProjectSpaceCard = memo(function ProjectSpaceCard({
  project,
  proposals,
  pendingMemoryCount = 0,
  viewMode = 'grid',
  canAcceptDrop = false,
  isDragOver = false,
  onDragEnterProject,
  onDragLeaveProject,
  onDropProposal,
  onOpen,
  onOpenChat,
  onNewPpt,
  onTogglePin,
  onEdit,
  onCopyPath,
  onCopyAgentGuide,
  onArchive,
  onDelete,
}: ProjectSpaceCardProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const inView = useInView(cardRef);
  const latestProposal = proposals[0] ?? null;
  const stackDepth = proposals.length >= 3 ? 3 : proposals.length === 2 ? 2 : 1;
  const hasCompiled = project.pageCount > 0;
  const hasConflict = project.conflictCount > 0;
  const hasPendingMem = pendingMemoryCount > 0;
  const compiledDims = Math.max(0, Math.min(4, project.pageCount));
  const customDesc = project.description?.trim() || '';

  const metaParts: string[] = [];
  if (proposals.length > 0) metaParts.push(`${proposals.length} 份 PPT`);
  if (project.rawCount > 0) metaParts.push(`${project.rawCount} 份资料`);
  if (project.qaCount > 0) metaParts.push(`${project.qaCount} 真题`);
  if (metaParts.length === 0) metaParts.push('空空间');
  metaParts.push(formatRelativeTime(project.updatedAt));

  const rowActions = (
    <div className="wk-space-card__row-acts">
      <Tooltip title={`打开「${project.name}」项目对话`}>
        <button
          type="button"
          className="wk-space-card__chat-btn"
          aria-label={`打开「${project.name}」项目对话`}
          onClick={(e) => {
            e.stopPropagation();
            onOpenChat(project.id);
          }}
        >
          <RiChat3Line size={13.5} />
          <span>对话</span>
        </button>
      </Tooltip>

      <Dropdown
        trigger={['click']}
        placement="bottomRight"
        open={menuOpen}
        onOpenChange={setMenuOpen}
        menu={{
          items: [
            {
              key: 'new-ppt',
              icon: <RiSparkling2Line size={14} />,
              label: '基于项目新建 PPT',
              onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                setMenuOpen(false);
                onNewPpt(project.id);
              },
            },
            {
              key: 'pin',
              icon: <RiPushpin2Line size={14} />,
              label: project.pinned ? '取消置顶' : '置顶项目',
              onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                setMenuOpen(false);
                onTogglePin(project);
              },
            },
            {
              key: 'edit',
              icon: <RiEditLine size={14} />,
              label: '编辑名称与简介…',
              onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                setMenuOpen(false);
                onEdit(project);
              },
            },
            ...(onCopyPath || onCopyAgentGuide ? [{ type: 'divider' as const }] : []),
            ...(onCopyPath
              ? [
                  {
                    key: 'copy-path',
                    icon: <RiFileCopyLine size={14} />,
                    label: '复制知识库目录地址',
                    onClick: ({ domEvent }: { domEvent: { stopPropagation(): void } }) => {
                      domEvent.stopPropagation();
                      setMenuOpen(false);
                      onCopyPath(project);
                    },
                  },
                ]
              : []),
            ...(onCopyAgentGuide
              ? [
                  {
                    key: 'copy-agent-guide',
                    icon: <RiRobot2Line size={14} />,
                    label: '复制给外部 Agent 的读取指引',
                    onClick: ({ domEvent }: { domEvent: { stopPropagation(): void } }) => {
                      domEvent.stopPropagation();
                      setMenuOpen(false);
                      onCopyAgentGuide(project);
                    },
                  },
                ]
              : []),
            {
              key: 'archive',
              icon: <RiArchiveLine size={14} />,
              label: '归档项目',
              onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                setMenuOpen(false);
                onArchive(project);
              },
            },
            { type: 'divider' },
            {
              key: 'delete',
              danger: true,
              icon: <RiDeleteBinLine size={14} />,
              label: '删除项目…',
              onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                setMenuOpen(false);
                onDelete(project);
              },
            },
          ],
        }}
      >
        <button
          type="button"
          className="wk-space-card__more"
          aria-label={`「${project.name}」更多操作`}
          onClick={(e) => e.stopPropagation()}
        >
          <RiMoreFill size={15} />
        </button>
      </Dropdown>
    </div>
  );

  const readinessBadge = (
    <Tooltip title={`四维知识脉络已编译 ${compiledDims}/4（立场红线 · 核心数据 · 产品架构 · 竞品异议）`}>
      <span
        className={`wk-space-card__readiness ${hasCompiled ? 'is-ready' : ''}`}
        tabIndex={0}
        aria-label={`知识脉络已编译 ${compiledDims} / 4 维度`}
      >
        {hasCompiled ? `脉络 ${compiledDims}/4` : '未编译'}
      </span>
    </Tooltip>
  );

  return (
    <article
      ref={cardRef}
      className={`wk-space-card ${viewMode === 'list' ? 'is-list' : ''} ${proposals.length > 1 ? 'has-multiple' : ''} ${menuOpen ? 'is-menu-open' : ''} ${
        canAcceptDrop ? 'is-drop-ready' : ''
      } ${isDragOver ? 'is-drag-over' : ''}`}
      onDragOver={(e) => {
        if (!canAcceptDrop) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        onDragEnterProject?.();
      }}
      onDragEnter={(e) => {
        if (!canAcceptDrop) return;
        e.preventDefault();
        onDragEnterProject?.();
      }}
      onDragLeave={(e) => {
        if (!canAcceptDrop) return;
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          onDragLeaveProject?.();
        }
      }}
      onDrop={(e) => {
        if (!canAcceptDrop) return;
        e.preventDefault();
        e.stopPropagation();
        onDropProposal?.();
      }}
    >
      <button
        type="button"
        className="wk-card-overlay"
        aria-label={`进入项目空间「${project.name}」`}
        onClick={() => onOpen(project.id)}
      />

      <div className="wk-space-card__stage">
        {latestProposal ? (
          <div
            className={`wk-space-card__deck ${
              stackDepth === 3 ? 'is-stack-3' : stackDepth === 2 ? 'is-stack-2' : ''
            }`}
          >
            {stackDepth >= 3 && (
              <span className="wk-space-card__layer wk-space-card__layer--back" aria-hidden="true" />
            )}
            {stackDepth >= 2 && (
              <span className="wk-space-card__layer wk-space-card__layer--mid" aria-hidden="true" />
            )}
            <div className="wk-space-card__sheet">
              <ProposalThumb proposal={latestProposal} inView={inView} compact={viewMode === 'list'} />
            </div>
          </div>
        ) : (
          <div className="wk-space-card__deck" aria-hidden="true">
            <div className="wk-space-card__sheet wk-space-card__sheet--empty">
              <span className="wk-space-card__empty-ico">
                <ProjectIcon icon={project.icon} size={22} />
              </span>
            </div>
          </div>
        )}

        {(project.pinned || hasConflict || hasPendingMem) && (
          <div className="wk-space-card__badges">
            {project.pinned && (
              <span className="wk-space-card__badge-pin" title="已置顶" aria-label="已置顶">
                <RiPushpin2Line size={11} />
              </span>
            )}
            {hasConflict && (
              <span
                className="wk-space-card__badge-warn"
                title={`${project.conflictCount} 处口径冲突待确认`}
              >
                <RiErrorWarningLine size={11} />
                <span>{project.conflictCount} 冲突</span>
              </span>
            )}
            {hasPendingMem && (
              <span
                className="wk-space-card__badge-mem"
                title={`${pendingMemoryCount} 条会议提炼记忆待确认入库`}
              >
                <RiVoiceprintLine size={11} />
                <span>{pendingMemoryCount} 待入库</span>
              </span>
            )}
          </div>
        )}

        {isDragOver && (
          <div className="wk-space-card__drop-overlay">
            <span>松手归入「{project.name}」</span>
          </div>
        )}
      </div>

      <div className="wk-space-card__body">
        <div className="wk-space-card__title-row">
          <span className="wk-space-card__ico" aria-hidden="true">
            <ProjectIcon icon={project.icon} size={15} />
          </span>
          <h2 className="wk-space-card__name" title={project.name}>
            {project.name}
          </h2>
          {viewMode !== 'list' && rowActions}
        </div>
        {customDesc && (
          <p className="wk-space-card__desc" title={customDesc}>
            {customDesc}
          </p>
        )}
        <div className="wk-space-card__footer">
          <div className="wk-space-card__meta">{metaParts.join(' · ')}</div>
          {viewMode !== 'list' && readinessBadge}
        </div>
      </div>

      {viewMode === 'list' && (
        <div className="wk-space-card__list-end">
          {readinessBadge}
          {rowActions}
        </div>
      )}
    </article>
  );
});
