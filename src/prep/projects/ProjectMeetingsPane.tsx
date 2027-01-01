import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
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
  get 'stance-and-redlines'() { return tr('01 立场红线'); },
  get 'facts-and-metrics'() { return tr('02 核心数据'); },
  get 'product-and-tech'() { return tr('03 产品架构'); },
  get 'objections-and-comp'() { return tr('04 竞品异议'); },
};

function cleanError(err: unknown): string {
  return String(err instanceof Error ? err.message : err ?? tr('操作失败')).replace(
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
  if (mode === 'online') return tr('线上双路');
  if (mode === 'offline') return tr('线下静默');
  return tr('导入音频');
}

function statusLabel(status: MeetingListItem['status']): string | null {
  if (status === 'recording') return tr('录音中');
  if (status === 'transcribing') return tr('转写中');
  if (status === 'processing') return tr('提炼记忆中');
  if (status === 'failed') return tr('处理失败');
  return null;
}

function meetingListSig(m: MeetingListItem): string {
  return `${m.updatedAt}|${m.status}|${m.pendingMemoryCount}|${m.committedMemoryCount}`;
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
  useUiLocale();
  const { message } = AntApp.useApp();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [highlightedMeetingId, setHighlightedMeetingId] = useState<string | null>(null);
  const [sessionCache, setSessionCache] = useState<Record<string, MeetingSession>>({});
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [selectedMap, setSelectedMap] = useState<Record<string, Record<string, boolean>>>({});
  const [committingId, setCommittingId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;
  const projectEpochRef = useRef(0);
  const meetingsRef = useRef(meetings);
  meetingsRef.current = meetings;
  const cachedMetaSigRef = useRef<Record<string, string>>({});
  const committingRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      committingRef.current = null;
    };
  }, []);

  // Reset expansion, cache, and commit locks when switching projects
  useEffect(() => {
    projectEpochRef.current += 1;
    loadSeqRef.current += 1;
    cachedMetaSigRef.current = {};
    committingRef.current = null;
    setExpandedId(null);
    setHighlightedMeetingId(null);
    setLoadingId(null);
    setCommittingId(null);
    setSessionCache({});
    setSelectedMap({});
  }, [project.id]);

  const loadMeetingSnapshot = useCallback(
    async (meetingId: string, opts?: { silent?: boolean; expectedSig?: string }) => {
      const targetProjectId = projectIdRef.current;
      const epoch = projectEpochRef.current;
      const seq = ++loadSeqRef.current;
      const listItem = meetingsRef.current.find((m) => m.id === meetingId);
      const sigBefore = opts?.expectedSig ?? (listItem ? meetingListSig(listItem) : '');
      if (sigBefore) {
        cachedMetaSigRef.current[meetingId] = sigBefore;
      }
      if (!opts?.silent) {
        setLoadingId(meetingId);
      }
      try {
        const session = await api.getMeeting(meetingId);
        if (
          !mountedRef.current ||
          seq !== loadSeqRef.current ||
          projectIdRef.current !== targetProjectId ||
          projectEpochRef.current !== epoch
        ) {
          return;
        }
        if (session) {
          setSessionCache((prev) => ({ ...prev, [meetingId]: session }));
          setSelectedMap((prev) => {
            const existing = prev[meetingId] ?? {};
            const nextForMeeting: Record<string, boolean> = {};
            for (const c of session.candidates) {
              if (c.status === 'pending') {
                nextForMeeting[c.id] = existing[c.id] !== undefined ? existing[c.id] : true;
              }
            }
            return { ...prev, [meetingId]: nextForMeeting };
          });
        } else {
          delete cachedMetaSigRef.current[meetingId];
          setSessionCache((prev) => {
            if (!(meetingId in prev)) return prev;
            const next = { ...prev };
            delete next[meetingId];
            return next;
          });
        }
      } catch (err) {
        if (sigBefore && cachedMetaSigRef.current[meetingId] === sigBefore) {
          delete cachedMetaSigRef.current[meetingId];
        }
        if (
          !opts?.silent &&
          mountedRef.current &&
          seq === loadSeqRef.current &&
          projectIdRef.current === targetProjectId &&
          projectEpochRef.current === epoch
        ) {
          message.error(cleanError(err));
        }
      } finally {
        if (
          !opts?.silent &&
          mountedRef.current &&
          seq === loadSeqRef.current &&
          projectIdRef.current === targetProjectId &&
          projectEpochRef.current === epoch
        ) {
          setLoadingId((cur) => (cur === meetingId ? null : cur));
        }
      }
    },
    [message],
  );

  const expandMeeting = useCallback(
    async (meetingId: string) => {
      setExpandedId(meetingId);
      await loadMeetingSnapshot(meetingId);
    },
    [loadMeetingSnapshot],
  );

  // Invalidate cached snapshots whenever meeting metadata changes; silently refresh the expanded card.
  useEffect(() => {
    const byId = new Map<string, MeetingListItem>();
    for (const m of meetings) byId.set(m.id, m);

    const staleCollapsed: string[] = [];
    for (const cachedId of Object.keys(cachedMetaSigRef.current)) {
      if (cachedId === expandedId) continue;
      const item = byId.get(cachedId);
      const nextSig = item ? meetingListSig(item) : '';
      if (!item || cachedMetaSigRef.current[cachedId] !== nextSig) {
        delete cachedMetaSigRef.current[cachedId];
        staleCollapsed.push(cachedId);
      }
    }
    if (staleCollapsed.length > 0) {
      setSessionCache((prev) => {
        let mutated = false;
        const next = { ...prev };
        for (const id of staleCollapsed) {
          if (id in next) {
            delete next[id];
            mutated = true;
          }
        }
        return mutated ? next : prev;
      });
    }

    if (!expandedId) return;
    const expandedItem = byId.get(expandedId);
    if (!expandedItem) {
      delete cachedMetaSigRef.current[expandedId];
      setSessionCache((prev) => {
        if (!(expandedId in prev)) return prev;
        const next = { ...prev };
        delete next[expandedId];
        return next;
      });
      setExpandedId(null);
      return;
    }
    const nextSig = meetingListSig(expandedItem);
    const prevSig = cachedMetaSigRef.current[expandedId];
    if (prevSig && prevSig !== nextSig) {
      void loadMeetingSnapshot(expandedId, { silent: true, expectedSig: nextSig });
    }
  }, [expandedId, loadMeetingSnapshot, meetings]);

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
      if (!session || committingRef.current || committingId) return;
      const checkedMap = selectedMap[meetingId] ?? {};
      const candidateIds = session.candidates
        .filter((c) => c.status === 'pending' && checkedMap[c.id] !== false)
        .map((c) => c.id);
      if (candidateIds.length === 0) {
        message.warning(tr('请先勾选至少一条待入库记忆'));
        return;
      }
      const targetProjectId = projectIdRef.current;
      const epoch = projectEpochRef.current;
      committingRef.current = meetingId;
      setCommittingId(meetingId);
      try {
        const res = await api.commitMeetingMemories(meetingId, {
          projectId: targetProjectId,
          candidateIds,
        });
        if (
          !mountedRef.current ||
          projectIdRef.current !== targetProjectId ||
          projectEpochRef.current !== epoch
        ) {
          return;
        }
        if (res.session) {
          const updatedSession = res.session;
          setSessionCache((prev) => ({ ...prev, [meetingId]: updatedSession }));
          setSelectedMap((prev) => {
            const existing = prev[meetingId] ?? {};
            const nextForMeeting: Record<string, boolean> = {};
            for (const c of updatedSession.candidates) {
              if (c.status === 'pending') {
                nextForMeeting[c.id] = existing[c.id] !== undefined ? existing[c.id] : true;
              }
            }
            return { ...prev, [meetingId]: nextForMeeting };
          });
        }
        const parts: string[] = [];
        if (res.factCount > 0) parts.push(tr('{0} 条事实脉络', res.factCount));
        if (res.qaCreated + res.qaMerged > 0) parts.push(tr('{0} 条答辩真题', res.qaCreated + res.qaMerged));
        if (res.conflictCount > 0) parts.push(tr('发现 {0} 处口径冲突', res.conflictCount));
        const totalSkipped = (res.skippedFactCount ?? 0) + (res.skippedQaCount ?? 0);
        if (totalSkipped > 0) {
          const prefix = parts.length > 0 ? tr('已部分入库（{0}），', parts.join(tr('、'))) : '';
          message.warning(tr('{0}有 {1} 条记忆未写入知识库，已保留为待确认状态', prefix, totalSkipped));
        } else if (parts.length > 0) {
          message.success(tr('已确认入库：{0}', parts.join(tr('、'))));
        } else {
          message.warning(tr('未产生知识库更新，所选记忆已保留为待确认状态'));
        }
      } catch (err) {
        if (
          mountedRef.current &&
          projectIdRef.current === targetProjectId &&
          projectEpochRef.current === epoch
        ) {
          message.error(cleanError(err));
        }
      } finally {
        if (projectEpochRef.current === epoch) {
          if (committingRef.current === meetingId) {
            committingRef.current = null;
          }
          if (mountedRef.current && projectIdRef.current === targetProjectId) {
            setCommittingId((cur) => (cur === meetingId ? null : cur));
          }
        }
      }
    },
    [committingId, message, selectedMap, sessionCache],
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
                ? tr('真题 · {0}', c.badge || tr('高频追问'))
                : c.targetSlug
                  ? SLUG_SHORT_LABEL[c.targetSlug]
                  : tr('知识事实')}
            </span>
            {c.conflictWarning && (
              <span className="wk-mem-cand__warn">
                <RiErrorWarningLine size={11.5} />
                {tr('可能与已有口径冲突')}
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
          <strong>{tr('本项目关联会议与 Memory 沉淀')}</strong>
          <span>{tr('录音自动绑定当前项目，会后提炼的事实与高频追问可在此直接确认入库。')}</span>
        </div>
        <div className="wk-mtg-toolbar__acts">
          <button
            type="button"
            className="wk-btn wk-btn--sm"
            disabled={recordingActive}
            onClick={() => onStartRecording('online')}
          >
            <RiComputerLine size={13.5} />
            <span>{tr('线上双路录音')}</span>
          </button>
          <button
            type="button"
            className="wk-btn wk-btn--sm"
            disabled={recordingActive}
            onClick={() => onStartRecording('offline')}
          >
            <RiMicLine size={13.5} />
            <span>{tr('线下静默录音')}</span>
          </button>
          <button
            type="button"
            className="wk-btn wk-btn--sm"
            onClick={onImportAudio}
          >
            <RiUpload2Line size={13.5} />
            <span>{tr('导入录音')}</span>
          </button>
        </div>
      </div>

      {meetings.length === 0 ? (
        <div className="wk-empty-box wk-empty-box--inset">
          <span className="wk-empty-box__ico" aria-hidden="true">
            <RiVoiceprintLine size={18} />
          </span>
          <div>{tr('本项目还没有关联的会议记录。可直接发起绑定本项目的录音，或在「会议助手」中将已有会议归入本项目。')}</div>
          <div className="wk-empty-box__acts">
            <button
              type="button"
              className="wk-btn wk-btn--sm wk-btn--primary"
              disabled={recordingActive}
              onClick={() => onStartRecording('online')}
            >
              <RiComputerLine size={13.5} />
              <span>{tr('开始线上录音')}</span>
            </button>
            <button type="button" className="wk-btn wk-btn--sm" onClick={onGoLive}>
              <span>{tr('打开会议助手')}</span>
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
                          {tr('{0} 条待入库', m.pendingMemoryCount)}
                        </span>
                      )}
                      {m.committedMemoryCount > 0 && m.pendingMemoryCount === 0 && (
                        <span className="wk-mtg-pill wk-mtg-pill--ok">
                          {tr('已入库 {0}', m.committedMemoryCount)}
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
                          <span>{tr('关联文稿《{0}》', m.deckName)}</span>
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
                      <span>{expanded ? tr('收起摘要') : m.pendingMemoryCount > 0 ? tr('审核入库') : tr('展开摘要')}</span>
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
                      <span>{tr('会议详情')}</span>
                      <RiArrowRightUpLine size={13} />
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="wk-mtg-card__detail">
                    {loadingId === m.id && !session ? (
                      <div className="wk-mtg-card__loading">
                        <RiLoader4Line size={14} className="spin" />
                        <span>{tr('正在加载会议纪要与候选记忆…')}</span>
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
                              <span>{tr('待确认入库记忆（{0}）', pendingList.length)}</span>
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
                                    ? tr('入库中…')
                                    : tr('确认入库（{0}）', selectedCount)}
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
                            <span>{tr('该场会议暂无待审核的候选记忆。')}</span>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="wk-mtg-card__done-note">{tr('未能读取会议详情，请点击右上角在「会议助手」中打开。')}</div>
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
