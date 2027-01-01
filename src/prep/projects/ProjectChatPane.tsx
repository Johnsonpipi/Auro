import { formatShortcutLabel } from '../../shared/platform';
import { isFollowUp } from '../../../electron/wiki-locale';
import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowDownLine,
  RiArrowDownSLine,
  RiArrowRightUpLine,
  RiArrowUpLine,
  RiAttachment2,
  RiBookmarkLine,
  RiBookOpenLine,
  RiChatNewLine,
  RiCheckLine,
  RiCloseLine,
  RiEditLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiFileTextLine,
  RiFolderAddLine,
  RiGlobalLine,
  RiImage2Line,
  RiLoader4Line,
  RiQuillPenLine,
  RiRefreshLine,
  RiShieldCheckLine,
  RiSideBarLine,
  RiSparkling2Line,
  RiStopFill,
} from '@remixicon/react';
import { App as AntApp, Dropdown, Tooltip } from 'antd';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
} from 'react';
import { MAX_WIKI_CHAT_IMAGE_BYTES, MAX_WIKI_CHAT_IMAGES } from '../../../electron/file-formats';
import { useFileDrop } from '../shared/useFileDrop';
import { ApiKeyBanner } from '../shared/ApiKeyNotice';
import { FileDropHint } from '../shared/FileDropHint';
import type {
  LlmProfileView,
  LlmSettingsView,
  StudioAgentEngine,
  StudioAgentSettingsView,
  StudioHubAttachment,
  WikiActiveChatTurn,
  WikiChatAttachment,
  WikiChatCitation,
  WikiChatEffortLevel,
  WikiChatMessage,
  WikiChatModelSelection,
  WikiChatScope,
  WikiDetail,
  WikiExtractQaResult,
} from '../../../electron/types';
import { api } from '../../api';
import { copyTextToClipboard } from '../../shared/clipboard';
import { hasBlockingOverlayOpen } from '../../shared/overlayGuard';
import {
  deleteSession,
  getSession,
  PERSIST_KEYS,
  readLru,
  SESSION_KEYS,
  useSessionState,
  writeLru,
} from '../statePersist';
import {
  formatMessageTimeDivider,
  shouldShowTimeDivider,
} from '../studio/agentTimeline';
import {
  InlineAttachmentEditor,
  type InlineAttachmentEditorHandle,
} from '../studio/InlineAttachmentEditor';
import {
  filterSlashCommands,
  SlashCommandMenu,
  type SlashCommandItem,
} from '../studio/SlashCommandMenu';
import {
  StudioModelPicker,
  type ControlledModelValue,
} from '../studio/StudioModelPicker';
import { TimelineMinimap, type TimelineMinimapMessage } from '../studio/TimelineMinimap';
import { stripWikiCitationTokens } from '../studio/ChatText';
import { ProjectChatHistoryRail } from './ProjectChatHistoryRail';
import { ProjectChatTurnCard } from './ProjectChatTurnCard';

const STOP_LANDED_MS = 500;
const STOP_TIMEOUT_MS = 10000;
const CHAT_SIDEBAR_STORAGE_KEY = 'auro:wiki-chat-sidebar-open';
const CHAT_RAIL_INLINE_MIN_WIDTH = 1020;
const CHAT_RAIL_CLOSE_MS = 270;

interface WikiChatDraft {
  input: string;
  attachments: WikiChatAttachment[];
}

interface WikiChatGroundingPref {
  scope: Required<WikiChatScope>;
  strictGrounding: boolean;
  webSearch?: boolean;
}

const EMPTY_WIKI_CHAT_DRAFT: WikiChatDraft = { input: '', attachments: [] };
const DEFAULT_WIKI_CHAT_SCOPE: Required<WikiChatScope> = { wiki: true, raw: true, qa: true };

function isWikiChatGroundingPref(v: unknown): v is WikiChatGroundingPref {
  if (typeof v !== 'object' || v === null) return false;
  const obj = v as Record<string, unknown>;
  if (typeof obj.strictGrounding !== 'boolean') return false;
  if (obj.webSearch !== undefined && typeof obj.webSearch !== 'boolean') return false;
  if (typeof obj.scope !== 'object' || obj.scope === null) return false;
  const sc = obj.scope as Record<string, unknown>;
  return typeof sc.wiki === 'boolean' && typeof sc.raw === 'boolean' && typeof sc.qa === 'boolean';
}

type ChatSidebarPreference = 'open' | 'closed' | null;

function readChatSidebarPreference(): ChatSidebarPreference {
  try {
    const raw = localStorage.getItem(CHAT_SIDEBAR_STORAGE_KEY);
    if (raw === '1' || raw === 'true') return 'open';
    if (raw === '0' || raw === 'false') return 'closed';
  } catch {
    /* ignore storage errors */
  }
  return null;
}

