import {
  RiArrowDownSLine,
  RiArrowRightUpLine,
  RiCheckLine,
  RiComputerLine,
  RiErrorWarningLine,
  RiLoader4Line,
  RiMicLine,
  RiUpload2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { App as AntApp, Checkbox } from 'antd';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type {
  MeetingListItem,
  MeetingSession,
  MemoryCandidate,
  WikiDetail,
  WikiPageSlug,
} from '../../../electron/types';
import { api } from '../../api';
import { formatRelativeTime } from '../studio/StudioHub';

const SLUG_SHORT_LABEL: Record<WikiPageSlug, string> = {
  'stance-and-redlines': '01 立场红线',
  'facts-and-metrics': '02 核心数据',
  'product-and-tech': '03 产品架构',
  'objections-and-comp': '04 竞品异议',
};

function cleanError(err: unknown): string {
  return String(err instanceof Error ? err.message : err ?? '操作失败').replace(
    /^Error invoking remote method '[^']+': (\w*Error: )?/,
    '',
  );
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function modeLabel(mode: MeetingListItem['mode']): string {
  if (mode === 'online') return '线上双路';
  if (mode === 'offline') return '线下静默';
  return '导入音频';
}

function statusLabel(status: MeetingListItem['status']): string | null {
  if (status === 'recording') return '录音中';
  if (status === 'transcribing') return '转写中';
  if (status === 'processing') return '提炼记忆中';
  if (status === 'failed') return '处理失败';
  return null;
}

export interface ProjectMeetingsPaneProps {
  project: WikiDetail;
  meetings: MeetingListItem[];
  recordingActive: boolean;
  focusedMeetingId?: string | null;
  onStartRecording(mode: 'online' | 'offline'): void;
  onImportAudio(): void;
  onOpenMeeting(meetingId: string): void;
  onGoLive(): void;
}

export const ProjectMeetingsPane = memo(function ProjectMeetingsPane({
  project,
  meetings,
  recordingActive,
  focusedMeetingId,
  onStartRecording,
  onImportAudio,
  onOpenMeeting,
  onGoLive,
}: ProjectMeetingsPaneProps) {
  const { message } = AntApp.useApp();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [highlightedMeetingId, setHighlightedMeetingId] = useState<string | null>(null);
  const [sessionCache, setSessionCache] = useState<Record<string, MeetingSession>>({});
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [selectedMap, setSelectedMap] = useState<Record<string, Record<string, boolean>>>({});
  const [committingId, setCommittingId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset expansion when switching projects
  useEffect(() => {
    loadSeqRef.current += 1;
    setExpandedId(null);
    setHighlightedMeetingId(null);
    setLoadingId(null);
    setCommittingId(null);
  }, [project.id]);

  const expandMeeting = useCallback(
    async (meetingId: string) => {
      setExpandedId(meetingId);
      const seq = ++loadSeqRef.current;
      setLoadingId(meetingId);
      try {
        const session = await api.openMeeting(meetingId);
        if (seq !== loadSeqRef.current) return;
        if (session) {
          setSessionCache((prev) => ({ ...prev, [meetingId]: session }));
          const defaults: Record<string, boolean> = {};
          for (const c of session.candidates) {
            if (c.status === 'pending') defaults[c.id] = true;
          }
          setSelectedMap((prev) => ({
            ...prev,
            [meetingId]: prev[meetingId] ?? defaults,
          }));
        }
      } catch (err) {
        if (seq === loadSeqRef.current) {
          message.error(cleanError(err));
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoadingId((cur) => (cur === meetingId ? null : cur));
        }
      }
    },
    [message],
  );

  const toggleExpand = useCallback(
    async (meetingId: string) => {
      if (expandedId === meetingId) {
        setExpandedId(null);
        return;
      }
      await expandMeeting(meetingId);
    },
    [expandedId, expandMeeting],
  );

  useEffect(() => {
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (!focusedMeetingId) {
      setHighlightedMeetingId(null);
      return;
    }
    const targetId = focusedMeetingId;
    void expandMeeting(targetId);
    setHighlightedMeetingId(targetId);
    let cancelled = false;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (cancelled) return;
        const el = document.querySelector(`[data-meeting-id="${CSS.escape(targetId)}"]`);
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    });
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedMeetingId((cur) => (cur === targetId ? null : cur));
      highlightTimerRef.current = null;
    }, 2400);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, [focusedMeetingId, expandMeeting]);

  const handleCommit = useCallback(
    async (meetingId: string) => {
      const session = sessionCache[meetingId];
      if (!session || committingId) return;
      const checkedMap = selectedMap[meetingId] ?? {};
      const candidateIds = session.candidates
        .filter((c) => c.status === 'pending' && checkedMap[c.id] !== false)
        .map((c) => c.id);
      if (candidateIds.length === 0) {
        message.warning('请先勾选至少一条待入库记忆');
        return;
      }
      setCommittingId(meetingId);
      try {
        const res = await api.commitMeetingMemories(meetingId, {
          projectId: project.id,
          candidateIds,
        });
        if (res.session) {
          setSessionCache((prev) => ({ ...prev, [meetingId]: res.session! }));
        }
        const parts: string[] = [];
        if (res.factCount > 0) parts.push(`${res.factCount} 条事实脉络`);
        if (res.qaCreated + res.qaMerged > 0) parts.push(`${res.qaCreated + res.qaMerged} 条答辩真题`);
        if (res.conflictCount > 0) parts.push(`发现 ${res.conflictCount} 处口径冲突`);
        const totalSkipped = (res.skippedFactCount ?? 0) + (res.skippedQaCount ?? 0);
        if (totalSkipped > 0) {
          const prefix = parts.length > 0 ? `已部分入库（${parts.join('、')}），` : '';
          message.warning(`${prefix}有 ${totalSkipped} 条记忆未写入知识库，已保留为待确认状态`);
        } else if (parts.length > 0) {
          message.success(`已确认入库：${parts.join('、')}`);
        } else {
          message.warning('未产生知识库更新，所选记忆已保留为待确认状态');
        }
      } catch (err) {
        message.error(cleanError(err));
      } finally {
        setCommittingId(null);
      }
    },
    [committingId, message, project.id, selectedMap, sessionCache],
  );

  const renderCandidateRow = (meetingId: string, c: MemoryCandidate) => {
    const checked = (selectedMap[meetingId]?.[c.id] ?? true) !== false;
    return (
      <div key={c.id} className="wk-mem-cand">
        <Checkbox
          checked={checked}
          disabled={committingId === meetingId}
          onChange={(e) => {
            const nextVal = e.target.checked;
            setSelectedMap((prev) => ({
              ...prev,
              [meetingId]: { ...(prev[meetingId] ?? {}), [c.id]: nextVal },
            }));
          }}
        />
        <div className="wk-mem-cand__body">
          <div className="wk-mem-cand__meta">
            <span className="wk-mem-cand__tag">
              {c.kind === 'question'
                ? `真题 · ${c.badge || '高频追问'}`
                : c.targetSlug
                  ? SLUG_SHORT_LABEL[c.targetSlug]
                  : '知识事实'}
            </span>
            {c.conflictWarning && (
              <span className="wk-mem-cand__warn">
                <RiErrorWarningLine size={11.5} />
                可能与已有口径冲突
              </span>
            )}
          </div>
          <div className="wk-mem-cand__title">
            {c.kind === 'question' ? c.question : c.title || c.content}
          </div>
          {c.kind === 'question' && c.lead && (
            <div className="wk-mem-cand__sub">{c.lead}</div>
          )}
          {c.kind === 'fact' && c.title && c.content && (
            <div className="wk-mem-cand__sub">{c.content}</div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="wk-mtg-pane">
      <div className="wk-mtg-toolbar">
        <div className="wk-mtg-toolbar__copy">
          <strong>本项目关联会议与 Memory 沉淀</strong>
          <span>录音自动绑定当前项目，会后提炼的事实与高频追问可在此直接确认入库。</span>
        </div>
        <div className="wk-mtg-toolbar__acts">
          <button
            type="button"
            className="wk-btn wk-btn--sm"
            disabled={recordingActive}
            onClick={() => onStartRecording('online')}
          >
            <RiComputerLine size={13.5} />
            <span>线上双路录音</span>
          </button>
          <button
            type="button"
            className="wk-btn wk-btn--sm"
            disabled={recordingActive}
            onClick={() => onStartRecording('offline')}
          >
            <RiMicLine size={13.5} />
            <span>线下静默录音</span>
          </button>
          <button
            type="button"
            className="wk-btn wk-btn--sm"
            onClick={onImportAudio}
          >
            <RiUpload2Line size={13.5} />
            <span>导入录音</span>
          </button>
        </div>
      </div>

      {meetings.length === 0 ? (
        <div className="wk-empty-box wk-empty-box--inset">
          <span className="wk-empty-box__ico" aria-hidden="true">
            <RiVoiceprintLine size={18} />
          </span>
          <div>本项目还没有关联的会议记录。可直接发起绑定本项目的录音，或在「会议助手」中将已有会议归入本项目。</div>
          <div className="wk-empty-box__acts">
            <button
              type="button"
              className="wk-btn wk-btn--sm wk-btn--primary"
              disabled={recordingActive}
              onClick={() => onStartRecording('online')}
            >
              <RiComputerLine size={13.5} />
              <span>开始线上录音</span>
            </button>
            <button type="button" className="wk-btn wk-btn--sm" onClick={onGoLive}>
              <span>打开会议助手</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="wk-mtg-list">
          {meetings.map((m) => {
            const expanded = expandedId === m.id;
            const session = sessionCache[m.id];
            const pendingList = session
              ? session.candidates.filter((c) => c.status === 'pending')
              : [];
            const statusText = statusLabel(m.status);
            const selectedCount = pendingList.filter(
              (c) => (selectedMap[m.id]?.[c.id] ?? true) !== false,
            ).length;

            return (
              <article
                key={m.id}
                data-meeting-id={m.id}
                className={`wk-mtg-card ${expanded ? 'is-expanded' : ''} ${
                  highlightedMeetingId === m.id ? 'is-cite-highlight' : ''
                }`}
              >
                <div className="wk-mtg-card__head">
                  <span className="wk-mtg-card__ico" aria-hidden="true">
                    <RiVoiceprintLine size={15} />
                  </span>
                  <div className="wk-mtg-card__info">
                    <div className="wk-mtg-card__title-row">
                      <h3>{m.title}</h3>
                      {statusText && (
                        <span className="wk-mtg-pill wk-mtg-pill--busy">{statusText}</span>
                      )}
                      {m.pendingMemoryCount > 0 && (
                        <span className="wk-mtg-pill wk-mtg-pill--warn">
                          {m.pendingMemoryCount} 条待入库
                        </span>
                      )}
                      {m.committedMemoryCount > 0 && m.pendingMemoryCount === 0 && (
                        <span className="wk-mtg-pill wk-mtg-pill--ok">
                          已入库 {m.committedMemoryCount}
                        </span>
                      )}
                    </div>
                    <div className="wk-mtg-card__meta">
                      <span>{modeLabel(m.mode)}</span>
                      <span>·</span>
                      <span>{formatDuration(m.durationMs)}</span>
                      {m.deckName && (
                        <>
                          <span>·</span>
                          <span>关联文稿《{m.deckName}》</span>
                        </>
                      )}
                      <span>·</span>
                      <span>{formatRelativeTime(m.updatedAt)}</span>
                    </div>
                  </div>
                  <div className="wk-mtg-card__acts">
                    <button
                      type="button"
                      className={`wk-ghost-btn ${m.pendingMemoryCount > 0 ? 'wk-ghost-btn--primary' : ''}`}
                      onClick={() => void toggleExpand(m.id)}
                    >
                      <span>{expanded ? '收起摘要' : m.pendingMemoryCount > 0 ? '审核入库' : '展开摘要'}</span>
                      <RiArrowDownSLine
                        size={13.5}
                        style={{
                          transform: expanded ? 'rotate(180deg)' : undefined,
                          transition: 'transform 160ms ease',
                        }}
                      />
                    </button>
                    <button
                      type="button"
                      className="wk-ghost-btn"
                      onClick={() => onOpenMeeting(m.id)}
                    >
                      <span>会议详情</span>
                      <RiArrowRightUpLine size={13} />
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="wk-mtg-card__detail">
                    {loadingId === m.id && !session ? (
                      <div className="wk-mtg-card__loading">
                        <RiLoader4Line size={14} className="spin" />
                        <span>正在加载会议纪要与候选记忆…</span>
                      </div>
                    ) : session ? (
                      <>
                        {session.summary?.headline && (
                          <p className="wk-mtg-card__headline">{session.summary.headline}</p>
                        )}
                        {session.summary && session.summary.decisions.length > 0 && (
                          <ul className="wk-mtg-card__decisions">
                            {session.summary.decisions.slice(0, 4).map((d, idx) => (
                              <li key={idx}>{d}</li>
                            ))}
                          </ul>
                        )}

                        {pendingList.length > 0 ? (
                          <div className="wk-mem-box">
                            <div className="wk-mem-box__head">
                              <span>待确认入库记忆（{pendingList.length}）</span>
                              <button
                                type="button"
                                className="wk-btn wk-btn--primary wk-btn--sm"
                                disabled={committingId === m.id || selectedCount === 0}
                                onClick={() => void handleCommit(m.id)}
                              >
                                {committingId === m.id ? (
                                  <RiLoader4Line size={13} className="spin" />
                                ) : (
                                  <RiCheckLine size={13} />
                                )}
                                <span>
                                  {committingId === m.id
                                    ? '入库中…'
                                    : `确认入库（${selectedCount}）`}
                                </span>
                              </button>
                            </div>
                            <div className="wk-mem-box__list">
                              {pendingList.map((c) => renderCandidateRow(m.id, c))}
                            </div>
                          </div>
                        ) : (
                          <div className="wk-mtg-card__done-note">
                            <RiCheckLine size={13} />
                            <span>该场会议暂无待审核的候选记忆。</span>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="wk-mtg-card__done-note">未能读取会议详情，请点击右上角在「会议助手」中打开。</div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
});
