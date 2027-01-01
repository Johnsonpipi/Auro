import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEdit2Line,
  RiSideBarLine,
} from '@remixicon/react';
import { Tooltip } from 'antd';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { WikiChatSessionSummary } from '../../../electron/types';

export type SessionRecencyBucket = 'today' | 'week' | 'earlier';

export interface SessionRecencyGroup {
  key: SessionRecencyBucket;
  label: string;
  items: WikiChatSessionSummary[];
}

const DAY_MS = 86_400_000;
const MAX_SESSION_TITLE_LEN = 48;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Formats a session timestamp compactly for the history rail:
 * - Today: `13:09`
 * - Yesterday: `昨天`
 * - Same calendar year: `MM/DD`
 * - Earlier years: `YYYY/MM/DD`
 */
export function formatSessionRelativeTime(iso: string | undefined, now: Date = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  const ts = d.getTime();
  if (!Number.isFinite(ts)) return '';

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - DAY_MS;

  if (ts >= startOfToday) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  if (ts >= startOfYesterday) {
    return tr('昨天');
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
  }
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
}

export function formatCompactTokenCount(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function groupSessionsByRecency(
  sessions: WikiChatSessionSummary[],
  now: Date = new Date(),
): SessionRecencyGroup[] {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfLast7Days = startOfToday - 7 * DAY_MS;

  const today: WikiChatSessionSummary[] = [];
  const week: WikiChatSessionSummary[] = [];
  const earlier: WikiChatSessionSummary[] = [];

  for (const sess of sessions) {
    const ts = sess.updatedAt ? new Date(sess.updatedAt).getTime() : NaN;
    if (Number.isFinite(ts) && ts >= startOfToday) {
      today.push(sess);
    } else if (Number.isFinite(ts) && ts >= startOfLast7Days) {
      week.push(sess);
    } else {
      earlier.push(sess);
    }
  }

  const groups: SessionRecencyGroup[] = [];
  if (today.length > 0) groups.push({ key: 'today', label: tr('今天'), items: today });
  if (week.length > 0) groups.push({ key: 'week', label: tr('近 7 天'), items: week });
  if (earlier.length > 0) groups.push({ key: 'earlier', label: tr('更早'), items: earlier });
  return groups;
}

export interface ProjectChatHistoryRailProps {
  id: string;
  sessions: WikiChatSessionSummary[];
  activeSessionId?: string;
  mode: 'inline' | 'overlay';
  open: boolean;
  running: boolean;
  canCreateNew: boolean;
  canRename: boolean;
  resizing?: boolean;
  onClose(): void;
  onNewSession(): void;
  onSelectSession(sessionId: string): void;
  onRenameSession(sessionId: string, title: string): Promise<void>;
  onDeleteSession(sessionId: string): Promise<void>;
}

export const ProjectChatHistoryRail = memo(function ProjectChatHistoryRail({
  id,
  sessions,
  activeSessionId,
  mode,
  open,
  running,
  canCreateNew,
  canRename,
  resizing = false,
  onClose,
  onNewSession,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
}: ProjectChatHistoryRailProps) {
  const locale = useUiLocale();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const railRef = useRef<HTMLElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const cancelRenameBlurRef = useRef(false);
  const submittingRenameRef = useRef(false);
  const mountedRef = useRef(true);

  const blurDescendantIfFocused = useCallback(() => {
    const rail = railRef.current;
    const active = document.activeElement as HTMLElement | null;
    if (rail && active && rail.contains(active)) {
      active.blur();
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Ensure no focused descendant remains inside the rail when aria-hidden becomes true
  useLayoutEffect(() => {
    if (!open) {
      blurDescendantIfFocused();
    }
  }, [blurDescendantIfFocused, open]);

  // Clear ephemeral row states when rail closes or generation starts
  useEffect(() => {
    if (!open || running) {
      setConfirmDeleteId(null);
      cancelRenameBlurRef.current = true;
      setRenamingId(null);
      setRenameDraft('');
    }
  }, [open, running]);

  useEffect(() => {
    if (confirmDeleteId && !sessions.some((s) => s.id === confirmDeleteId)) {
      setConfirmDeleteId(null);
    }
    if (renamingId && !sessions.some((s) => s.id === renamingId)) {
      setRenamingId(null);
      setRenameDraft('');
    }
  }, [confirmDeleteId, renamingId, sessions]);

  // Focus & select inline rename input on open
  useEffect(() => {
    if (!renamingId) return;
    const input = renameInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [renamingId]);

  // Cancel inline delete-confirm on Escape when rail is open (without swallowing open modals/popovers)
  useEffect(() => {
    if (!open || !confirmDeleteId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      if (
        document.querySelector(
          '.settings-modal-backdrop, .tpl-modal-backdrop, .ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, .ant-popover:not(.ant-popover-hidden)',
        )
      ) {
        return;
      }
      const visiblePopups = document.querySelectorAll(
        '.ant-dropdown:not(.ant-dropdown-hidden), .ant-select-dropdown:not(.ant-select-dropdown-hidden), [role="listbox"]',
      );
      for (let i = 0; i < visiblePopups.length; i += 1) {
        if (visiblePopups[i].getClientRects().length > 0) return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      setConfirmDeleteId(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [confirmDeleteId, open]);

  const groups = useMemo(() => groupSessionsByRecency(sessions), [locale, sessions]);
  // Omit redundant group header when all sessions fall into a single recency bucket
  const showGroupHeaders = groups.length >= 2;
  const canDeleteAny = sessions.length > 1;

  const startRename = useCallback(
    (sess: WikiChatSessionSummary) => {
      if (running || !canRename) return;
      setConfirmDeleteId(null);
      cancelRenameBlurRef.current = false;
      submittingRenameRef.current = false;
      isComposingRef.current = false;
      setRenamingId(sess.id);
      setRenameDraft(sess.title);
    },
    [canRename, running],
  );

  const cancelRename = useCallback(() => {
    cancelRenameBlurRef.current = true;
    setRenamingId(null);
    setRenameDraft('');
  }, []);

  const commitRename = useCallback(
    async (sess: WikiChatSessionSummary) => {
      if (submittingRenameRef.current) return;
      if (cancelRenameBlurRef.current) {
        cancelRenameBlurRef.current = false;
        return;
      }
      const nextTitle = renameDraft.trim().slice(0, MAX_SESSION_TITLE_LEN);
      setRenamingId(null);
      setRenameDraft('');
      if (!nextTitle || nextTitle === sess.title.trim()) return;

      submittingRenameRef.current = true;
      try {
        await onRenameSession(sess.id, nextTitle);
      } finally {
        submittingRenameRef.current = false;
      }
    },
    [onRenameSession, renameDraft],
  );

  const handleRenameKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>, sess: WikiChatSessionSummary) => {
      if (isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        void commitRename(sess);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelRename();
      }
    },
    [cancelRename, commitRename],
  );

  const handleConfirmDelete = useCallback(
    async (sessionId: string) => {
      if (running || sessions.length <= 1 || deletingId) return;
      setDeletingId(sessionId);
      try {
        await onDeleteSession(sessionId);
      } finally {
        if (mountedRef.current) {
          setDeletingId(null);
          setConfirmDeleteId((cur) => (cur === sessionId ? null : cur));
        }
      }
    },
    [deletingId, onDeleteSession, running, sessions.length],
  );

  const isOverlay = mode === 'overlay';
  const showScrim = isOverlay && open;

  return (
    <>
      <div
        className={`wk-chat-rail-scrim ${showScrim ? 'is-open' : ''}`}
        aria-hidden={!showScrim}
        onClick={onClose}
      />

      <aside
        ref={railRef}
        id={id}
        className={[
          'wk-chat-rail',
          isOverlay ? 'wk-chat-rail--overlay' : 'wk-chat-rail--inline',
          open ? 'is-open' : 'is-collapsed',
          resizing ? 'is-resizing' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        role="navigation"
        aria-label={tr('项目历史会话列表')}
        aria-hidden={!open || undefined}
      >
        <div className="wk-chat-rail__top">
          <div className="wk-chat-rail__heading">
            <span className="wk-chat-rail__title">{tr('历史会话')}</span>
            {sessions.length > 0 && (
              <span className="wk-chat-rail__count">{sessions.length}</span>
            )}
          </div>
          <div className="wk-chat-rail__top-actions">
            <Tooltip
              placement="bottom"
              title={
                !canCreateNew && !running
                  ? tr('当前已是全新空白会话')
                  : tr('新建对话会话')
              }
            >
              <button
                type="button"
                className="wk-chat-rail__icon-btn"
                disabled={running || !canCreateNew}
                aria-label={tr('新建对话会话')}
                tabIndex={open ? 0 : -1}
                onClick={() => {
                  setConfirmDeleteId(null);
                  if (isOverlay) blurDescendantIfFocused();
                  onNewSession();
                }}
              >
                <RiAddLine size={15} aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip
              placement="bottomRight"
              title={isOverlay ? tr('收起历史会话抽屉 (Esc)') : tr('收起历史会话栏')}
            >
              <button
                type="button"
                className="wk-chat-rail__icon-btn"
                aria-label={isOverlay ? tr('收起历史会话抽屉') : tr('收起历史会话栏')}
                aria-expanded={open}
                tabIndex={open ? 0 : -1}
                onClick={() => {
                  blurDescendantIfFocused();
                  onClose();
                }}
              >
                {isOverlay ? (
                  <RiCloseLine size={14} aria-hidden="true" />
                ) : (
                  <RiSideBarLine size={14} aria-hidden="true" />
                )}
              </button>
            </Tooltip>
          </div>
        </div>

        <div className="wk-chat-rail__list">
          {sessions.length === 0 ? (
            <div className="wk-chat-rail__empty">{tr('暂无历史会话')}</div>
          ) : (
            groups.map((group) => (
              <div key={group.key} className="wk-chat-rail__group">
                {showGroupHeaders && (
                  <div className="wk-chat-rail__group-label">{group.label}</div>
                )}
                <ul className="wk-chat-rail__items">
                  {group.items.map((sess) => {
                    const isActive = sess.id === activeSessionId;
                    const isRenaming = renamingId === sess.id;
                    const isConfirmingDelete = confirmDeleteId === sess.id;
                    const timeLabel = formatSessionRelativeTime(sess.updatedAt);
                    const compactTokens = formatCompactTokenCount(sess.totalTokens);
                    const tokenTooltip =
                      sess.totalTokens && sess.totalTokens > 0
                        ? sess.totalTokens >= 1000
                          ? ` · ${compactTokens} tokens (${sess.totalTokens.toLocaleString()})`
                          : ` · ${sess.totalTokens} tokens`
                        : '';
                    const tooltipText = tr('{0}\n{1} 条消息{2}', sess.title, sess.messageCount, tokenTooltip);

                    return (
                      <li
                        key={sess.id}
                        className={[
                          'wk-chat-rail-item',
                          isActive ? 'is-active' : '',
                          isRenaming ? 'is-renaming' : '',
                          isConfirmingDelete ? 'is-confirming-delete' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        {isRenaming ? (
                          <div className="wk-chat-rail-item__rename-box">
                            <input
                              ref={renameInputRef}
                              type="text"
                              className="wk-chat-rail-item__rename-input"
                              value={renameDraft}
                              maxLength={MAX_SESSION_TITLE_LEN}
                              aria-label={tr('编辑会话标题')}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onCompositionStart={() => {
                                isComposingRef.current = true;
                              }}
                              onCompositionEnd={() => {
                                isComposingRef.current = false;
                              }}
                              onKeyDown={(e) => handleRenameKeyDown(e, sess)}
                              onBlur={() => void commitRename(sess)}
                            />
                          </div>
                        ) : isConfirmingDelete ? (
                          <div className="wk-chat-rail-item__confirm">
                            <span
                              className="wk-chat-rail-item__confirm-title"
                              title={sess.title}
                            >
                              {sess.title}
                            </span>
                            <div className="wk-chat-rail-item__confirm-bar">
                              <span className="wk-chat-rail-item__confirm-copy">{tr('确认删除？')}</span>
                              <div className="wk-chat-rail-item__confirm-btns">
                                <button
                                  type="button"
                                  className="wk-chat-rail-item__confirm-btn"
                                  disabled={deletingId === sess.id}
                                  tabIndex={open ? 0 : -1}
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  {tr('取消')}
                                </button>
                                <button
                                  type="button"
                                  className="wk-chat-rail-item__confirm-btn is-danger"
                                  disabled={running || deletingId === sess.id || sessions.length <= 1}
                                  tabIndex={open ? 0 : -1}
                                  onClick={() => void handleConfirmDelete(sess.id)}
                                >
                                  {deletingId === sess.id ? tr('删除中') : tr('删除')}
                                </button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="wk-chat-rail-item__row">
                            <button
                              type="button"
                              className="wk-chat-rail-item__btn"
                              disabled={running && !isActive}
                              aria-current={isActive ? 'page' : undefined}
                              title={tooltipText}
                              tabIndex={open ? 0 : -1}
                              onClick={() => {
                                setConfirmDeleteId(null);
                                if (isOverlay) blurDescendantIfFocused();
                                onSelectSession(sess.id);
                              }}
                            >
                              <span className="wk-chat-rail-item__title">{sess.title}</span>
                              <span className="wk-chat-rail-item__meta">
                                {timeLabel && (
                                  <span className="wk-chat-rail-item__time">{timeLabel}</span>
                                )}
                                {timeLabel && (
                                  <span className="wk-chat-rail-item__dot" aria-hidden="true">
                                    ·
                                  </span>
                                )}
                                <span className="wk-chat-rail-item__msgs">
                                  {tr('{0} 条', sess.messageCount)}
                                </span>
                              </span>
                            </button>

                            {(canRename || canDeleteAny) && !running && (
                              <div className="wk-chat-rail-item__ops">
                                {canRename && (
                                  <button
                                    type="button"
                                    className="wk-chat-rail-item__op-btn"
                                    title={tr('重命名会话')}
                                    aria-label={tr('重命名会话「{0}」', sess.title)}
                                    tabIndex={open ? 0 : -1}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      startRename(sess);
                                    }}
                                  >
                                    <RiEdit2Line size={12.5} aria-hidden="true" />
                                  </button>
                                )}
                                {canDeleteAny && (
                                  <button
                                    type="button"
                                    className="wk-chat-rail-item__op-btn is-danger"
                                    title={tr('删除会话')}
                                    aria-label={tr('删除会话「{0}」', sess.title)}
                                    tabIndex={open ? 0 : -1}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setRenamingId(null);
                                      setConfirmDeleteId(sess.id);
                                    }}
                                  >
                                    <RiDeleteBinLine size={12.5} aria-hidden="true" />
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </div>
      </aside>
    </>
  );
});