function writeChatSidebarPreference(open: boolean): void {
  try {
    localStorage.setItem(CHAT_SIDEBAR_STORAGE_KEY, open ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

const CITE_KIND_LABEL: Record<WikiChatCitation['kind'], string> = {
  get page() { return tr('脉络'); },
  get raw() { return tr('资料'); },
  get qa() { return tr('真题'); },
  get conflict() { return tr('冲突'); },
};

function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function toEditorAttachment(att: WikiChatAttachment): StudioHubAttachment {
  return {
    id: att.id,
    kind: att.kind === 'image' ? 'image' : 'doc',
    name: att.name,
    filePath: att.path,
    sizeBytes: att.sizeBytes,
    dataUrl: att.dataUrl,
  };
}

function buildThreadPptPrompt(projectName: string, messages: WikiChatMessage[]): string {
  const turns = messages
    .filter((m) => m.text.trim().length > 0)
    .slice(-12)
    .map((m) => {
      const body = m.role === 'assistant' ? stripWikiCitationTokens(m.text) : m.text.trim();
      return `${m.role === 'user' ? tr('【提问】') : tr('【结论】')}\n${body}`;
    });
  return tr('结合项目「{0}」的知识库资料与以下完整讨论脉络，梳理并生成一份演示 PPT：\n\n{1}', projectName, turns.join('\n\n---\n\n'));
}

const ProjectCitationTray = memo(function ProjectCitationTray({
  citations,
  onNavigateCitation,
  scrollContainerRef,
}: {
  citations: WikiChatCitation[];
  onNavigateCitation: (citation: WikiChatCitation) => void;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
}) {
  useUiLocale();
  const trayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const tray = trayRef.current;
      if (!tray) return;
      const container = scrollContainerRef?.current;
      if (container) {
        const containerRect = container.getBoundingClientRect();
        const trayRect = tray.getBoundingClientRect();
        const overflowBottom = trayRect.bottom - containerRect.bottom + 16;
        if (overflowBottom > 0) {
          container.scrollBy({ top: overflowBottom, behavior: 'smooth' });
          return;
        }
      }
      tray.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
  }, [scrollContainerRef]);

  return (
    <div ref={trayRef} className="wk-chat-cites-tray" role="region" aria-label={tr('本条回答参考来源')}>
      <div className="wk-chat-cites-list">
        {citations.map((c, cIdx) => {
          const cleanSnippet = c.snippet?.replace(/\s+/g, ' ').trim();
          return (
            <button
              key={`${c.kind}-${c.slug ?? c.sourceId ?? c.qaId ?? c.conflictId ?? cIdx}`}
              type="button"
              className={`wk-chat-cite-row ${c.kind === 'conflict' ? 'is-conflict' : ''}`}
              title={cleanSnippet ? `${c.label}\n${cleanSnippet}` : tr('点击查看：{0}', c.label)}
              onClick={() => onNavigateCitation(c)}
            >
              <span className={`wk-chat-cite-row__kind wk-chat-cite-row__kind--${c.kind}`}>
                {CITE_KIND_LABEL[c.kind]}
              </span>
              <span className="wk-chat-cite-row__body">
                <span className="wk-chat-cite-row__name">{c.label}</span>
                {cleanSnippet && (
                  <span className="wk-chat-cite-row__snippet">{cleanSnippet}</span>
                )}
              </span>
              <RiArrowRightUpLine size={13} className="wk-chat-cite-row__arrow" aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
});

function hasScrollableUpwardAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    if (node.scrollTop > 0 && node.scrollHeight - node.clientHeight > 2) {
      const oy = window.getComputedStyle(node).overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

interface ProjectChatMessageRowProps {
  msg: WikiChatMessage;
  prevCreatedAt?: string;
  running: boolean;
  isCopied: boolean;
  isEditing: boolean;
  isLatestAssistant: boolean;
  isCitesOpen: boolean;
  openMenuKind: 'save' | 'ppt' | null;
  isExtractingQa: boolean;
  canCreateThreadPpt: boolean;
  projectPages?: WikiDetail['pages'];
  projectRawSources?: WikiDetail['rawSources'];
  importedAttPaths?: Record<string, boolean>;
  importingAttKey?: string | null;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onNavigateCitation: (citation: WikiChatCitation) => void;
  onCopyMessage: (msgId: string, rawText: string) => void;
  onEditUserMessage: (msg: WikiChatMessage) => void;
  onRegenerate: (assistantMsgId: string) => void;
  onToggleCites: (msgId: string) => void;
  onActionMenuOpenChange: (menuKey: string, open: boolean) => void;
  onSaveToQa: (msg: WikiChatMessage) => void;
  onSaveToWiki: (msg: WikiChatMessage) => void;
  onCreateSinglePpt: (rawText: string) => void;
  onCreateThreadPpt: () => void;
  onImportAttachment: (att: WikiChatAttachment) => void;
}

const ProjectChatMessageRow = memo(function ProjectChatMessageRow({
  msg,
  prevCreatedAt,
  running,
  isCopied,
  isEditing,
  isLatestAssistant,
  isCitesOpen,
  openMenuKind,
  isExtractingQa,
  canCreateThreadPpt,
  projectPages,
  projectRawSources,
  importedAttPaths,
  importingAttKey,
  scrollRef,
  onNavigateCitation,
  onCopyMessage,
  onEditUserMessage,
  onRegenerate,
  onToggleCites,
  onActionMenuOpenChange,
  onSaveToQa,
  onSaveToWiki,
  onCreateSinglePpt,
  onCreateThreadPpt,
  onImportAttachment,
}: ProjectChatMessageRowProps) {
  useUiLocale();
  const timeLabel = useMemo(
    () =>
      shouldShowTimeDivider(prevCreatedAt, msg.createdAt)
        ? formatMessageTimeDivider(msg.createdAt)
        : '',
    [prevCreatedAt, msg.createdAt],
  );

  const handleRegen = useCallback(() => {
    onRegenerate(msg.id);
  }, [onRegenerate, msg.id]);

  const isMsgStreaming = Boolean(msg.streaming || msg.runStatus === 'running');
  const hasAnswerActions = !isMsgStreaming && /\S/.test(msg.text) && msg.runStatus !== 'error';
  const cites = !isMsgStreaming && msg.citations?.length ? msg.citations : [];
  const showActions = hasAnswerActions && !running;
  const saveMenuKey = `save:${msg.id}`;
  const pptMenuKey = `ppt:${msg.id}`;
  const saveMenuOpen = openMenuKind === 'save';
  const pptMenuOpen = openMenuKind === 'ppt';

  return (
    <div data-msg-id={msg.id} className="studio-msg-group">
      {timeLabel && (
        <div className="studio-time-divider" aria-label={tr('时间 {0}', timeLabel)}>
          <span>{timeLabel}</span>
        </div>
      )}

      {msg.role === 'user' ? (
        <div className="studio-msg studio-msg--user">
          <div className={`studio-user-bubble ${isEditing ? 'is-editing' : ''}`}>
            {msg.attachments && msg.attachments.length > 0 && (
              <div className="studio-user-bubble__attachments">
                {msg.attachments.map((att) => {
                  const alreadyImported = Boolean(att.path && importedAttPaths?.[att.path]);
                  return (
                    <span key={att.id} className="studio-user-att-chip" title={att.name}>
                      {att.kind === 'image' && att.dataUrl ? (
                        <img
                          src={att.dataUrl}
                          alt={att.name}
                          className="studio-user-att-chip__thumb"
                          draggable={false}
                        />
                      ) : att.kind === 'image' ? (
                        <RiImage2Line size={13} className="studio-user-att-chip__icon" />
                      ) : (
                        <RiFileTextLine size={13} className="studio-user-att-chip__icon" />
                      )}
                      <span className="studio-user-att-chip__name">{att.name}</span>
                      {att.kind === 'file' && att.path && (
                        <Tooltip
                          title={
                            alreadyImported
                              ? tr('已导入项目原始资料库')
                              : tr('一键导入本项目原始资料库并编译')
                          }
                        >
                          <button
                            type="button"
                            className={`wk-chat-att-import ${alreadyImported ? 'is-done' : ''}`}
                            disabled={alreadyImported || importingAttKey === att.path}
                            onClick={(e) => {
                              e.stopPropagation();
                              onImportAttachment(att);
                            }}
                          >
                            {alreadyImported ? (
                              <RiCheckLine size={11} />
                            ) : importingAttKey === att.path ? (
                              <RiLoader4Line size={11} className="studio-spin" />
                            ) : (
                              <RiFolderAddLine size={11} />
                            )}
                            <span>{alreadyImported ? tr('已入库') : tr('入库')}</span>
                          </button>
                        </Tooltip>
                      )}
                    </span>
                  );
                })}
              </div>
            )}
            <div className="studio-user-bubble__text">{msg.text}</div>
          </div>

          {!running && !msg.id.startsWith('opt-user-') && (
            <div className="studio-msg-actions studio-msg-actions--user">
              <button
                type="button"
                className={`studio-msg-action-btn ${isCopied ? 'is-copied' : ''}`}
                onClick={() => onCopyMessage(msg.id, msg.text)}
              >
                {isCopied ? <RiCheckLine size={12} /> : <RiFileCopyLine size={12} />}
                <span>{isCopied ? tr('已复制') : tr('复制')}</span>
              </button>
              <button
                type="button"
                className="studio-msg-action-btn"
                onClick={() => onEditUserMessage(msg)}
              >
                <RiEditLine size={12} />
                <span>{tr('修改')}</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          className={`studio-msg studio-msg--assistant ${
            isMsgStreaming ? 'is-streaming' : ''
          } ${msg.runStatus === 'error' ? 'studio-msg--error' : ''}`}
        >
          <ProjectChatTurnCard
            message={msg}
            running={running}
            projectPages={projectPages}
            projectRawSources={projectRawSources}
            onNavigateCitation={onNavigateCitation}
            onRetry={handleRegen}
            onRegenerate={handleRegen}
          />

          {(cites.length > 0 || showActions) && (
            <div className="wk-chat-turn-foot">
              <div
                className={`studio-msg-actions studio-msg-actions--assistant wk-chat-msg-actions ${
                  isLatestAssistant || cites.length > 0 || saveMenuOpen || pptMenuOpen
                    ? 'is-always-visible'
                    : ''
                }`}
              >
                <div className="wk-chat-msg-actions__group">
                  {cites.length > 0 && (
                    <button
                      type="button"
                      className={`wk-chat-act wk-chat-cites-toggle ${isCitesOpen ? 'is-open' : ''}`}
                      aria-expanded={isCitesOpen}
                      onClick={() => onToggleCites(msg.id)}
                    >
                      <RiBookOpenLine size={13} aria-hidden="true" />
                      <span>{tr('{0} 处来源', cites.length)}</span>
                      <RiArrowDownSLine
                        size={12.5}
                        className="wk-chat-act__chev"
                        aria-hidden="true"
                      />
                    </button>
                  )}
                  {showActions && (
                    <>
                      <button
                        type="button"
                        className={`studio-msg-action-btn wk-chat-act ${isCopied ? 'is-copied' : ''}`}
                        onClick={() => onCopyMessage(msg.id, msg.text)}
                      >
                        {isCopied ? (
                          <RiCheckLine size={13} aria-hidden="true" />
                        ) : (
                          <RiFileCopyLine size={13} aria-hidden="true" />
                        )}
                        <span>{isCopied ? tr('已复制') : tr('复制')}</span>
                      </button>
                      <button
                        type="button"
                        className="studio-msg-action-btn wk-chat-act"
                        onClick={handleRegen}
                      >
                        <RiRefreshLine size={13} aria-hidden="true" />
                        <span>{tr('重生成')}</span>
                      </button>
                    </>
                  )}
                </div>

                {showActions && (
                  <div className="wk-chat-msg-actions__group">
                    <Dropdown
                      trigger={['click']}
                      placement="topRight"
                      disabled={isExtractingQa}
                      onOpenChange={(open) => onActionMenuOpenChange(saveMenuKey, open)}
                      menu={{
                        items: [
                          {
                            key: 'qa',
                            icon: msg.savedToQa ? (
                              <RiCheckLine size={13} />
                            ) : (
                              <RiBookmarkLine size={13} />
                            ),
                            label: msg.savedToQa ? tr('已存为答辩真题（重新提炼）') : tr('存为答辩真题'),
                            onClick: () => onSaveToQa(msg),
                          },
                          {
                            key: 'wiki',
                            icon: <RiQuillPenLine size={13} />,
                            label: tr('写入知识脉络'),
                            onClick: () => onSaveToWiki(msg),
                          },
                        ],
                      }}
                    >
                      <button
                        type="button"
                        className={`studio-msg-action-btn wk-chat-act ${
                          msg.savedToQa ? 'is-saved' : ''
                        } ${saveMenuOpen ? 'is-open' : ''}`}
                        aria-expanded={saveMenuOpen}
                        disabled={isExtractingQa}
                      >
                        {isExtractingQa ? (
                          <>
                            <RiLoader4Line size={13} className="studio-spin" aria-hidden="true" />
                            <span>{tr('提炼中…')}</span>
                          </>
                        ) : msg.savedToQa ? (
                          <>
                            <RiCheckLine size={13} aria-hidden="true" />
                            <span>{tr('已沉淀')}</span>
                            <RiArrowDownSLine
                              size={12.5}
                              className="wk-chat-act__chev"
                              aria-hidden="true"
                            />
                          </>
                        ) : (
                          <>
                            <RiBookmarkLine size={13} aria-hidden="true" />
                            <span>{tr('沉淀')}</span>
                            <RiArrowDownSLine
                              size={12.5}
                              className="wk-chat-act__chev"
                              aria-hidden="true"
                            />
                          </>
                        )}
                      </button>
                    </Dropdown>

                    {canCreateThreadPpt && isLatestAssistant ? (
                      <Dropdown
                        trigger={['click']}
                        placement="topRight"
                        onOpenChange={(open) => onActionMenuOpenChange(pptMenuKey, open)}
                        menu={{
                          items: [
                            {
                              key: 'single',
                              icon: <RiSparkling2Line size={13} />,
                              label: tr('仅用本条回答建 PPT'),
                              onClick: () => onCreateSinglePpt(msg.text),
                            },
                            {
                              key: 'thread',
                              icon: <RiFileTextLine size={13} />,
                              label: tr('汇总整段对话建 PPT'),
                              onClick: onCreateThreadPpt,
                            },
                          ],
                        }}
                      >
                        <button
                          type="button"
                          className={`studio-msg-action-btn wk-chat-act wk-chat-act--accent ${
                            pptMenuOpen ? 'is-open' : ''
                          }`}
                          aria-expanded={pptMenuOpen}
                        >
                          <RiSparkling2Line size={13} aria-hidden="true" />
                          <span>{tr('建 PPT')}</span>
                          <RiArrowDownSLine
                            size={12.5}
                            className="wk-chat-act__chev"
                            aria-hidden="true"
                          />
                        </button>
                      </Dropdown>
                    ) : (
                      <Tooltip title={tr('基于本条回答内容生成 PPT')}>
                        <button
                          type="button"
                          className="studio-msg-action-btn wk-chat-act wk-chat-act--accent"
                          onClick={() => onCreateSinglePpt(msg.text)}
                        >
                          <RiSparkling2Line size={13} aria-hidden="true" />
                          <span>{tr('建 PPT')}</span>
                        </button>
                      </Tooltip>
                    )}
                  </div>
                )}
              </div>

              {cites.length > 0 && isCitesOpen && (
                <ProjectCitationTray
                  citations={cites}
                  onNavigateCitation={onNavigateCitation}
                  scrollContainerRef={scrollRef}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

interface WikiSlashPreset extends SlashCommandItem {
  template?: string;
  expandArgs?: (args: string, projectName: string) => string;
}

export interface PendingWikiChatPrompt {
  seq: number;
  wikiId: string;
  text: string;
}

export function shouldConsumePendingPrompt(
  pendingPrompt: PendingWikiChatPrompt | null | undefined,
  currentProjectId: string,
  lastConsumedSeq: number,
  running: boolean,
  stopPhase: 'idle' | 'pending' | 'timedOut' | 'landed',
): boolean {
  if (!pendingPrompt) return false;
  if (pendingPrompt.wikiId !== currentProjectId) return false;
  if (pendingPrompt.seq === lastConsumedSeq) return false;
  if (running || stopPhase === 'landed') return false;
  return true;
}

export function resolveRestoredLiveTurn(
  activeChatTurn: WikiActiveChatTurn | null | undefined,
  projectId: string,
  activeSessionId?: string,
): { sessionId: string; message: WikiChatMessage } | null {
  if (!activeChatTurn || activeChatTurn.wikiId !== projectId || !activeChatTurn.message) {
    return null;
  }
  if (activeSessionId && activeChatTurn.sessionId && activeChatTurn.sessionId !== activeSessionId) {
    return null;
  }
  return {
    sessionId: activeChatTurn.sessionId || activeSessionId || '',
    message: activeChatTurn.message,
  };
}

export interface ProjectChatPaneProps {
  project: WikiDetail;
  activePagesCount: number;
  hasKey: boolean;
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
  /** Live in-flight turn snapshot from WikiState so remounting preserves running/stop state. */
  activeChatTurn?: WikiActiveChatTurn | null;
  /** External prompt trigger (e.g. clicking "追问此页" from a knowledge card), scoped by wikiId. */
  pendingPrompt?: PendingWikiChatPrompt | null;
  onConsumePendingPrompt?: (seq: number) => void;
  knowledgeDrawerOpen?: boolean;
  /** Compact right-side Copilot mode inside the Hub-First Project Workbench (disables 4th-column inline rail). */
  copilotMode?: boolean;
  onCollapseCopilot?: () => void;
  collapsed?: boolean;
  width?: number;
  resizing?: boolean;
  onOpenSettings(): void;
  onNavigateCitation(citation: WikiChatCitation): void;
  onCreatePptWithIdea(ideaPrompt: string): void;
  onOpenExtractQa(projectId: string, msg: WikiChatMessage, extracted: WikiExtractQaResult | null): void;
  onOpenSaveToWiki(title: string, body: string): void;
}

export function ProjectChatPane({
  project,
  activePagesCount,
  hasKey,
  llmModel,
  llmSettings,
  llmProfiles,
  activeLlmProfileId,
  studioAgent,
  activeChatTurn = null,
  pendingPrompt,
  onConsumePendingPrompt,
  knowledgeDrawerOpen = false,
  copilotMode = false,
  onCollapseCopilot,
  resizing = false,
  onOpenSettings,
  onNavigateCitation,
  onCreatePptWithIdea,
  onOpenExtractQa,
  onOpenSaveToWiki,
}: ProjectChatPaneProps) {
  const { message } = AntApp.useApp();

  const chatDraftKey = `${SESSION_KEYS.wikiChatDraftPrefix}:${project.id}`;
  const [chatDraft, setChatDraft] = useSessionState<WikiChatDraft>(chatDraftKey, EMPTY_WIKI_CHAT_DRAFT);
  const input = chatDraft.input;
  const attachments = chatDraft.attachments;
  const setInput = useCallback(
    (next: string | ((prev: string) => string)) => {
      setChatDraft((cur) => {
        const val = typeof next === 'function' ? next(cur.input) : next;
        return val === cur.input ? cur : { ...cur, input: val };
      });
    },
    [setChatDraft],
  );
  const setAttachments = useCallback(
    (next: WikiChatAttachment[] | ((prev: WikiChatAttachment[]) => WikiChatAttachment[])) => {
      setChatDraft((cur) => {
        const val = typeof next === 'function' ? next(cur.attachments) : next;
        return val === cur.attachments ? cur : { ...cur, attachments: val };
      });
    },
    [setChatDraft],
  );
  const clearChatDraft = useCallback(() => {
    deleteSession(chatDraftKey);
  }, [chatDraftKey]);

  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);

  const [sending, setSending] = useState(false);
  const [stopPhase, setStopPhase] = useState<'idle' | 'pending' | 'timedOut' | 'landed'>('idle');
  const stopPhaseRef = useRef(stopPhase);
  stopPhaseRef.current = stopPhase;
  const [liveTurn, setLiveTurn] = useState<{ sessionId: string; message: WikiChatMessage } | null>(
    () => resolveRestoredLiveTurn(activeChatTurn, project.id, project.activeChatSessionId),
  );
  const [optimisticUserMsg, setOptimisticUserMsg] = useState<WikiChatMessage | null>(null);
  const [truncatingFromId, setTruncatingFromId] = useState<string | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);

  const [extractingQaId, setExtractingQaId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [importingAttKey, setImportingAttKey] = useState<string | null>(null);
  const [importedAttPaths, setImportedAttPaths] = useState<Record<string, boolean>>({});
  const [openActionMenuKey, setOpenActionMenuKey] = useState<string | null>(null);
  const [expandedCitesByMsg, setExpandedCitesByMsg] = useState<Record<string, boolean>>({});

  const railDomId = useId();
  const stageRef = useRef<HTMLElement>(null);
  const railToggleBtnRef = useRef<HTMLButtonElement>(null);
  const [stageWidth, setStageWidth] = useState<number | null>(null);
  const [inlinePref, setInlinePref] = useState<ChatSidebarPreference>(readChatSidebarPreference);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [railMode, setRailMode] = useState<'inline' | 'overlay'>(() =>
    copilotMode || knowledgeDrawerOpen ? 'overlay' : 'inline',
  );
  const [inlineSlideReady, setInlineSlideReady] = useState(true);
  const prevCanUseInlineRef = useRef<boolean | null>(null);
  const wasInlineOpenRef = useRef(false);
  const prevKnowledgeDrawerOpenRef = useRef(knowledgeDrawerOpen);
  const railModeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inlineRafRef = useRef<number | null>(null);
  const overlayOpenRafRef = useRef<number | null>(null);
  const focusRestoreRafRef = useRef<number | null>(null);

  const [strictGrounding, setStrictGroundingState] = useState<boolean>(() => {
    const saved = readLru<WikiChatGroundingPref>(
      PERSIST_KEYS.wikiChatGrounding,
      project.id,
      isWikiChatGroundingPref,
    );
    return saved?.strictGrounding ?? false;
  });
  const strictGroundingRef = useRef(strictGrounding);
  strictGroundingRef.current = strictGrounding;

  const [webSearch, setWebSearchState] = useState<boolean>(() => {
    const saved = readLru<WikiChatGroundingPref>(
      PERSIST_KEYS.wikiChatGrounding,
      project.id,
      isWikiChatGroundingPref,
    );
    return Boolean(saved?.webSearch && !saved.strictGrounding);
  });
  const webSearchRef = useRef(webSearch);
  webSearchRef.current = webSearch;

  const setStrictGrounding = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(strictGroundingRef.current) : next;
    const nextWeb = resolved ? false : webSearchRef.current;
    strictGroundingRef.current = resolved;
    webSearchRef.current = nextWeb;
    setStrictGroundingState(resolved);
    setWebSearchState(nextWeb);
    writeLru<WikiChatGroundingPref>(PERSIST_KEYS.wikiChatGrounding, projectIdRef.current, {
      scope: DEFAULT_WIKI_CHAT_SCOPE,
      strictGrounding: resolved,
      webSearch: nextWeb,
    });
  }, []);

  const toggleWebSearch = useCallback(() => {
    const nextWeb = !webSearchRef.current;
    const nextStrict = nextWeb ? false : strictGroundingRef.current;
    webSearchRef.current = nextWeb;
    strictGroundingRef.current = nextStrict;
    setWebSearchState(nextWeb);
    setStrictGroundingState(nextStrict);
    writeLru<WikiChatGroundingPref>(PERSIST_KEYS.wikiChatGrounding, projectIdRef.current, {
      scope: DEFAULT_WIKI_CHAT_SCOPE,
      strictGrounding: nextStrict,
      webSearch: nextWeb,
    });
  }, []);

  const [localModelSelection, setLocalModelSelection] = useState<WikiChatModelSelection | null>(
    project.chatModelSelection ?? null,
  );

  const [isAtBottom, setIsAtBottom] = useState(true);
  const isAtBottomRef = useRef(true);
  isAtBottomRef.current = isAtBottom;
  const stickToBottomRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  const programmaticScrollGenRef = useRef(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<InlineAttachmentEditorHandle>(null);
  const lastPendingSeqRef = useRef(0);
  const projectIdRef = useRef(project.id);
  const sendSeqRef = useRef(0);
  const sessionOpSeqRef = useRef(0);
  const attachOpSeqRef = useRef(0);
  const lastLiveEventSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopLandedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const programmaticClearRafRef = useRef<number | null>(null);
  const pendingLiveTurnRef = useRef<{ sessionId: string; message: WikiChatMessage } | null>(null);
  const liveTurnRafRef = useRef<number | null>(null);

  const cancelPendingLiveTurn = useCallback(() => {
    pendingLiveTurnRef.current = null;
    if (liveTurnRafRef.current !== null) {
      cancelAnimationFrame(liveTurnRafRef.current);
      liveTurnRafRef.current = null;
    }
  }, []);

  const cancelAutoScrollRaf = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
    if (programmaticClearRafRef.current !== null) {
      cancelAnimationFrame(programmaticClearRafRef.current);
      programmaticClearRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sendSeqRef.current += 1;
      sessionOpSeqRef.current += 1;
      attachOpSeqRef.current += 1;
      cancelPendingLiveTurn();
      cancelAutoScrollRaf();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (stopPendingTimerRef.current) clearTimeout(stopPendingTimerRef.current);
      if (stopLandedTimerRef.current) clearTimeout(stopLandedTimerRef.current);
      if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
      if (railModeTimerRef.current) clearTimeout(railModeTimerRef.current);
      if (inlineRafRef.current !== null) cancelAnimationFrame(inlineRafRef.current);
      if (overlayOpenRafRef.current !== null) cancelAnimationFrame(overlayOpenRafRef.current);
      if (focusRestoreRafRef.current !== null) cancelAnimationFrame(focusRestoreRafRef.current);
    };
  }, [cancelAutoScrollRaf, cancelPendingLiveTurn]);

  // Sync saved per-wiki model selection when project changes or updates
  useEffect(() => {
    setLocalModelSelection(project.chatModelSelection ?? null);
  }, [project.id, project.chatModelSelection]);

  // Reset ephemeral turn state & reload per-project grounding pref when switching projects
  useEffect(() => {
    if (projectIdRef.current !== project.id) {
      projectIdRef.current = project.id;
      sendSeqRef.current += 1;
      sessionOpSeqRef.current += 1;
      attachOpSeqRef.current += 1;
      lastLiveEventSeqRef.current += 1;
      cancelPendingLiveTurn();
      cancelAutoScrollRaf();
      const saved = readLru<WikiChatGroundingPref>(
        PERSIST_KEYS.wikiChatGrounding,
        project.id,
        isWikiChatGroundingPref,
      );
      const nextStrict = saved?.strictGrounding ?? false;
      const nextWeb = Boolean(saved?.webSearch && !nextStrict);
      strictGroundingRef.current = nextStrict;
      webSearchRef.current = nextWeb;
      setStrictGroundingState(nextStrict);
      setWebSearchState(nextWeb);
      setEditingMessageId(null);
      setOptimisticUserMsg(null);
      setTruncatingFromId(null);
      setLiveTurn(resolveRestoredLiveTurn(activeChatTurn, project.id, project.activeChatSessionId));
      setSending(false);
      setExtractingQaId(null);
      setImportingAttKey(null);
      if (stopPendingTimerRef.current) {
        clearTimeout(stopPendingTimerRef.current);
        stopPendingTimerRef.current = null;
      }
      if (stopLandedTimerRef.current) {
        clearTimeout(stopLandedTimerRef.current);
        stopLandedTimerRef.current = null;
      }
      setStopPhase('idle');
      setOverlayOpen(false);
      setOpenActionMenuKey(null);
      setExpandedCitesByMsg({});
      stickToBottomRef.current = true;
      isAtBottomRef.current = true;
      setIsAtBottom(true);
    }
  }, [cancelAutoScrollRaf, cancelPendingLiveTurn, project.id]);

  // Subscribe to streaming turn updates from main process (`wiki-chat-turn`),
  // coalesced to animation frames while flushing terminal/null clears immediately.
  useEffect(() => {
    if (typeof api.onWikiChatTurn !== 'function') return;
    return api.onWikiChatTurn((payload) => {
      if (!mountedRef.current) return;
      if (payload.wikiId !== projectIdRef.current) return;
      lastLiveEventSeqRef.current += 1;
      if (!payload.message) {
        cancelPendingLiveTurn();
        setLiveTurn(null);
        return;
      }
      const isTerminal =
        !payload.message.streaming ||
        (payload.message.runStatus !== undefined && payload.message.runStatus !== 'running');
      if (isTerminal) {
        cancelPendingLiveTurn();
        setLiveTurn({ sessionId: payload.sessionId, message: payload.message });
        return;
      }
      pendingLiveTurnRef.current = { sessionId: payload.sessionId, message: payload.message };
      if (liveTurnRafRef.current === null) {
        liveTurnRafRef.current = requestAnimationFrame(() => {
          liveTurnRafRef.current = null;
          if (!mountedRef.current) return;
          const next = pendingLiveTurnRef.current;
          pendingLiveTurnRef.current = null;
          if (next) setLiveTurn(next);
        });
      }
    });
  }, [cancelPendingLiveTurn]);

  const persistedMessages = project.chatMessages ?? [];
  const persistedMessagesRef = useRef(persistedMessages);
  persistedMessagesRef.current = persistedMessages;
  const activeSessionId = project.activeChatSessionId;
  const sessions = project.chatSessions ?? [];

  // Measure `.wk-chat-stage` synchronously before first paint and observe width changes
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const syncWidth = (w: number) => {
      const rounded = Math.round(w);
      if (rounded > 0) {
        setStageWidth((prev) => (prev === rounded ? prev : rounded));
      }
    };
    syncWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === 'number' && w > 0) syncWidth(w);
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const stageMeasured = stageWidth !== null;
  const canUseInlineRail =
    !copilotMode &&
    !knowledgeDrawerOpen &&
    stageWidth !== null &&
    stageWidth >= CHAT_RAIL_INLINE_MIN_WIDTH;

  const effectiveInlineOpen =
    canUseInlineRail &&
    (inlinePref === 'open' || (inlinePref === null && sessions.length > 1));

  // Auto-avoidance: whenever knowledgeDrawerOpen switches false -> true, ensure no overlay stays open
  useEffect(() => {
    if (!prevKnowledgeDrawerOpenRef.current && knowledgeDrawerOpen) {
      if (overlayOpenRafRef.current !== null) {
        cancelAnimationFrame(overlayOpenRafRef.current);
        overlayOpenRafRef.current = null;
      }
      setOverlayOpen(false);
    }
    prevKnowledgeDrawerOpenRef.current = knowledgeDrawerOpen;
  }, [knowledgeDrawerOpen]);

  // Choreograph smooth inline <-> overlay transitions without layout jumps
  useEffect(() => {
    if (!stageMeasured) return;
    const prevCanInline = prevCanUseInlineRef.current;
    const wasInlineOpen = wasInlineOpenRef.current;
    prevCanUseInlineRef.current = canUseInlineRail;

    if (railModeTimerRef.current) {
      clearTimeout(railModeTimerRef.current);
      railModeTimerRef.current = null;
    }
    if (inlineRafRef.current !== null) {
      cancelAnimationFrame(inlineRafRef.current);
      inlineRafRef.current = null;
    }
    if (overlayOpenRafRef.current !== null) {
      cancelAnimationFrame(overlayOpenRafRef.current);
      overlayOpenRafRef.current = null;
    }

    if (prevCanInline === null) {
      setRailMode(canUseInlineRail ? 'inline' : 'overlay');
      setInlineSlideReady(true);
      return;
    }

    if (canUseInlineRail) {
      setOverlayOpen(false);
      if (!prevCanInline) {
        setRailMode('inline');
        setInlineSlideReady(false);
        inlineRafRef.current = requestAnimationFrame(() => {
          inlineRafRef.current = requestAnimationFrame(() => {
            inlineRafRef.current = null;
            if (mountedRef.current) setInlineSlideReady(true);
          });
        });
      } else {
        setRailMode('inline');
        setInlineSlideReady(true);
      }
    } else if (prevCanInline && wasInlineOpen) {
      setRailMode('inline');
      railModeTimerRef.current = setTimeout(() => {
        railModeTimerRef.current = null;
        if (mountedRef.current) setRailMode('overlay');
      }, CHAT_RAIL_CLOSE_MS);
    } else {
      setRailMode('overlay');
    }
  }, [stageMeasured, canUseInlineRail]);

  useEffect(() => {
    wasInlineOpenRef.current = effectiveInlineOpen;
  }, [effectiveInlineOpen]);

  const isInlineOpen = effectiveInlineOpen && railMode === 'inline' && inlineSlideReady;
  const isOverlayOpen = overlayOpen && railMode === 'overlay' && !canUseInlineRail;
  const isRailOpen = railMode === 'inline' ? isInlineOpen : isOverlayOpen;

  const handleToggleRail = useCallback(() => {
    if (canUseInlineRail) {
      const next = !effectiveInlineOpen;
      setInlinePref(next ? 'open' : 'closed');
      writeChatSidebarPreference(next);
      return;
    }
    if (railModeTimerRef.current) {
      clearTimeout(railModeTimerRef.current);
      railModeTimerRef.current = null;
    }
    if (overlayOpenRafRef.current !== null) {
      cancelAnimationFrame(overlayOpenRafRef.current);
      overlayOpenRafRef.current = null;
    }
    if (railMode !== 'overlay') {
      setRailMode('overlay');
      overlayOpenRafRef.current = requestAnimationFrame(() => {
        overlayOpenRafRef.current = null;
        if (mountedRef.current) setOverlayOpen(true);
      });
      return;
    }
    setOverlayOpen((prev) => !prev);
  }, [canUseInlineRail, effectiveInlineOpen, railMode]);

  const restoreRailToggleFocus = useCallback(() => {
    if (focusRestoreRafRef.current !== null) {
      cancelAnimationFrame(focusRestoreRafRef.current);
      focusRestoreRafRef.current = null;
    }
    if (railToggleBtnRef.current) {
      railToggleBtnRef.current.focus();
      return;
    }
    focusRestoreRafRef.current = requestAnimationFrame(() => {
      focusRestoreRafRef.current = null;
      if (mountedRef.current) {
        railToggleBtnRef.current?.focus();
      }
    });
  }, []);

  const handleCloseRail = useCallback(() => {
    if (overlayOpenRafRef.current !== null) {
      cancelAnimationFrame(overlayOpenRafRef.current);
      overlayOpenRafRef.current = null;
    }
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest('.wk-chat-rail')) {
      active.blur();
    }
    if (canUseInlineRail) {
      setInlinePref('closed');
      writeChatSidebarPreference(false);
    } else {
      setOverlayOpen(false);
    }
    restoreRailToggleFocus();
  }, [canUseInlineRail, restoreRailToggleFocus]);

  // Close overlay chat history drawer in capture phase on Escape so it never leaks to Stage close or running stop
  useEffect(() => {
    if (!isOverlayOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (hasBlockingOverlayOpen()) return;
      // Let inline rename or inline delete-confirm handle Escape first
      if (
        stageRef.current?.querySelector(
          '.wk-chat-rail-item.is-renaming, .wk-chat-rail-item.is-confirming-delete',
        )
      ) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      if (overlayOpenRafRef.current !== null) {
        cancelAnimationFrame(overlayOpenRafRef.current);
        overlayOpenRafRef.current = null;
      }
      railToggleBtnRef.current?.focus();
      setOverlayOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOverlayOpen]);

  const matchingActiveTurn = useMemo(() => {
    if (!activeChatTurn || activeChatTurn.wikiId !== project.id) return null;
    if (activeSessionId && activeChatTurn.sessionId && activeChatTurn.sessionId !== activeSessionId) {
      return null;
    }
    return activeChatTurn;
  }, [activeChatTurn, activeSessionId, project.id]);

  const prevActiveTurnIdRef = useRef<string | null>(matchingActiveTurn?.turnId ?? null);

  // Restore & hydrate latest live turn snapshot on mount or when returning to an in-flight chat
  useEffect(() => {
    const nextTurnId = matchingActiveTurn?.turnId ?? null;
    const prevTurnId = prevActiveTurnIdRef.current;
    prevActiveTurnIdRef.current = nextTurnId;

    if (!matchingActiveTurn) {
      if (prevTurnId !== null && !sending) {
        cancelPendingLiveTurn();
        setLiveTurn(null);
      }
      return;
    }

    const restored = resolveRestoredLiveTurn(matchingActiveTurn, project.id, activeSessionId);
    if (restored) {
      setLiveTurn((prev) => {
        if (!prev) return restored;
        if (prev.message.id !== restored.message.id) return restored;
        if (
          restored.message.text.length > prev.message.text.length ||
          (restored.message.steps?.length ?? 0) > (prev.message.steps?.length ?? 0) ||
          (restored.message.thinking?.length ?? 0) > (prev.message.thinking?.length ?? 0)
        ) {
          return restored;
        }
        return prev;
      });
    }

    // When remounting while a turn is already running in main process, pull the freshest snapshot once
    // so text/thinking/steps streamed while unmounted appear immediately even during a slow tool pause.
    if (!sending && typeof api.getWikiState === 'function') {
      const targetProjectId = project.id;
      const targetTurnId = matchingActiveTurn.turnId;
      const eventSeqBefore = lastLiveEventSeqRef.current;
      void api
        .getWikiState()
        .then((fresh) => {
          if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
          if (lastLiveEventSeqRef.current !== eventSeqBefore) return;
          const freshTurn = fresh?.activeChatTurns?.[targetProjectId];
          if (!freshTurn || freshTurn.turnId !== targetTurnId) {
            cancelPendingLiveTurn();
            setLiveTurn(null);
            return;
          }
          const hydrated = resolveRestoredLiveTurn(freshTurn, targetProjectId, activeSessionId);
          if (hydrated) {
            setLiveTurn(hydrated);
          }
        })
        .catch(() => {});
    }
  }, [activeSessionId, cancelPendingLiveTurn, matchingActiveTurn, project.id, sending]);

  const projectTurnRunning = Boolean(
    activeChatTurn &&
      activeChatTurn.wikiId === project.id &&
      (activeChatTurn.status === 'running' ||
        activeChatTurn.message?.streaming ||
        activeChatTurn.message?.runStatus === 'running'),
  );
  const serverTurnRunning = Boolean(
    matchingActiveTurn &&
      (matchingActiveTurn.status === 'running' ||
        matchingActiveTurn.message?.streaming ||
        matchingActiveTurn.message?.runStatus === 'running'),
  );

  // Merge persisted messages + optimistic user turn + live streaming assistant turn
  const renderedMessages = useMemo<WikiChatMessage[]>(() => {
    let base = [...persistedMessages];
    if (truncatingFromId) {
      const cutIdx = base.findIndex((m) => m.id === truncatingFromId);
      if (cutIdx >= 0) base = base.slice(0, cutIdx);
    }
    if (
      optimisticUserMsg &&
      !base.some((m) => m.role === 'user' && m.text === optimisticUserMsg.text && m.id === optimisticUserMsg.id)
    ) {
      // Only show optimistic user msg if backend hasn't already persisted it into chatMessages
      const lastPersisted = base[base.length - 1];
      const alreadyPersisted =
        lastPersisted?.role === 'user' && lastPersisted.text.trim() === optimisticUserMsg.text.trim();
      if (!alreadyPersisted && (!liveTurn || !base.some((m) => m.id === liveTurn.message.id))) {
        base.push(optimisticUserMsg);
      }
    }
    if (liveTurn && (!activeSessionId || !liveTurn.sessionId || liveTurn.sessionId === activeSessionId)) {
      const idx = base.findIndex((m) => m.id === liveTurn.message.id);
      if (idx >= 0) {
        base[idx] = liveTurn.message;
      } else {
        base.push(liveTurn.message);
      }
    } else if (serverTurnRunning && matchingActiveTurn) {
      const placeholderMsg: WikiChatMessage = matchingActiveTurn.message ?? {
        id: matchingActiveTurn.turnId,
        role: 'assistant',
        text: '',
        createdAt: new Date(matchingActiveTurn.startedAt).toISOString(),
        streaming: true,
        startedAt: matchingActiveTurn.startedAt,
        runStatus: 'running',
      };
      const idx = base.findIndex((m) => m.id === placeholderMsg.id);
      if (idx >= 0) {
        base[idx] = placeholderMsg;
      } else {
        base.push(placeholderMsg);
      }
    }
    return base;
  }, [
    activeSessionId,
    liveTurn,
    matchingActiveTurn,
    optimisticUserMsg,
    persistedMessages,
    serverTurnRunning,
    truncatingFromId,
  ]);

  const running =
    sending ||
    projectTurnRunning ||
    Boolean(liveTurn?.message.streaming || liveTurn?.message.runStatus === 'running');
  const prevRunningForStopRef = useRef(running);

  useEffect(() => {
    const wasRunning = prevRunningForStopRef.current;
    prevRunningForStopRef.current = running;
    if (running) {
      if (stopLandedTimerRef.current) {
        clearTimeout(stopLandedTimerRef.current);
        stopLandedTimerRef.current = null;
      }
      if (stopPhaseRef.current === 'landed') {
        setStopPhase('idle');
      }
      return;
    }
    if (wasRunning && !running) {
      if (stopPendingTimerRef.current) {
        clearTimeout(stopPendingTimerRef.current);
        stopPendingTimerRef.current = null;
      }
      if (stopPhaseRef.current === 'pending' || stopPhaseRef.current === 'timedOut') {
        setStopPhase('landed');
        if (stopLandedTimerRef.current) clearTimeout(stopLandedTimerRef.current);
        stopLandedTimerRef.current = setTimeout(() => {
          stopLandedTimerRef.current = null;
          if (mountedRef.current) setStopPhase('idle');
        }, STOP_LANDED_MS);
      } else {
        setStopPhase('idle');
      }
    }
  }, [running]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    cancelAutoScrollRaf();
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    if (!isAtBottomRef.current) {
      isAtBottomRef.current = true;
      setIsAtBottom(true);
    }
    const gen = ++programmaticScrollGenRef.current;
    programmaticScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior });
    if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
    programmaticScrollTimerRef.current = setTimeout(() => {
      if (programmaticScrollGenRef.current === gen) {
        programmaticScrollRef.current = false;
      }
      programmaticScrollTimerRef.current = null;
    }, behavior === 'smooth' ? 280 : 60);
  }, [cancelAutoScrollRaf]);

  // Follow streaming output ONLY when user is pinned at bottom (batched via rAF, respecting scroll-away!)
  const tailStreamingSig = useMemo(() => {
    const last = renderedMessages[renderedMessages.length - 1];
    if (!last) return '';
    return `${last.id}:${last.text.length}:${last.steps?.length ?? 0}:${last.thinking?.length ?? 0}`;
  }, [renderedMessages]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    if (autoScrollRafRef.current !== null) cancelAnimationFrame(autoScrollRafRef.current);
    autoScrollRafRef.current = requestAnimationFrame(() => {
      autoScrollRafRef.current = null;
      if (!stickToBottomRef.current) return;
      const el = scrollRef.current;
      if (!el) return;
      const target = el.scrollHeight - el.clientHeight;
      if (target - el.scrollTop <= 1) return;
      const gen = ++programmaticScrollGenRef.current;
      programmaticScrollRef.current = true;
      el.scrollTop = target;
      if (programmaticClearRafRef.current !== null) {
        cancelAnimationFrame(programmaticClearRafRef.current);
      }
      programmaticClearRafRef.current = requestAnimationFrame(() => {
        programmaticClearRafRef.current = null;
        if (programmaticScrollGenRef.current === gen) {
          programmaticScrollRef.current = false;
        }
      });
    });
  }, [renderedMessages.length, tailStreamingSig]);

  // Resolve available engines (always builtin; include detected CLI engines for P1 fallback)
  const allowedEngines = useMemo<StudioAgentEngine[]>(() => {
    const list: StudioAgentEngine[] = ['builtin'];
    if (studioAgent?.codexDetected) list.push('codex-cli');
    if (studioAgent?.claudeDetected) list.push('claude-cli');
    if (studioAgent?.agyDetected) list.push('antigravity-cli');
    if (
      localModelSelection?.engine &&
      !list.includes(localModelSelection.engine)
    ) {
      list.push(localModelSelection.engine);
    }
    return list;
  }, [
    localModelSelection?.engine,
    studioAgent?.agyDetected,
    studioAgent?.claudeDetected,
    studioAgent?.codexDetected,
  ]);

  const defaultBuiltinProfile = useMemo(
    () =>
      llmProfiles?.find((p) => p.id === activeLlmProfileId) ??
      llmProfiles?.find((p) => p.isActive) ??
      llmProfiles?.[0],
    [activeLlmProfileId, llmProfiles],
  );

  const effectiveModelSelection = useMemo<WikiChatModelSelection>(() => {
    if (localModelSelection) return localModelSelection;
    const fallbackModel =
      defaultBuiltinProfile?.model ||
      (llmSettings?.provider === 'openai' ? llmSettings.model : llmModel) ||
      '';
    return {
      engine: 'builtin',
      profileId: defaultBuiltinProfile?.id ?? activeLlmProfileId,
      model: fallbackModel,
      thinkingEffort: (defaultBuiltinProfile?.thinkingEffort ?? llmSettings?.thinkingEffort ?? '') as WikiChatEffortLevel,
    };
  }, [activeLlmProfileId, defaultBuiltinProfile, llmModel, llmSettings, localModelSelection]);

  const controlledPickerValue = useMemo<ControlledModelValue>(
    () => ({
      engine: effectiveModelSelection.engine,
      profileId: effectiveModelSelection.profileId,
      model: effectiveModelSelection.model,
      thinkingEffort: effectiveModelSelection.thinkingEffort ?? '',
    }),
    [effectiveModelSelection],
  );

  const handleModelChange = useCallback(
    (next: ControlledModelValue) => {
      const targetProjectId = project.id;
      const fallbackSelection = project.chatModelSelection ?? null;
      const normalized: WikiChatModelSelection = {
        engine: next.engine,
        profileId: next.engine === 'builtin' ? next.profileId : undefined,
        model: next.model,
        thinkingEffort: (next.thinkingEffort ?? '') as WikiChatEffortLevel,
      };
      setLocalModelSelection(normalized);
      void api.wikiSetChatModel(targetProjectId, normalized).catch((err) => {
        if (mountedRef.current && projectIdRef.current === targetProjectId) {
          setLocalModelSelection(fallbackSelection);
          message.error(cleanError(err));
        }
      });
    },
    [message, project.chatModelSelection, project.id],
  );

  const hasSelectedEngineCreds = useMemo(() => {
    if (effectiveModelSelection.engine !== 'builtin') return true;
    if (effectiveModelSelection.profileId && llmProfiles && llmProfiles.length > 0) {
      const prof = llmProfiles.find((p) => p.id === effectiveModelSelection.profileId);
      if (prof) return prof.keySource !== 'none';
    }
    return hasKey;
  }, [effectiveModelSelection.engine, effectiveModelSelection.profileId, hasKey, llmProfiles]);

  // Gap & conflict aware starter chips
  const pendingGapQaCount = useMemo(
    () =>
      project.qaItems.filter(
        (q) =>
          (q.badge && isFollowUp(q.badge)) ||
          (q.note && isFollowUp(q.note)) ||
          isFollowUp(q.question),
      ).length,
    [project.qaItems],
  );

  const starters = useMemo(() => {
    const list: Array<{ label: string; hint: string; prompt: string; tone?: 'warn' }> = [];
    if (project.conflicts.length > 0) {
      list.push({
        label: tr('核查 {0} 处未裁决口径冲突', project.conflicts.length),
        hint: tr('评估对客户汇报的影响并给出稳妥裁决建议'),
        prompt: tr('本项目目前有 {0} 处未裁决的口径冲突，请逐一分析它们对客户汇报与答辩的影响，并给出稳妥的裁决建议。', project.conflicts.length),
        tone: 'warn',
      });
    }
    if (pendingGapQaCount > 0) {
      list.push({
        label: tr('补齐 {0} 条会议遗留待补问题', pendingGapQaCount),
        hint: tr('结合项目资料输出标准答辩口径与风险提醒'),
        prompt: tr('结合本项目已有资料，逐条梳理并补齐当前 {0} 个待补问题的标准答辩口径与风险提醒。', pendingGapQaCount),
        tone: 'warn',
      });
    }
    if (activePagesCount > 0 || project.rawSources.length > 0) {
      list.push({
        label: tr('提炼高管 3 个核心卖点'),
        hint: tr('附带各自的数据与事实出处，适合开场定调'),
        prompt: tr('提炼「{0}」给高管听的 3 个核心卖点，并标明各自的数据或事实出处。', project.name),
      });
      list.push({
        label: tr('模拟客户刁钻异议攻防'),
        hint: tr('扮演政企 CTO 拷问薄弱点并给标准防守话术'),
        prompt: tr('扮演审慎的政企客户 CTO，针对本项目最容易被质疑的 3 个薄弱点发起拷问，并给出我的标准防守话术。'),
      });
      list.push({
        label: tr('梳理 15 分钟汇报大纲'),
        hint: tr('输出逐页核心论点，支持一键转建 PPT'),
        prompt: tr('基于「{0}」的全部资料，帮我梳理一份 15 分钟售前方案汇报的逐页核心大纲。', project.name),
      });
    } else {
      list.push({
        label: tr('规划项目售前资料清单'),
        hint: tr('梳理需要沉淀的核心材料与商务红线口径'),
        prompt: tr('帮我规划「{0}」需要准备哪些核心售前资料与红线口径？', project.name),
      });
      list.push({
        label: tr('梳理标准政企汇报结构'),
        hint: tr('搭建方案汇报主线与评委高频追问清单'),
        prompt: tr('梳理一份标准政企方案汇报的核心结构与评委高频追问清单。'),
      });
    }
    return list.slice(0, 4);
  }, [uiLocale(),
    activePagesCount,
    pendingGapQaCount,
    project.conflicts.length,
    project.name,
    project.rawSources.length,
  ]);

  // Slash commands tailored for presales / defense / FDE workflows
  const slashCommands = useMemo<WikiSlashPreset[]>(
    () => [
      {
        id: 'drill',
        command: '/drill',
        aliases: ['/拷问', '/演练', '/模拟'],
        description: tr('模拟客户/评委刁钻拷问并给防守口径'),
        template: tr('请扮演客户技术评委，针对「…」发起 3 轮连环追问，并给出每轮的开口定调与支撑要点。'),
        expandArgs: (args, name) =>
          args
            ? tr('请扮演客户技术评委，针对「{0}」发起 3 轮连环拷问，并结合「{1}」项目资料给出每轮的防守话术。', args, name)
            : tr('请扮演客户技术评委，针对「{0}」最容易被挑战的 3 个问题发起拷问，并给出防守话术与出处。', name),
      },
      {
        id: 'redline',
        command: '/redline',
        aliases: ['/红线', '/核查', '/冲突'],
        description: tr('核查立场红线、口径一致性与潜在冲突'),
        template: tr('请对照本项目「立场与底线红线」核查当前资料与口径是否存在冲突或越界承诺。'),
        expandArgs: (args) =>
          args
            ? tr('请对照本项目立场底线与已有资料，严格核查以下表述是否踩红线或存在数据口径冲突：\n{0}', args)
            : tr('请全面核查本项目当前资料、答辩真题与未裁决冲突，列出所有可能踩红线或口径不一致的风险点。'),
      },
      {
        id: 'compare',
        command: '/compare',
        aliases: ['/竞品', '/对比'],
        description: tr('输出竞品差异化对比表与攻防话术'),
        template: tr('请结合项目资料，整理我们与「…」在架构、交付与安全上的差异化对比表及防守口径。'),
        expandArgs: (args, name) =>
          args
            ? tr('请结合「{0}」项目资料，输出我们与「{1}」的差异化对比表及客户质疑时的防守话术。', name, args)
            : tr('请结合「{0}」项目资料，输出核心竞品差异化对比表与常见异议防守框架。', name),
      },
      {
        id: 'outline',
        command: '/outline',
        aliases: ['/大纲', '/汇报'],
        description: tr('梳理结构化售前汇报大纲（可一键转建 PPT）'),
        template: tr('请基于本项目资料，为「…」受众梳理一份 15 分钟汇报的逐页结构大纲。'),
        expandArgs: (args, name) =>
          args
            ? tr('请基于「{0}」项目资料，围绕「{1}」梳理一份结构化汇报大纲（含每页核心论点与数据依据）。', name, args)
            : tr('请基于「{0}」项目资料，梳理一份 15 分钟售前汇报的逐页结构大纲（含每页论点与数据依据）。', name),
      },
      {
        id: 'qa',
        command: '/qa',
        aliases: ['/真题', '/口播', '/话术'],
        description: tr('提炼 30 秒开口定调与答辩真题话术'),
        template: tr('针对客户问题「…」，请按“开口定调首句 + 2~3 条支撑要点 + 红线提醒”整理 30 秒口播话术。'),
        expandArgs: (args) =>
          args
            ? tr('针对客户提问「{0}」，请基于本项目资料按“开口定调首句 + 2~3 条支撑要点 + 风险/翻页提醒”整理可直接上台的 30 秒口播话术。', args)
            : tr('请结合本项目核心资料，提炼 3 个最高频的客户答辩问题及对应的 30 秒开口定调与支撑要点。'),
      },
      {
        id: 'new',
        command: '/new',
        aliases: ['/新对话', '/新会话', '/clear'],
        description: tr('开启全新项目对话会话（保留历史记录）'),
      },
    ],
    [uiLocale()],
  );

  const matchedSlashItems = useMemo(
    () =>
      running || slashDismissed || attachments.length > 0
        ? []
        : filterSlashCommands(input, slashCommands),
    [running, slashDismissed, attachments.length, input, slashCommands],
  );
  const slashMenuOpen = matchedSlashItems.length > 0;

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [matchedSlashItems.length, input]);

  const editorAttachments = useMemo(
    () => attachments.map(toEditorAttachment),
    [attachments],
  );

  // FileReader and picker results may finish between renders. Read the latest
  // draft (updated synchronously by useSessionState) before consuming slots.
  const appendAttachments = useCallback((incoming: WikiChatAttachment[], overflow = false) => {
    const prev = getSession(chatDraftKey, EMPTY_WIKI_CHAT_DRAFT).attachments;
    const next = [...prev];
    let imageCount = prev.filter(item => item.kind === 'image').length;
    for (const item of incoming) {
      const index = item.path ? next.findIndex(existing => existing.path === item.path) : -1;
      if (index >= 0) {
        next[index] = item;
        continue;
      }
      if (item.kind === 'image') {
        if (imageCount >= MAX_WIKI_CHAT_IMAGES) {
          overflow = true;
          continue;
        }
        imageCount++;
      }
      next.push(item);
    }
    if (overflow) {
      message.warning({ key: 'wiki-chat-image-limit', content: tr('每轮最多添加 {0} 张图片，已跳过多余图片', MAX_WIKI_CHAT_IMAGES) });
    }
    if (incoming.length) setAttachments(next);
  }, [chatDraftKey, message, setAttachments]);

  const removeAttachments = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    setAttachments((prev) => prev.filter((item) => !drop.has(item.id)));
  }, [setAttachments]);

  const addImageFiles = useCallback(async (files: File[]) => {
    if (!files.length) return;
    const targetProjectId = projectIdRef.current;
    const valid = files.filter(file => file.size > 0 && file.size <= MAX_WIKI_CHAT_IMAGE_BYTES);
    if (valid.length !== files.length) message.warning(tr('已跳过空图片或超过 4 MB 的图片'));
    const prev = getSession(chatDraftKey, EMPTY_WIKI_CHAT_DRAFT).attachments;
    const slots = Math.max(0, MAX_WIKI_CHAT_IMAGES - prev.filter(item => item.kind === 'image').length);
    const results = await Promise.all(valid.slice(0, slots).map(file =>
      new Promise<WikiChatAttachment | null>(resolve => {
        const reader = new FileReader();
        reader.onloadend = () => {
          if (typeof reader.result !== 'string') return resolve(null);
          const ext = file.type === 'image/svg+xml' ? 'svg' : file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
          resolve({
            id: `paste-${crypto.randomUUID()}`,
            kind: 'image',
            name: file.name || tr('粘贴截图.{0}', ext),
            sizeBytes: file.size,
            dataUrl: reader.result,
          });
        };
        reader.readAsDataURL(file);
      }),
    ));
    if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
    if (results.includes(null)) message.warning(tr('部分图片读取失败，已跳过'));
    appendAttachments(results.filter((item): item is WikiChatAttachment => item !== null), valid.length > slots);
  }, [appendAttachments, chatDraftKey, message]);

  const handlePickFiles = useCallback(async () => {
    if (running) return;
    const targetProjectId = projectIdRef.current;
    const seq = ++attachOpSeqRef.current;
    try {
      const picked = await api.wikiPickChatFiles('any');
      if (
        !mountedRef.current ||
        projectIdRef.current !== targetProjectId ||
        seq !== attachOpSeqRef.current
      ) {
        return;
      }
      if (picked && picked.length > 0) {
        appendAttachments(picked);
        editorRef.current?.focus();
      }
    } catch (err) {
      if (
        mountedRef.current &&
        projectIdRef.current === targetProjectId &&
        seq === attachOpSeqRef.current
      ) {
        message.error(cleanError(err));
      }
    }
  }, [appendAttachments, message, running]);

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      if (running) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      let imageFiles = items
        .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
        .map((it) => it.getAsFile())
        .filter((f): f is File => Boolean(f));
      if (imageFiles.length === 0 && e.clipboardData?.files) {
        imageFiles = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'));
      }
      if (imageFiles.length === 0) return;
      if (!e.clipboardData.getData('text/plain')) {
        e.preventDefault();
      }
      void addImageFiles(imageFiles);
    },
    [addImageFiles, running],
  );

  const { dragCount, dropProps } = useFileDrop({
    target: 'chat',
    disabled: running,
    rootRef: stageRef,
    async onFiles({ paths, images }) {
      const targetProjectId = projectIdRef.current;
      const seq = ++attachOpSeqRef.current;
      const current = () =>
        mountedRef.current && projectIdRef.current === targetProjectId && seq === attachOpSeqRef.current;
      if (paths.length) {
        try {
          const inspected = await api.wikiInspectChatAttachments(paths);
          if (!current()) return;
          appendAttachments(inspected);
        } catch (err) {
          if (!current()) return;
          message.error(cleanError(err));
        }
      }
      await addImageFiles(images);
      if (!current()) return;
      editorRef.current?.focus();
    },
  });

  const handleNewSession = useCallback(async () => {
    if (running) return;
    if (overlayOpenRafRef.current !== null) {
      cancelAnimationFrame(overlayOpenRafRef.current);
      overlayOpenRafRef.current = null;
    }
    setOverlayOpen(false);
    const targetProjectId = projectIdRef.current;
    const seq = ++sessionOpSeqRef.current;
    try {
      await api.wikiNewChatSession(targetProjectId);
      if (
        !mountedRef.current ||
        projectIdRef.current !== targetProjectId ||
        seq !== sessionOpSeqRef.current
      ) {
        return;
      }
      cancelPendingLiveTurn();
      setEditingMessageId(null);
      clearChatDraft();
      setLiveTurn(null);
      setOptimisticUserMsg(null);
      editorRef.current?.focus();
    } catch (err) {
      if (
        mountedRef.current &&
        projectIdRef.current === targetProjectId &&
        seq === sessionOpSeqRef.current
      ) {
        message.error(cleanError(err));
      }
    }
  }, [cancelPendingLiveTurn, message, running, clearChatDraft]);

  const handleSwitchSession = useCallback(
    async (sessionId: string) => {
      if (!canUseInlineRail) {
        if (overlayOpenRafRef.current !== null) {
          cancelAnimationFrame(overlayOpenRafRef.current);
          overlayOpenRafRef.current = null;
        }
        setOverlayOpen(false);
      }
      if (sessionId === activeSessionId || running) return;
      const targetProjectId = projectIdRef.current;
      const seq = ++sessionOpSeqRef.current;
      try {
        await api.wikiSwitchChatSession(targetProjectId, sessionId);
        if (
          !mountedRef.current ||
          projectIdRef.current !== targetProjectId ||
          seq !== sessionOpSeqRef.current
        ) {
          return;
        }
        cancelPendingLiveTurn();
        setEditingMessageId(null);
        setLiveTurn(null);
        setOptimisticUserMsg(null);
        scrollToBottom('auto');
      } catch (err) {
        if (
          mountedRef.current &&
          projectIdRef.current === targetProjectId &&
          seq === sessionOpSeqRef.current
        ) {
          message.error(cleanError(err));
        }
      }
    },
    [activeSessionId, canUseInlineRail, cancelPendingLiveTurn, message, running, scrollToBottom],
  );

  const handleNewSessionClick = useCallback(() => {
    void handleNewSession();
  }, [handleNewSession]);

  const handleSwitchSessionClick = useCallback(
    (sessionId: string) => {
      void handleSwitchSession(sessionId);
    },
    [handleSwitchSession],
  );

  const handleRenameSession = useCallback(
    async (sessionId: string, title: string) => {
      if (running || typeof api.wikiRenameChatSession !== 'function') return;
      const targetProjectId = projectIdRef.current;
      try {
        await api.wikiRenameChatSession(targetProjectId, sessionId, title);
      } catch (err) {
        if (mountedRef.current && projectIdRef.current === targetProjectId) {
          message.error(cleanError(err));
        }
      }
    },
    [message, running],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      if (running || sessions.length <= 1) return;
      const targetProjectId = projectIdRef.current;
      const seq = ++sessionOpSeqRef.current;
      try {
        await api.wikiDeleteChatSession(targetProjectId, sessionId);
        if (
          !mountedRef.current ||
          projectIdRef.current !== targetProjectId ||
          seq !== sessionOpSeqRef.current
        ) {
          return;
        }
        setEditingMessageId(null);
      } catch (err) {
        if (
          mountedRef.current &&
          projectIdRef.current === targetProjectId &&
          seq === sessionOpSeqRef.current
        ) {
          message.error(cleanError(err));
        }
      }
    },
    [message, running, sessions.length],
  );

  const handleRequestStop = useCallback(async () => {
    if (!running || stopPhaseRef.current === 'pending') return;
    setStopPhase('pending');
    if (stopPendingTimerRef.current) clearTimeout(stopPendingTimerRef.current);
    stopPendingTimerRef.current = setTimeout(() => {
      stopPendingTimerRef.current = null;
      if (mountedRef.current && stopPhaseRef.current === 'pending') {
        setStopPhase('timedOut');
      }
    }, STOP_TIMEOUT_MS);
    try {
      await api.wikiStopChat(project.id);
    } catch (err) {
      if (stopPendingTimerRef.current) {
        clearTimeout(stopPendingTimerRef.current);
        stopPendingTimerRef.current = null;
      }
      if (mountedRef.current) {
        setStopPhase('idle');
        message.error(cleanError(err));
      }
    }
  }, [message, project.id, running]);

  // Global Esc shortcut to stop an active streaming turn (1:1 guard parity with PPT Studio)
  useEffect(() => {
    if (!running || isOverlayOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (hasBlockingOverlayOpen()) return;
      const isFormOrEditable = (el: HTMLElement | null) => {
        if (!el) return false;
        if (el.isContentEditable) return true;
        const tag = el.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      };
      if (
        isFormOrEditable(e.target as HTMLElement | null) ||
        isFormOrEditable(document.activeElement as HTMLElement | null)
      ) {
        return;
      }
      e.preventDefault();
      void handleRequestStop();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleRequestStop, isOverlayOpen, running]);

  const handleSend = useCallback(
    async (
      overrideText?: string,
      opts?: {
        attachments?: WikiChatAttachment[];
        truncateFromMessageId?: string;
      },
    ) => {
      const rawText = (overrideText ?? input).trim();
      const outgoingAttachments = opts?.attachments ?? (overrideText === undefined ? attachments : []);
      if ((!rawText && outgoingAttachments.length === 0) || running || stopPhase === 'landed') return;

      if (outgoingAttachments.filter(item => item.kind === 'image').length > MAX_WIKI_CHAT_IMAGES) {
        message.warning(tr('每轮最多发送 {0} 张图片，请移除多余图片后重试', MAX_WIKI_CHAT_IMAGES));
        return;
      }

      // Handle explicit slash commands typed directly when no attachments are queued
      let finalPrompt = rawText;
      if (overrideText === undefined && outgoingAttachments.length === 0 && rawText.startsWith('/')) {
        const m = rawText.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
        if (m) {
          const token = `/${m[1].toLowerCase()}`;
          const rest = (m[2] || '').trim();
          const hit = slashCommands.find(
            (c) =>
              c.command.toLowerCase() === token ||
              c.aliases?.some((a) => a.toLowerCase() === token),
          );
          if (hit) {
            if (hit.id === 'new') {
              setInput('');
              await handleNewSession();
              return;
            }
            if (hit.expandArgs) {
              finalPrompt = hit.expandArgs(rest, project.name);
            }
          }
        }
      }

      if (!hasSelectedEngineCreds) {
        message.warning(tr('当前所选模型未配置 API Key，请先配置或切换其他已就绪的模型'));
        onOpenSettings();
        return;
      }

      const sentProjectId = project.id;
      const prevEditingId = editingMessageId;
      const truncateId = opts?.truncateFromMessageId ?? prevEditingId ?? undefined;
      const seq = ++sendSeqRef.current;

      const savedDraft = input;
      const savedAttachments = attachments;
      if (overrideText === undefined) {
        clearChatDraft();
      }
      setEditingMessageId(null);
      setSlashDismissed(false);
      setTruncatingFromId(truncateId ?? null);

      const effectivePrompt = finalPrompt || tr('请结合附件内容进行分析，并对照本项目资料给出结论。');

      setOptimisticUserMsg({
        id: `opt-user-${seq}`,
        role: 'user',
        text: effectivePrompt,
        createdAt: new Date().toISOString(),
        attachments: outgoingAttachments.length > 0 ? outgoingAttachments : undefined,
      });
      setSending(true);
      setStopPhase('idle');
      scrollToBottom('smooth');

      try {
        const effectiveStrict = strictGroundingRef.current;
        const effectiveWeb = webSearchRef.current && !effectiveStrict;
        await api.wikiChat({
          wikiId: sentProjectId,
          sessionId: activeSessionId,
          prompt: effectivePrompt,
          scope: DEFAULT_WIKI_CHAT_SCOPE,
          strictGrounding: effectiveStrict,
          webSearch: effectiveWeb,
          modelSelection: effectiveModelSelection,
          attachments: outgoingAttachments.length > 0 ? outgoingAttachments : undefined,
          truncateFromMessageId: truncateId,
        });
      } catch (err) {
        if (mountedRef.current) {
          message.error(cleanError(err));
          if (
            overrideText === undefined &&
            sendSeqRef.current === seq &&
            projectIdRef.current === sentProjectId
          ) {
            setChatDraft((cur) => ({
              input: cur.input ? cur.input : savedDraft,
              attachments: cur.attachments.length > 0 ? cur.attachments : savedAttachments,
            }));
            if (prevEditingId) {
              setEditingMessageId((cur) => cur ?? prevEditingId);
            }
          }
        }
      } finally {
        if (mountedRef.current && sendSeqRef.current === seq && projectIdRef.current === sentProjectId) {
          setOptimisticUserMsg(null);
          setTruncatingFromId(null);
          setSending(false);
        }
      }
    },
    [
      activeSessionId,
      attachments,
      editingMessageId,
      effectiveModelSelection,
      handleNewSession,
      hasSelectedEngineCreds,
      input,
      message,
      onOpenSettings,
      project.id,
      project.name,
      running,
      scrollToBottom,
      slashCommands,
      stopPhase,
      strictGrounding,
      webSearch,
    ],
  );

  // External prompt trigger ("追问此页") — scoped to project.id and cleared upon consume
  useEffect(() => {
    if (!shouldConsumePendingPrompt(pendingPrompt, project.id, lastPendingSeqRef.current, running, stopPhase)) {
      return;
    }
    if (!pendingPrompt) return;
    lastPendingSeqRef.current = pendingPrompt.seq;
    onConsumePendingPrompt?.(pendingPrompt.seq);
    void handleSend(pendingPrompt.text);
  }, [pendingPrompt, project.id, running, stopPhase, onConsumePendingPrompt, handleSend]);

  const handleSelectSlash = useCallback(
    (item: SlashCommandItem) => {
      const preset = slashCommands.find((c) => c.id === item.id);
      if (!preset) return;
      setSlashDismissed(true);
      if (preset.id === 'new') {
        setInput('');
        void handleNewSession();
        return;
      }
      const nextText = preset.template ?? '';
      setInput(nextText);
      window.setTimeout(() => {
        editorRef.current?.focus({
          selectToken: nextText.includes('…') ? '…' : undefined,
        });
      }, 20);
    },
    [handleNewSession, slashCommands],
  );

  const handleCopyMessage = useCallback(
    (msgId: string, rawText: string) => {
      const clean = stripWikiCitationTokens(rawText).trim();
      if (!clean) return;
      void copyTextToClipboard(clean)
        .then(() => {
          setCopiedMsgId(msgId);
          if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(() => {
            setCopiedMsgId((prev) => (prev === msgId ? null : prev));
            copyTimerRef.current = null;
          }, 1800);
        })
        .catch(() => {
          message.error(tr('复制失败，请手动选中复制'));
        });
    },
    [message],
  );

  const handleEditUserMessage = useCallback(
    (m: WikiChatMessage) => {
      if (running) return;
      setEditingMessageId(m.id);
      setInput(m.text);
      setAttachments(m.attachments ?? []);
      window.setTimeout(() => editorRef.current?.focus(), 20);
    },
    [running],
  );

  const extractingQaIdRef = useRef(extractingQaId);
  extractingQaIdRef.current = extractingQaId;
  const importingAttKeyRef = useRef(importingAttKey);
  importingAttKeyRef.current = importingAttKey;

  const handleRegenerateFromAssistant = useCallback(
    (assistantMsgId: string) => {
      if (running) return;
      const list = persistedMessagesRef.current;
      const idx = list.findIndex((m) => m.id === assistantMsgId);
      const prevUser = idx > 0 ? list[idx - 1] : undefined;
      if (prevUser && prevUser.role === 'user') {
        void handleSend(prevUser.text, {
          attachments: prevUser.attachments,
          truncateFromMessageId: prevUser.id,
        });
      }
    },
    [handleSend, running],
  );

  const handleSaveToQaClick = useCallback(
    async (msg: WikiChatMessage) => {
      if (extractingQaIdRef.current === msg.id) return;
      const sourceProjectId = project.id;
      setExtractingQaId(msg.id);
      try {
        const extracted = await api.wikiExtractQaFromChat(sourceProjectId, msg.id);
        if (!mountedRef.current || projectIdRef.current !== sourceProjectId) return;
        onOpenExtractQa(sourceProjectId, msg, extracted);
      } catch (err) {
        if (!mountedRef.current || projectIdRef.current !== sourceProjectId) return;
        message.warning(tr('智能提炼失败，已切换为手动编辑：{0}', cleanError(err)));
        onOpenExtractQa(sourceProjectId, msg, null);
      } finally {
        if (mountedRef.current && projectIdRef.current === sourceProjectId) {
          setExtractingQaId((cur) => (cur === msg.id ? null : cur));
        }
      }
    },
    [message, onOpenExtractQa, project.id],
  );

  const handleSaveToWikiClick = useCallback(
    (msg: WikiChatMessage) => {
      const list = persistedMessagesRef.current;
      const idx = list.findIndex((m) => m.id === msg.id);
      const prevUser = idx > 0 && list[idx - 1]?.role === 'user' ? list[idx - 1] : null;
      const rawTitle = prevUser ? prevUser.text.trim().slice(0, 26) : tr('{0} 对话结论', project.name);
      onOpenSaveToWiki(tr('对话沉淀 · {0}', rawTitle), stripWikiCitationTokens(msg.text));
    },
    [onOpenSaveToWiki, project.name],
  );

  const handleImportAttachmentToRaw = useCallback(
    async (att: WikiChatAttachment) => {
      if (!att.path || importingAttKeyRef.current) return;
      const sourceProjectId = project.id;
      setImportingAttKey(att.path);
      try {
        await api.wikiIngestPaths(sourceProjectId, [att.path]);
        if (mountedRef.current && projectIdRef.current === sourceProjectId) {
          setImportedAttPaths((prev) => ({ ...prev, [att.path!]: true }));
          message.success(tr('已将「{0}」导入本项目原始资料库', att.name));
        }
      } catch (err) {
        if (mountedRef.current && projectIdRef.current === sourceProjectId) {
          message.error(cleanError(err));
        }
      } finally {
        if (mountedRef.current && projectIdRef.current === sourceProjectId) {
          setImportingAttKey(null);
        }
      }
    },
    [message, project.id],
  );

  const handleToggleCites = useCallback((msgId: string) => {
    setExpandedCitesByMsg((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  }, []);

  const handleActionMenuOpenChange = useCallback((menuKey: string, open: boolean) => {
    setOpenActionMenuKey((cur) => (open ? menuKey : cur === menuKey ? null : cur));
  }, []);

  const handleCreateSinglePpt = useCallback(
    (rawText: string) => {
      onCreatePptWithIdea(
        tr('结合项目「{0}」的资料与以下讨论要点生成一份 PPT：\n\n{1}', project.name, stripWikiCitationTokens(rawText)),
      );
    },
    [onCreatePptWithIdea, project.name],
  );

  const handleCreateThreadPpt = useCallback(() => {
    onCreatePptWithIdea(buildThreadPptPrompt(project.name, persistedMessagesRef.current));
  }, [onCreatePptWithIdea, project.name]);

  const handleEditorChange = useCallback(
    (val: string) => {
      setInput(val);
      setSlashDismissed(false);
    },
    [setInput],
  );

  const handleEditorKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (slashMenuOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSlashActiveIdx((i) => (i + 1) % matchedSlashItems.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSlashActiveIdx((i) => (i - 1 + matchedSlashItems.length) % matchedSlashItems.length);
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const chosen =
            matchedSlashItems[Math.min(slashActiveIdx, matchedSlashItems.length - 1)];
          if (chosen) handleSelectSlash(chosen);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setSlashDismissed(true);
          return;
        }
      }
      if (e.key === 'Escape') {
        if (running) {
          e.preventDefault();
          void handleRequestStop();
          return;
        }
        if (editingMessageId) {
          e.preventDefault();
          setEditingMessageId(null);
          clearChatDraft();
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (!running && stopPhase !== 'landed') {
          void handleSend();
        }
      }
    },
    [
      clearChatDraft,
      editingMessageId,
      handleRequestStop,
      handleSelectSlash,
      handleSend,
      matchedSlashItems,
      running,
      slashActiveIdx,
      slashMenuOpen,
      stopPhase,
    ],
  );

  const hasContent = input.trim().length > 0 || attachments.length > 0;
  const multiTurnCount = useMemo(
    () => persistedMessages.filter((m) => m.role === 'assistant' && /\S/.test(m.text)).length,
    [persistedMessages],
  );
  const canCreateThreadPpt = multiTurnCount >= 2;
  const latestAssistantId = useMemo(() => {
    for (let i = renderedMessages.length - 1; i >= 0; i -= 1) {
      const m = renderedMessages[i];
      if (m.role === 'assistant') return m.id;
    }
    return null;
  }, [renderedMessages]);

  // Stable minimap list that does NOT change identity on streaming token/step/thinking deltas,
  // so TimelineMinimap skips re-rendering at 60fps while still showing a tick for the live turn.
  const liveTurnMetaId =
    liveTurn && (!activeSessionId || liveTurn.sessionId === activeSessionId)
      ? liveTurn.message.id
      : null;
  const liveTurnMetaRunStatus = liveTurnMetaId ? liveTurn?.message.runStatus : undefined;
  const minimapMessages = useMemo<TimelineMinimapMessage[]>(() => {
    let base: TimelineMinimapMessage[] = persistedMessages;
    if (truncatingFromId) {
      const cutIdx = base.findIndex((m) => m.id === truncatingFromId);
      if (cutIdx >= 0) base = base.slice(0, cutIdx);
    }
    const needsCopy = Boolean(optimisticUserMsg || liveTurnMetaId);
    if (!needsCopy) return base;
    const out = [...base];
    if (
      optimisticUserMsg &&
      !out.some((m) => m.role === 'user' && m.text === optimisticUserMsg.text && m.id === optimisticUserMsg.id)
    ) {
      const lastPersisted = out[out.length - 1];
      const alreadyPersisted =
        lastPersisted?.role === 'user' && lastPersisted.text.trim() === optimisticUserMsg.text.trim();
      if (!alreadyPersisted && (!liveTurnMetaId || !out.some((m) => m.id === liveTurnMetaId))) {
        out.push(optimisticUserMsg);
      }
    }
    if (liveTurnMetaId && !out.some((m) => m.id === liveTurnMetaId)) {
      out.push({
        id: liveTurnMetaId,
        role: 'assistant',
        text: '',
        runStatus: liveTurnMetaRunStatus,
      });
    }
    return out;
  }, [liveTurnMetaId, liveTurnMetaRunStatus, optimisticUserMsg, persistedMessages, truncatingFromId]);

  const activeLiveHeadline = useMemo(() => {
    if (!running) return '';
    const steps = liveTurn?.message.steps ?? [];
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i];
      if (s.kind === 'tool' && s.status === 'running') return s.label;
      if (s.kind === 'thinking' && !s.done) return tr('正在深度思考…');
    }
    return liveTurn?.message.text ? tr('正在组织回答…') : tr('正在查阅项目资料…');
  }, [uiLocale(), liveTurn, running]);

  const activeSessionTitle =
    sessions.find((s) => s.id === activeSessionId)?.title ||
    (persistedMessages.length === 0 ? tr('新对话') : tr('当前对话'));

  return (
    <section
      className={[
        'wk-chat-stage',
        copilotMode ? 'wk-chat-stage--copilot' : '',
        dragCount ? 'is-drag' : '',
        resizing ? 'is-resizing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      aria-label={tr('项目上下文 AI 对话')}
      {...dropProps}
    >
      {/* Collapsible Left Chat History Rail (Inline Push on Wide Screens / Overlay Drawer on Narrow or Knowledge Open) */}
      <ProjectChatHistoryRail
        id={railDomId}
        sessions={sessions}
        activeSessionId={activeSessionId}
        mode={railMode}
        open={isRailOpen}
        running={running}
        canCreateNew={persistedMessages.length > 0}
        canRename={typeof api.wikiRenameChatSession === 'function'}
        resizing={resizing}
        onClose={handleCloseRail}
        onNewSession={handleNewSessionClick}
        onSelectSession={handleSwitchSessionClick}
        onRenameSession={handleRenameSession}
        onDeleteSession={handleDeleteSession}
      />

      <div className="wk-chat-column">
        {/* Seamless Borderless Top Strip: Compact Copilot Session Switcher in copilotMode, or History Rail toggle */}
        {!effectiveInlineOpen && (
          <div className={`wk-chat-head ${copilotMode ? 'wk-chat-head--copilot' : ''}`}>
            <div className="wk-chat-head__inner">
              <div className="wk-chat-head__left">
                {copilotMode ? (
                  <Dropdown
                    trigger={['click']}
                    placement="bottomLeft"
                    menu={{
                      items: [
                        ...sessions.map((s) => ({
                          key: s.id,
                          label: (
                            <span className="wk-copilot-sess-opt">
                              <span className="wk-copilot-sess-opt__title">{s.title || tr('新对话')}</span>
                              {s.id === activeSessionId && <RiCheckLine size={13} />}
                            </span>
                          ),
                          onClick: () => void handleSwitchSession(s.id),
                        })),
                        ...(sessions.length > 0 ? [{ type: 'divider' as const }] : []),
                        {
                          key: '__manage__',
                          icon: <RiSideBarLine size={13.5} />,
                          label: tr('管理历史会话（重命名 / 删除）…'),
                          onClick: () => handleToggleRail(),
                        },
                      ],
                    }}
                  >
                    <button
                      ref={railToggleBtnRef}
                      type="button"
                      className="wk-chat-head-btn wk-copilot-sess-btn"
                      aria-label={tr('切换历史会话（当前：{0}）', activeSessionTitle)}
                    >
                      <RiSparkling2Line size={13} className="wk-copilot-sess-btn__ico" aria-hidden="true" />
                      <span className="wk-copilot-sess-btn__title">{activeSessionTitle}</span>
                      {sessions.length > 1 && (
                        <span className="wk-chat-head-btn__count">{sessions.length}</span>
                      )}
                      <RiArrowDownSLine size={13} aria-hidden="true" />
                    </button>
                  </Dropdown>
                ) : (
                  <Tooltip
                    placement="bottomLeft"
                    title={
                      isOverlayOpen
                        ? tr('收起历史会话抽屉 (Esc)')
                        : canUseInlineRail
                          ? tr('展开历史会话栏（当前：{0}）', activeSessionTitle)
                          : tr('打开历史会话抽屉（当前：{0}）', activeSessionTitle)
                    }
                  >
                    <button
                      ref={railToggleBtnRef}
                      type="button"
                      className={`wk-chat-head-btn wk-chat-rail-toggle ${
                        isOverlayOpen ? 'is-tinted' : ''
                      }`}
                      aria-expanded={isRailOpen}
                      aria-controls={railDomId}
                      aria-label={isRailOpen ? tr('收起历史会话') : tr('展开历史会话')}
                      onClick={handleToggleRail}
                    >
                      <RiSideBarLine size={13.5} aria-hidden="true" />
                      <span>{tr('历史会话')}</span>
                      {sessions.length > 1 && (
                        <span className="wk-chat-head-btn__count">{sessions.length}</span>
                      )}
                    </button>
                  </Tooltip>
                )}
              </div>

              <div className="wk-chat-head__actions">
                <Tooltip
                  placement="bottomRight"
                  title={
                    persistedMessages.length === 0
                      ? tr('当前已是全新空白会话')
                      : tr('新建对话会话（保留历史记录，避免不同议题串味）')
                  }
                >
                  <button
                    type="button"
                    className="wk-chat-head-btn"
                    aria-label={tr('新建对话')}
                    disabled={running || persistedMessages.length === 0}
                    onClick={() => void handleNewSession()}
                  >
                    <RiChatNewLine size={14} aria-hidden="true" />
                    <span className="wk-chat-head-btn__label">{tr('新对话')}</span>
                  </button>
                </Tooltip>
                {copilotMode && onCollapseCopilot && (
                  <Tooltip placement="bottomRight" title={tr('收起 AI 副驾 ({0})', formatShortcutLabel('⌘J'))}>
                    <button
                      type="button"
                      className="wk-icon-btn wk-drawer-close-btn"
                      aria-label={tr('收起 AI 副驾')}
                      onClick={onCollapseCopilot}
                    >
                      <RiCloseLine size={15} />
                    </button>
                  </Tooltip>
                )}
              </div>
            </div>
          </div>
        )}

      {/* Messages Stream + Timeline Minimap + Floating Scroll-to-Bottom Pill */}
      <div className="studio-stream-wrap">
        <div
          ref={scrollRef}
          className="studio-stream wk-chat-stream"
          onWheel={(e) => {
            if (e.deltaY < 0) {
              const el = e.currentTarget;
              if (el.scrollHeight - el.clientHeight <= 2) return;
              if (hasScrollableUpwardAncestor(e.target, el)) return;
              cancelAutoScrollRaf();
              if (programmaticScrollTimerRef.current) {
                clearTimeout(programmaticScrollTimerRef.current);
                programmaticScrollTimerRef.current = null;
              }
              programmaticScrollGenRef.current += 1;
              programmaticScrollRef.current = false;
              stickToBottomRef.current = false;
            }
          }}
          onScroll={(e) => {
            if (programmaticScrollRef.current) return;
            const el = e.currentTarget;
            const atBot = el.scrollHeight - el.scrollTop - el.clientHeight < 44;
            stickToBottomRef.current = atBot;
            if (atBot !== isAtBottomRef.current) {
              isAtBottomRef.current = atBot;
              setIsAtBottom(atBot);
            }
          }}
        >
          <div className="wk-chat-stream-inner">
          {!hasSelectedEngineCreds && (
            <ApiKeyBanner
              layout="compact"
              title={tr('当前模型未配置 API Key')}
              description={tr('配置后或在左下角切换已就绪引擎即可对话')}
              actionLabel={tr('去配置')}
              onAction={onOpenSettings}
            />
          )}

          {renderedMessages.length === 0 ? (
            <div className="studio-chat-welcome">
              <span className="studio-chat-welcome__icon" aria-hidden="true">
                {sessions.length > 1 ? <RiChatNewLine size={16} /> : <RiSparkling2Line size={16} />}
              </span>
              <strong>{sessions.length > 1 ? tr('已开启新对话') : tr('随时追问项目资料')}</strong>
              <p>
                {tr('已挂载「{0}」· {1}/4 脉络、{2} 资料、{3} 真题', project.name, activePagesCount, project.rawSources.length, project.qaItems.length)}
                {project.conflicts.length > 0 ? tr('、{0} 冲突', project.conflicts.length) : ''}
                {tr('。输入 / 呼出指令，或拖入 / {0} 粘贴文档与截图。', formatShortcutLabel('⌘V'))}
              </p>
              <div className="studio-chat-welcome__chips">
                {starters.map((s) => (
                  <Tooltip key={s.label} title={s.hint} placement="top">
                    <button
                      type="button"
                      className={`studio-chat-chip ${s.tone === 'warn' ? 'is-warn' : ''}`}
                      disabled={running}
                      onClick={() => {
                        setInput(s.prompt);
                        setSlashDismissed(false);
                        window.setTimeout(() => editorRef.current?.focus(), 20);
                      }}
                    >
                      {s.tone === 'warn' && <RiErrorWarningLine size={12} aria-hidden="true" />}
                      <span>{s.label}</span>
                    </button>
                  </Tooltip>
                ))}
              </div>
            </div>
          ) : (
            renderedMessages.map((msg, idx, list) => {
              const prev = idx > 0 ? list[idx - 1] : undefined;
              const openMenuKind =
                openActionMenuKey === `save:${msg.id}`
                  ? 'save'
                  : openActionMenuKey === `ppt:${msg.id}`
                    ? 'ppt'
                    : null;
              const hasUserAtts = msg.role === 'user' && Boolean(msg.attachments?.length);
              return (
                <ProjectChatMessageRow
                  key={msg.id}
                  msg={msg}
                  prevCreatedAt={prev?.createdAt}
                  running={running}
                  isCopied={copiedMsgId === msg.id}
                  isEditing={editingMessageId === msg.id}
                  isLatestAssistant={msg.id === latestAssistantId}
                  isCitesOpen={Boolean(expandedCitesByMsg[msg.id])}
                  openMenuKind={openMenuKind}
                  isExtractingQa={extractingQaId === msg.id}
                  canCreateThreadPpt={canCreateThreadPpt}
                  projectPages={project.pages}
                  projectRawSources={project.rawSources}
                  importedAttPaths={hasUserAtts ? importedAttPaths : undefined}
                  importingAttKey={hasUserAtts ? importingAttKey : null}
                  scrollRef={scrollRef}
                  onNavigateCitation={onNavigateCitation}
                  onCopyMessage={handleCopyMessage}
                  onEditUserMessage={handleEditUserMessage}
                  onRegenerate={handleRegenerateFromAssistant}
                  onToggleCites={handleToggleCites}
                  onActionMenuOpenChange={handleActionMenuOpenChange}
                  onSaveToQa={handleSaveToQaClick}
                  onSaveToWiki={handleSaveToWikiClick}
                  onCreateSinglePpt={handleCreateSinglePpt}
                  onCreateThreadPpt={handleCreateThreadPpt}
                  onImportAttachment={handleImportAttachmentToRaw}
                />
              );
            })
          )}
          </div>
        </div>

        <TimelineMinimap messages={minimapMessages} streamRef={scrollRef} />

        {!isAtBottom && (
          <button
            type="button"
            className={`studio-scroll-pill ${running ? 'is-running' : ''}`}
            onClick={() => scrollToBottom('smooth')}
          >
            {running ? (
              <>
                <RiLoader4Line size={13} className="studio-spin studio-scroll-pill__spin" />
                <span className="studio-scroll-pill__status">{activeLiveHeadline}</span>
                <span className="studio-scroll-pill__sep" aria-hidden="true">
                  ·
                </span>
                <span className="studio-scroll-pill__cta">
                  <RiArrowDownLine size={12} />
                  {tr('回到底部')}
                </span>
              </>
            ) : (
              <span className="studio-scroll-pill__cta">
                <RiArrowDownLine size={13} />
                {tr('回到底部')}
              </span>
            )}
          </button>
        )}
      </div>

      {/* Bottom Studio-Grade Composer (1:1 with PPT Studio Composer) */}
      <div className="studio-composer">
        {((running && (stopPhase === 'pending' || stopPhase === 'timedOut')) || (editingMessageId && !running)) && (
          <div className="studio-composer-banners">
            {running && stopPhase === 'pending' && (
              <div className="studio-composer-banner" data-tone="warning" role="status">
                <span className="studio-composer-banner__label">
                  <RiLoader4Line size={12} className="studio-spin" />
                  <span>{tr('正在中止当前生成，保留已输出内容…')}</span>
                </span>
              </div>
            )}

            {running && stopPhase === 'timedOut' && (
              <div className="studio-composer-banner" data-tone="warning" role="status">
                <span className="studio-composer-banner__label">
                  <RiErrorWarningLine size={12} />
                  <span>{tr('停止响应较慢，可再次点击「重试停止」…')}</span>
                </span>
              </div>
            )}

            {editingMessageId && !running && (
              <div className="studio-composer-banner" data-tone="attention">
                <span className="studio-composer-banner__label">
                  <RiEditLine size={12} />
                  <span>{tr('正在修改历史消息 · 发送后将从此处重新生成')}</span>
                </span>
                <button
                  type="button"
                  className="studio-composer-banner__dismiss"
                  onClick={() => {
                    setEditingMessageId(null);
                    clearChatDraft();
                  }}
                  aria-label={tr('取消修改历史消息')}
                >
                  <RiCloseLine size={13} />
                </button>
              </div>
            )}
          </div>
        )}

        <div
          style={{ position: 'relative' }}
          className={`studio-composer-card ${running ? 'is-running' : ''} ${
            dragCount ? 'is-dragging' : ''
          }`}
        >
          <FileDropHint count={dragCount} label={tr('松开添加到对话')} />
          {slashMenuOpen && (
            <SlashCommandMenu
              items={matchedSlashItems}
              activeIndex={Math.min(slashActiveIdx, matchedSlashItems.length - 1)}
              placement="top"
              onHover={setSlashActiveIdx}
              onSelect={handleSelectSlash}
            />
          )}

          <div
            className="studio-composer-card__editor-wrap"
            onClick={(e) => {
              if (e.target === e.currentTarget) editorRef.current?.focus();
            }}
          >
            <InlineAttachmentEditor
              ref={editorRef}
              className="studio-composer-card__editor"
              value={input}
              attachments={editorAttachments}
              disabled={running}
              ariaLabel={tr('项目上下文对话输入框')}
              placeholder={
                running
                  ? tr('正在思考与检索项目资料（按 Esc 可随时停止）…')
                  : tr('基于「{0}」提问，输入 / 呼出指令，或粘贴/拖入文件截图…', project.name)
              }
              onChange={handleEditorChange}
              onRemoveAttachments={removeAttachments}
              onPaste={handlePaste}
              onKeyDown={handleEditorKeyDown}
            />
          </div>

          <div className="studio-composer-card__foot">
            <div className="studio-composer-card__tools">
              <Tooltip title={tr('添加临时参考图片或文档（支持拖入或 {0} 粘贴截图，不污染项目资料库）', formatShortcutLabel('⌘V'))}>
                <button
                  type="button"
                  className="studio-composer-tool studio-composer-tool--icon"
                  disabled={running}
                  aria-label={tr('添加图片或文件')}
                  onClick={() => void handlePickFiles()}
                >
                  <RiAttachment2 size={15} />
                  {attachments.length > 0 && (
                    <span className="studio-composer-tool__badge">{attachments.length}</span>
                  )}
                </button>
              </Tooltip>

              <StudioModelPicker
                studioAgent={studioAgent}
                llmSettings={llmSettings}
                llmModel={llmModel}
                llmProfiles={llmProfiles}
                activeLlmProfileId={activeLlmProfileId}
                hasKey={hasKey}
                controlledValue={controlledPickerValue}
                onControlledChange={handleModelChange}
                allowedEngines={allowedEngines}
                confirmCacheInvalidation={persistedMessages.length > 0}
                disabled={running}
                isUltrathink={/\bultrathink\b/i.test(input)}
                placement="topLeft"
                variant="composer"
                onOpenSettings={onOpenSettings}
              />

              {!running && (
                <>
                  <Tooltip
                    title={
                      strictGrounding
                        ? tr('当前口径：仅限项目资料（绝不外推，资料未提及直接说明；点击切至「资料+通识」）')
                        : tr('当前口径：资料优先 + 通识补充（允许结合行业通识补充建议；点击切至「仅限资料」）')
                    }
                  >
                    <button
                      type="button"
                      className={`studio-composer-context studio-composer-scope-pill wk-chat-grounding-chip ${strictGrounding ? 'is-global' : ''}`}
                      aria-pressed={strictGrounding}
                      onClick={() => setStrictGrounding((v) => !v)}
                    >
                      <RiShieldCheckLine size={11.5} aria-hidden="true" />
                      <span>{strictGrounding ? tr('仅限资料') : tr('资料+通识')}</span>
                    </button>
                  </Tooltip>

                  <Tooltip
                    title={
                      webSearch && !strictGrounding
                        ? tr('已开启联网搜索（CLI 原生联网 / 支持的 API 原生联网；点击关闭）')
                        : tr('开启后允许 CLI 或支持的 API 联网核查最新行业动态与竞品信息（自动切至「资料+通识」）')
                    }
                  >
                    <button
                      type="button"
                      className={`studio-composer-web-btn ${webSearch && !strictGrounding ? 'is-active' : ''}`}
                      aria-pressed={webSearch && !strictGrounding}
                      onClick={toggleWebSearch}
                    >
                      <RiGlobalLine size={12} aria-hidden="true" />
                      <span>{tr('联网')}</span>
                    </button>
                  </Tooltip>
                </>
              )}
            </div>

            {running ? (
              <button
                type="button"
                className={`studio-stop-pill ${stopPhase === 'pending' ? 'is-pending' : ''}`}
                disabled={stopPhase === 'pending'}
                title={stopPhase === 'timedOut' ? tr('点击重试停止生成') : tr('按 Esc 停止生成')}
                onClick={() => void handleRequestStop()}
              >
                {stopPhase === 'pending' ? (
                  <>
                    <RiLoader4Line size={11} className="studio-spin" />
                    <span>{tr('停止中…')}</span>
                  </>
                ) : (
                  <>
                    <RiStopFill size={10} />
                    <span>{stopPhase === 'timedOut' ? tr('重试停止') : tr('停止')}</span>
                    <kbd className="studio-kbd studio-stop-pill__kbd">Esc</kbd>
                  </>
                )}
              </button>
            ) : stopPhase === 'landed' ? (
              <button
                type="button"
                className="studio-send-btn is-landed"
                disabled
                aria-label={tr('已停止')}
              >
                <RiCheckLine size={12} />
                <span>{tr('已停止')}</span>
              </button>
            ) : (
              <button
                type="button"
                className={`studio-send-btn ${hasContent ? 'is-ready' : ''}`}
                disabled={!hasContent}
                onClick={() => void handleSend()}
                aria-label={tr('发送')}
                title={hasContent ? tr('发送（Enter 发送，Shift+Enter 换行）') : undefined}
              >
                <RiArrowUpLine size={15} />
              </button>
            )}
          </div>
        </div>
      </div>
      </div>
    </section>
  );
}
