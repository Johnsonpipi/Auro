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
  RiImage2Line,
  RiKey2Line,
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
  type DragEvent,
} from 'react';
import type {
  LlmProfileView,
  LlmSettingsView,
  StudioAgentEngine,
  StudioAgentSettingsView,
  StudioHubAttachment,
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
import {
  deleteSession,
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
import { TimelineMinimap } from '../studio/TimelineMinimap';
import { ProjectChatHistoryRail } from './ProjectChatHistoryRail';
import { ProjectChatTurnCard } from './ProjectChatTurnCard';

const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;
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
}

const EMPTY_WIKI_CHAT_DRAFT: WikiChatDraft = { input: '', attachments: [] };
const DEFAULT_WIKI_CHAT_SCOPE: Required<WikiChatScope> = { wiki: true, raw: true, qa: true };

function isWikiChatGroundingPref(v: unknown): v is WikiChatGroundingPref {
  if (typeof v !== 'object' || v === null) return false;
  const obj = v as Record<string, unknown>;
  if (typeof obj.strictGrounding !== 'boolean') return false;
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
  page: '脉络',
  raw: '资料',
  qa: '真题',
  conflict: '冲突',
};

function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '操作失败');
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
    .map((m) => `${m.role === 'user' ? '【提问】' : '【结论】'}\n${m.text.trim()}`);
  return `结合项目「${projectName}」的知识库资料与以下完整讨论脉络，梳理并生成一份演示 PPT：\n\n${turns.join('\n\n---\n\n')}`;
}

const ProjectCitationTray = memo(function ProjectCitationTray({
  citations,
  onNavigateCitation,
}: {
  citations: WikiChatCitation[];
  onNavigateCitation: (citation: WikiChatCitation) => void;
}) {
  return (
    <div className="wk-chat-cites-tray">
      <div className="wk-chat-cites">
        {citations.map((c, cIdx) => (
          <button
            key={`${c.kind}-${c.slug ?? c.sourceId ?? c.qaId ?? c.conflictId ?? cIdx}`}
            type="button"
            className={`wk-chat-cite ${c.kind === 'conflict' ? 'is-conflict' : ''}`}
            title={c.snippet ? `[${cIdx + 1}] ${c.label}\n${c.snippet}` : `[${cIdx + 1}] ${c.label}`}
            onClick={() => onNavigateCitation(c)}
          >
            <span className="wk-chat-cite__num">[{cIdx + 1}]</span>
            <span className="wk-chat-cite__kind">{CITE_KIND_LABEL[c.kind]}</span>
            <span className="wk-chat-cite__name">{c.label}</span>
            <RiArrowRightUpLine size={10.5} className="wk-chat-cite__arrow" />
          </button>
        ))}
      </div>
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

export interface ProjectChatPaneProps {
  project: WikiDetail;
  activePagesCount: number;
  hasKey: boolean;
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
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

  const [isDragging, setIsDragging] = useState(false);
  const [panelDragging, setPanelDragging] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);

  const [sending, setSending] = useState(false);
  const [stopPhase, setStopPhase] = useState<'idle' | 'pending' | 'timedOut' | 'landed'>('idle');
  const stopPhaseRef = useRef(stopPhase);
  stopPhaseRef.current = stopPhase;
  const [liveTurn, setLiveTurn] = useState<{ sessionId: string; message: WikiChatMessage } | null>(
    null,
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

  const setStrictGrounding = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(strictGroundingRef.current) : next;
    strictGroundingRef.current = resolved;
    setStrictGroundingState(resolved);
    writeLru<WikiChatGroundingPref>(PERSIST_KEYS.wikiChatGrounding, projectIdRef.current, {
      scope: DEFAULT_WIKI_CHAT_SCOPE,
      strictGrounding: resolved,
    });
  }, []);

  const [localModelSelection, setLocalModelSelection] = useState<WikiChatModelSelection | null>(
    project.chatModelSelection ?? null,
  );

  const [isAtBottom, setIsAtBottom] = useState(true);
  const stickToBottomRef = useRef(true);
  const programmaticScrollRef = useRef(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<InlineAttachmentEditorHandle>(null);
  const dragDepthRef = useRef(0);
  const panelDragDepthRef = useRef(0);
  const lastPendingSeqRef = useRef(0);
  const projectIdRef = useRef(project.id);
  const sendSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopLandedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const resetDrag = () => {
      dragDepthRef.current = 0;
      panelDragDepthRef.current = 0;
      setIsDragging(false);
      setPanelDragging(false);
    };
    window.addEventListener('drop', resetDrag, true);
    window.addEventListener('dragend', resetDrag, true);
    window.addEventListener('blur', resetDrag);
    return () => {
      mountedRef.current = false;
      sendSeqRef.current += 1;
      window.removeEventListener('drop', resetDrag, true);
      window.removeEventListener('dragend', resetDrag, true);
      window.removeEventListener('blur', resetDrag);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (stopPendingTimerRef.current) clearTimeout(stopPendingTimerRef.current);
      if (stopLandedTimerRef.current) clearTimeout(stopLandedTimerRef.current);
      if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
      if (railModeTimerRef.current) clearTimeout(railModeTimerRef.current);
      if (inlineRafRef.current !== null) cancelAnimationFrame(inlineRafRef.current);
      if (overlayOpenRafRef.current !== null) cancelAnimationFrame(overlayOpenRafRef.current);
      if (focusRestoreRafRef.current !== null) cancelAnimationFrame(focusRestoreRafRef.current);
    };
  }, []);

  // Sync saved per-wiki model selection when project changes or updates
  useEffect(() => {
    setLocalModelSelection(project.chatModelSelection ?? null);
  }, [project.id, project.chatModelSelection]);

  // Reset ephemeral turn state & reload per-project grounding pref when switching projects
  useEffect(() => {
    if (projectIdRef.current !== project.id) {
      projectIdRef.current = project.id;
      sendSeqRef.current += 1;
      const saved = readLru<WikiChatGroundingPref>(
        PERSIST_KEYS.wikiChatGrounding,
        project.id,
        isWikiChatGroundingPref,
      );
      const nextStrict = saved?.strictGrounding ?? false;
      strictGroundingRef.current = nextStrict;
      setStrictGroundingState(nextStrict);
      setEditingMessageId(null);
      setOptimisticUserMsg(null);
      setTruncatingFromId(null);
      setLiveTurn(null);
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
      setIsAtBottom(true);
    }
  }, [project.id]);

  // Subscribe to streaming turn updates from main process (`wiki-chat-turn`)
  useEffect(() => {
    if (typeof api.onWikiChatTurn !== 'function') return;
    return api.onWikiChatTurn((payload) => {
      if (!mountedRef.current) return;
      if (payload.wikiId !== projectIdRef.current) return;
      if (payload.message) {
        setLiveTurn({ sessionId: payload.sessionId, message: payload.message });
      } else {
        setLiveTurn(null);
      }
    });
  }, []);

  const persistedMessages = project.chatMessages ?? [];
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
    if (liveTurn && (!activeSessionId || liveTurn.sessionId === activeSessionId)) {
      const idx = base.findIndex((m) => m.id === liveTurn.message.id);
      if (idx >= 0) {
        base[idx] = liveTurn.message;
      } else {
        base.push(liveTurn.message);
      }
    }
    return base;
  }, [activeSessionId, liveTurn, optimisticUserMsg, persistedMessages, truncatingFromId]);

  const running = sending || Boolean(liveTurn?.message.streaming || liveTurn?.message.runStatus === 'running');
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
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setIsAtBottom(true);
    programmaticScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior });
    if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
    programmaticScrollTimerRef.current = setTimeout(() => {
      programmaticScrollRef.current = false;
      programmaticScrollTimerRef.current = null;
    }, behavior === 'smooth' ? 280 : 60);
  }, []);

  // Follow streaming output ONLY when user is pinned at bottom (respect reading scroll-away!)
  const tailStreamingSig = useMemo(() => {
    const last = renderedMessages[renderedMessages.length - 1];
    if (!last) return '';
    return `${last.id}:${last.text.length}:${last.steps?.length ?? 0}:${last.thinking?.length ?? 0}`;
  }, [renderedMessages]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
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
      const normalized: WikiChatModelSelection = {
        engine: next.engine,
        profileId: next.engine === 'builtin' ? next.profileId : undefined,
        model: next.model,
        thinkingEffort: (next.thinkingEffort ?? '') as WikiChatEffortLevel,
      };
      setLocalModelSelection(normalized);
      void api.wikiSetChatModel(project.id, normalized).catch((err) => {
        message.error(cleanError(err));
      });
    },
    [message, project.id],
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
          (q.badge && q.badge.includes('待补')) ||
          (q.note && q.note.includes('待补')) ||
          q.question.includes('待补'),
      ).length,
    [project.qaItems],
  );

  const starters = useMemo(() => {
    const list: Array<{ label: string; hint: string; prompt: string; tone?: 'warn' }> = [];
    if (project.conflicts.length > 0) {
      list.push({
        label: `核查 ${project.conflicts.length} 处未裁决口径冲突`,
        hint: '评估对客户汇报的影响并给出稳妥裁决建议',
        prompt: `本项目目前有 ${project.conflicts.length} 处未裁决的口径冲突，请逐一分析它们对客户汇报与答辩的影响，并给出稳妥的裁决建议。`,
        tone: 'warn',
      });
    }
    if (pendingGapQaCount > 0) {
      list.push({
        label: `补齐 ${pendingGapQaCount} 条会议遗留待补问题`,
        hint: '结合项目资料输出标准答辩口径与风险提醒',
        prompt: `结合本项目已有资料，逐条梳理并补齐当前 ${pendingGapQaCount} 个待补问题的标准答辩口径与风险提醒。`,
        tone: 'warn',
      });
    }
    if (activePagesCount > 0 || project.rawSources.length > 0) {
      list.push({
        label: '提炼高管 3 个核心卖点',
        hint: '附带各自的数据与事实出处，适合开场定调',
        prompt: `提炼「${project.name}」给高管听的 3 个核心卖点，并标明各自的数据或事实出处。`,
      });
      list.push({
        label: '模拟客户刁钻异议攻防',
        hint: '扮演政企 CTO 拷问薄弱点并给标准防守话术',
        prompt: '扮演审慎的政企客户 CTO，针对本项目最容易被质疑的 3 个薄弱点发起拷问，并给出我的标准防守话术。',
      });
      list.push({
        label: '梳理 15 分钟汇报大纲',
        hint: '输出逐页核心论点，支持一键转建 PPT',
        prompt: `基于「${project.name}」的全部资料，帮我梳理一份 15 分钟售前方案汇报的逐页核心大纲。`,
      });
    } else {
      list.push({
        label: '规划项目售前资料清单',
        hint: '梳理需要沉淀的核心材料与商务红线口径',
        prompt: `帮我规划「${project.name}」需要准备哪些核心售前资料与红线口径？`,
      });
      list.push({
        label: '梳理标准政企汇报结构',
        hint: '搭建方案汇报主线与评委高频追问清单',
        prompt: '梳理一份标准政企方案汇报的核心结构与评委高频追问清单。',
      });
    }
    return list.slice(0, 4);
  }, [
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
        description: '模拟客户/评委刁钻拷问并给防守口径',
        template: '请扮演客户技术评委，针对「…」发起 3 轮连环追问，并给出每轮的开口定调与支撑要点。',
        expandArgs: (args, name) =>
          args
            ? `请扮演客户技术评委，针对「${args}」发起 3 轮连环拷问，并结合「${name}」项目资料给出每轮的防守话术。`
            : `请扮演客户技术评委，针对「${name}」最容易被挑战的 3 个问题发起拷问，并给出防守话术与出处。`,
      },
      {
        id: 'redline',
        command: '/redline',
        aliases: ['/红线', '/核查', '/冲突'],
        description: '核查立场红线、口径一致性与潜在冲突',
        template: '请对照本项目「立场与底线红线」核查当前资料与口径是否存在冲突或越界承诺。',
        expandArgs: (args) =>
          args
            ? `请对照本项目立场底线与已有资料，严格核查以下表述是否踩红线或存在数据口径冲突：\n${args}`
            : '请全面核查本项目当前资料、答辩真题与未裁决冲突，列出所有可能踩红线或口径不一致的风险点。',
      },
      {
        id: 'compare',
        command: '/compare',
        aliases: ['/竞品', '/对比'],
        description: '输出竞品差异化对比表与攻防话术',
        template: '请结合项目资料，整理我们与「…」在架构、交付与安全上的差异化对比表及防守口径。',
        expandArgs: (args, name) =>
          args
            ? `请结合「${name}」项目资料，输出我们与「${args}」的差异化对比表及客户质疑时的防守话术。`
            : `请结合「${name}」项目资料，输出核心竞品差异化对比表与常见异议防守框架。`,
      },
      {
        id: 'outline',
        command: '/outline',
        aliases: ['/大纲', '/汇报'],
        description: '梳理结构化售前汇报大纲（可一键转建 PPT）',
        template: '请基于本项目资料，为「…」受众梳理一份 15 分钟汇报的逐页结构大纲。',
        expandArgs: (args, name) =>
          args
            ? `请基于「${name}」项目资料，围绕「${args}」梳理一份结构化汇报大纲（含每页核心论点与数据依据）。`
            : `请基于「${name}」项目资料，梳理一份 15 分钟售前汇报的逐页结构大纲（含每页论点与数据依据）。`,
      },
      {
        id: 'qa',
        command: '/qa',
        aliases: ['/真题', '/口播', '/话术'],
        description: '提炼 30 秒开口定调与答辩真题话术',
        template: '针对客户问题「…」，请按“开口定调首句 + 2~3 条支撑要点 + 红线提醒”整理 30 秒口播话术。',
        expandArgs: (args) =>
          args
            ? `针对客户提问「${args}」，请基于本项目资料按“开口定调首句 + 2~3 条支撑要点 + 风险/翻页提醒”整理可直接上台的 30 秒口播话术。`
            : '请结合本项目核心资料，提炼 3 个最高频的客户答辩问题及对应的 30 秒开口定调与支撑要点。',
      },
      {
        id: 'new',
        command: '/new',
        aliases: ['/新对话', '/新会话', '/clear'],
        description: '开启全新项目对话会话（保留历史记录）',
      },
    ],
    [],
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

  const appendAttachments = useCallback((incoming: WikiChatAttachment[]) => {
    if (incoming.length === 0) return;
    setAttachments((prev) => {
      const next = [...prev];
      for (const item of incoming) {
        if (item.path) {
          const existingIdx = next.findIndex((x) => x.path === item.path);
          if (existingIdx >= 0) {
            next[existingIdx] = item;
            continue;
          }
        }
        next.push(item);
      }
      return next;
    });
  }, []);

  const removeAttachments = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    setAttachments((prev) => prev.filter((item) => !drop.has(item.id)));
  }, []);

  const readImageFileToAttachments = useCallback(
    (file: File) => {
      if (file.size > MAX_PASTED_IMAGE_BYTES) {
        message.warning(`图片「${file.name || '粘贴图片'}」超过 10MB 限制，请压缩后再添加`);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (!mountedRef.current || typeof reader.result !== 'string') return;
        const ext =
          file.type === 'image/svg+xml'
            ? 'svg'
            : file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
        const att: WikiChatAttachment = {
          id: `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'image',
          name: file.name || `粘贴截图.${ext}`,
          sizeBytes: file.size || undefined,
          dataUrl: reader.result,
        };
        setAttachments((prev) => [...prev, att]);
      };
      reader.onerror = () => {
        if (mountedRef.current) message.error(`读取图片「${file.name || '粘贴图片'}」失败`);
      };
      reader.readAsDataURL(file);
    },
    [message],
  );

  const handlePickFiles = useCallback(async () => {
    if (running) return;
    try {
      const picked = await api.wikiPickChatFiles('any');
      if (picked && picked.length > 0) {
        appendAttachments(picked);
        editorRef.current?.focus();
      }
    } catch (err) {
      message.error(cleanError(err));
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
      for (const file of imageFiles) {
        readImageFileToAttachments(file);
      }
    },
    [readImageFileToAttachments, running],
  );

  const handleDrop = useCallback(
    async (e: DragEvent<HTMLElement>) => {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      panelDragDepthRef.current = 0;
      setIsDragging(false);
      setPanelDragging(false);
      if (running) return;

      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length === 0) return;

      const paths: string[] = [];
      const memoryImages: File[] = [];
      for (const file of files) {
        const p = api.pathForFile(file);
        if (p) paths.push(p);
        else if (file.type.startsWith('image/')) memoryImages.push(file);
      }

      if (paths.length > 0) {
        const validPaths = paths.filter((p) => !p.toLowerCase().endsWith('.ppt'));
        if (validPaths.length < paths.length) {
          message.warning('暂不支持旧版 .ppt 格式，请在 PowerPoint 中另存为 .pptx 后再添加');
        }
        if (validPaths.length > 0) {
          try {
            const inspected = await api.wikiInspectChatAttachments(validPaths);
            if (inspected && inspected.length > 0) {
              appendAttachments(inspected);
            }
          } catch (err) {
            message.error(cleanError(err));
          }
        }
      }
      for (const img of memoryImages) {
        readImageFileToAttachments(img);
      }
      editorRef.current?.focus();
    },
    [appendAttachments, message, readImageFileToAttachments, running],
  );

  const handleNewSession = useCallback(async () => {
    if (running) return;
    if (overlayOpenRafRef.current !== null) {
      cancelAnimationFrame(overlayOpenRafRef.current);
      overlayOpenRafRef.current = null;
    }
    setOverlayOpen(false);
    try {
      await api.wikiNewChatSession(project.id);
      setEditingMessageId(null);
      clearChatDraft();
      setLiveTurn(null);
      setOptimisticUserMsg(null);
      editorRef.current?.focus();
    } catch (err) {
      message.error(cleanError(err));
    }
  }, [message, project.id, running, clearChatDraft]);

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
      try {
        await api.wikiSwitchChatSession(project.id, sessionId);
        setEditingMessageId(null);
        setLiveTurn(null);
        setOptimisticUserMsg(null);
        scrollToBottom('auto');
      } catch (err) {
        message.error(cleanError(err));
      }
    },
    [activeSessionId, canUseInlineRail, message, project.id, running, scrollToBottom],
  );

  const handleRenameSession = useCallback(
    async (sessionId: string, title: string) => {
      if (running || typeof api.wikiRenameChatSession !== 'function') return;
      try {
        await api.wikiRenameChatSession(project.id, sessionId, title);
      } catch (err) {
        message.error(cleanError(err));
      }
    },
    [message, project.id, running],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      if (running || sessions.length <= 1) return;
      try {
        await api.wikiDeleteChatSession(project.id, sessionId);
        setEditingMessageId(null);
      } catch (err) {
        message.error(cleanError(err));
      }
    },
    [message, project.id, running, sessions.length],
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
      if (
        document.querySelector(
          '.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, .ant-popover:not(.ant-popover-hidden)',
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
        message.warning('当前所选模型未配置 API Key，请先配置或切换其他已就绪的模型');
        onOpenSettings();
        return;
      }

      const sentProjectId = project.id;
      const truncateId = opts?.truncateFromMessageId ?? editingMessageId ?? undefined;
      const seq = ++sendSeqRef.current;

      const savedDraft = input;
      const savedAttachments = attachments;
      if (overrideText === undefined) {
        clearChatDraft();
      }
      setEditingMessageId(null);
      setSlashDismissed(false);
      setTruncatingFromId(truncateId ?? null);

      const effectivePrompt = finalPrompt || '请结合附件内容进行分析，并对照本项目资料给出结论。';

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
        await api.wikiChat({
          wikiId: sentProjectId,
          sessionId: activeSessionId,
          prompt: effectivePrompt,
          scope: DEFAULT_WIKI_CHAT_SCOPE,
          strictGrounding,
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
      const clean = rawText.trim();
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
          message.error('复制失败，请手动选中复制');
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

  const handleRegenerateFromAssistant = useCallback(
    (assistantMsgId: string) => {
      if (running) return;
      const idx = persistedMessages.findIndex((m) => m.id === assistantMsgId);
      const prevUser = idx > 0 ? persistedMessages[idx - 1] : undefined;
      if (prevUser && prevUser.role === 'user') {
        void handleSend(prevUser.text, {
          attachments: prevUser.attachments,
          truncateFromMessageId: prevUser.id,
        });
      }
    },
    [handleSend, persistedMessages, running],
  );

  const handleSaveToQaClick = useCallback(
    async (msg: WikiChatMessage) => {
      if (extractingQaId === msg.id) return;
      const sourceProjectId = project.id;
      setExtractingQaId(msg.id);
      try {
        const extracted = await api.wikiExtractQaFromChat(sourceProjectId, msg.id);
        if (!mountedRef.current || projectIdRef.current !== sourceProjectId) return;
        onOpenExtractQa(sourceProjectId, msg, extracted);
      } catch (err) {
        if (!mountedRef.current || projectIdRef.current !== sourceProjectId) return;
        message.warning(`智能提炼失败，已切换为手动编辑：${cleanError(err)}`);
        onOpenExtractQa(sourceProjectId, msg, null);
      } finally {
        if (mountedRef.current && projectIdRef.current === sourceProjectId) {
          setExtractingQaId((cur) => (cur === msg.id ? null : cur));
        }
      }
    },
    [extractingQaId, message, onOpenExtractQa, project.id],
  );

  const handleSaveToWikiClick = useCallback(
    (msg: WikiChatMessage) => {
      const idx = persistedMessages.findIndex((m) => m.id === msg.id);
      const prevUser = idx > 0 && persistedMessages[idx - 1]?.role === 'user' ? persistedMessages[idx - 1] : null;
      const rawTitle = prevUser ? prevUser.text.trim().slice(0, 26) : `${project.name} 对话结论`;
      onOpenSaveToWiki(`对话沉淀 · ${rawTitle}`, msg.text.trim());
    },
    [onOpenSaveToWiki, persistedMessages, project.name],
  );

  const handleImportAttachmentToRaw = useCallback(
    async (att: WikiChatAttachment) => {
      if (!att.path || importingAttKey) return;
      const sourceProjectId = project.id;
      setImportingAttKey(att.path);
      try {
        await api.wikiIngestPaths(sourceProjectId, [att.path]);
        if (mountedRef.current && projectIdRef.current === sourceProjectId) {
          setImportedAttPaths((prev) => ({ ...prev, [att.path!]: true }));
          message.success(`已将「${att.name}」导入本项目原始资料库`);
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
    [importingAttKey, message, project.id],
  );

  const hasContent = input.trim().length > 0 || attachments.length > 0;
  const multiTurnCount = persistedMessages.filter((m) => m.role === 'assistant' && m.text.trim()).length;
  const latestAssistantId = useMemo(() => {
    for (let i = renderedMessages.length - 1; i >= 0; i -= 1) {
      const m = renderedMessages[i];
      if (m.role === 'assistant') return m.id;
    }
    return null;
  }, [renderedMessages]);

  const activeLiveHeadline = useMemo(() => {
    if (!running) return '';
    const steps = liveTurn?.message.steps ?? [];
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i];
      if (s.kind === 'tool' && s.status === 'running') return s.label;
      if (s.kind === 'thinking' && !s.done) return '正在深度思考…';
    }
    return liveTurn?.message.text ? '正在组织回答…' : '正在查阅项目资料…';
  }, [liveTurn, running]);

  const activeSessionTitle =
    sessions.find((s) => s.id === activeSessionId)?.title ||
    (persistedMessages.length === 0 ? '新对话' : '当前对话');

  return (
    <section
      ref={stageRef}
      className={[
        'wk-chat-stage',
        copilotMode ? 'wk-chat-stage--copilot' : '',
        panelDragging ? 'is-drag' : '',
        resizing ? 'is-resizing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      aria-label="项目上下文 AI 对话"
      onDragEnter={(e) => {
        if (!running && e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          panelDragDepthRef.current += 1;
          if (!panelDragging) setPanelDragging(true);
        }
      }}
      onDragOver={(e) => {
        if (!running && e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          if (!panelDragging) setPanelDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        panelDragDepthRef.current = Math.max(0, panelDragDepthRef.current - 1);
        const next = e.relatedTarget as Node | null;
        if (panelDragDepthRef.current === 0 || !next || !e.currentTarget.contains(next)) {
          panelDragDepthRef.current = 0;
          setPanelDragging(false);
        }
      }}
      onDrop={(e) => void handleDrop(e)}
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
        onNewSession={() => void handleNewSession()}
        onSelectSession={(sessionId) => void handleSwitchSession(sessionId)}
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
                              <span className="wk-copilot-sess-opt__title">{s.title || '新对话'}</span>
                              {s.id === activeSessionId && <RiCheckLine size={13} />}
                            </span>
                          ),
                          onClick: () => void handleSwitchSession(s.id),
                        })),
                        ...(sessions.length > 0 ? [{ type: 'divider' as const }] : []),
                        {
                          key: '__manage__',
                          icon: <RiSideBarLine size={13.5} />,
                          label: '管理历史会话（重命名 / 删除）…',
                          onClick: () => handleToggleRail(),
                        },
                      ],
                    }}
                  >
                    <button
                      ref={railToggleBtnRef}
                      type="button"
                      className="wk-chat-head-btn wk-copilot-sess-btn"
                      aria-label={`切换历史会话（当前：${activeSessionTitle}）`}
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
                        ? '收起历史会话抽屉 (Esc)'
                        : canUseInlineRail
                          ? `展开历史会话栏（当前：${activeSessionTitle}）`
                          : `打开历史会话抽屉（当前：${activeSessionTitle}）`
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
                      aria-label={isRailOpen ? '收起历史会话' : '展开历史会话'}
                      onClick={handleToggleRail}
                    >
                      <RiSideBarLine size={13.5} aria-hidden="true" />
                      <span>历史会话</span>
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
                      ? '当前已是全新空白会话'
                      : '新建对话会话（保留历史记录，避免不同议题串味）'
                  }
                >
                  <button
                    type="button"
                    className="wk-chat-head-btn"
                    aria-label="新建对话"
                    disabled={running || persistedMessages.length === 0}
                    onClick={() => void handleNewSession()}
                  >
                    <RiChatNewLine size={14} aria-hidden="true" />
                    <span className="wk-chat-head-btn__label">新对话</span>
                  </button>
                </Tooltip>
                {copilotMode && onCollapseCopilot && (
                  <Tooltip placement="bottomRight" title="收起 AI 副驾 (⌘J)">
                    <button
                      type="button"
                      className="wk-icon-btn wk-drawer-close-btn"
                      aria-label="收起 AI 副驾"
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
          onScroll={(e) => {
            if (programmaticScrollRef.current) return;
            const el = e.currentTarget;
            const atBot = el.scrollHeight - el.scrollTop - el.clientHeight < 44;
            stickToBottomRef.current = atBot;
            setIsAtBottom(atBot);
          }}
        >
          <div className="wk-chat-stream-inner">
          {!hasSelectedEngineCreds && (
            <div className="wk-chat-key-warn">
              <RiKey2Line size={14} />
              <span>当前模型未配置 API Key，配置后或在左下角切换已就绪引擎即可对话。</span>
              <button type="button" onClick={onOpenSettings}>
                去配置
              </button>
            </div>
          )}

          {renderedMessages.length === 0 ? (
            <div className="studio-chat-welcome">
              <span className="studio-chat-welcome__icon" aria-hidden="true">
                {sessions.length > 1 ? <RiChatNewLine size={16} /> : <RiSparkling2Line size={16} />}
              </span>
              <strong>{sessions.length > 1 ? '已开启新对话' : '随时追问项目资料'}</strong>
              <p>
                已挂载「{project.name}」· {activePagesCount}/4 脉络、{project.rawSources.length} 资料、
                {project.qaItems.length} 真题
                {project.conflicts.length > 0 ? `、${project.conflicts.length} 冲突` : ''}
                。输入 / 呼出指令，或拖入 / ⌘V 粘贴文档与截图。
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
              const timeLabel = shouldShowTimeDivider(prev?.createdAt, msg.createdAt)
                ? formatMessageTimeDivider(msg.createdAt)
                : '';
              const isMsgStreaming = Boolean(msg.streaming || msg.runStatus === 'running');
              const isCopied = copiedMsgId === msg.id;

              return (
                <div key={msg.id} data-msg-id={msg.id} className="studio-msg-group">
                  {timeLabel && (
                    <div className="studio-time-divider" aria-label={`时间 ${timeLabel}`}>
                      <span>{timeLabel}</span>
                    </div>
                  )}

                  {msg.role === 'user' ? (
                    <div className="studio-msg studio-msg--user">
                      <div
                        className={`studio-user-bubble ${
                          editingMessageId === msg.id ? 'is-editing' : ''
                        }`}
                      >
                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="studio-user-bubble__attachments">
                            {msg.attachments.map((att) => {
                              const alreadyImported = Boolean(att.path && importedAttPaths[att.path]);
                              return (
                                <span
                                  key={att.id}
                                  className="studio-user-att-chip"
                                  title={att.name}
                                >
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
                                          ? '已导入项目原始资料库'
                                          : '一键导入本项目原始资料库并编译'
                                      }
                                    >
                                      <button
                                        type="button"
                                        className={`wk-chat-att-import ${alreadyImported ? 'is-done' : ''}`}
                                        disabled={alreadyImported || importingAttKey === att.path}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void handleImportAttachmentToRaw(att);
                                        }}
                                      >
                                        {alreadyImported ? (
                                          <RiCheckLine size={11} />
                                        ) : importingAttKey === att.path ? (
                                          <RiLoader4Line size={11} className="studio-spin" />
                                        ) : (
                                          <RiFolderAddLine size={11} />
                                        )}
                                        <span>{alreadyImported ? '已入库' : '入库'}</span>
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
                            onClick={() => handleCopyMessage(msg.id, msg.text)}
                          >
                            {isCopied ? <RiCheckLine size={12} /> : <RiFileCopyLine size={12} />}
                            <span>{isCopied ? '已复制' : '复制'}</span>
                          </button>
                          <button
                            type="button"
                            className="studio-msg-action-btn"
                            onClick={() => handleEditUserMessage(msg)}
                          >
                            <RiEditLine size={12} />
                            <span>修改</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    (() => {
                      const isLatestAssistant = msg.id === latestAssistantId;
                      const hasAnswerActions =
                        !isMsgStreaming && Boolean(msg.text.trim()) && msg.runStatus !== 'error';
                      return (
                        <div
                          className={`studio-msg studio-msg--assistant ${
                            isMsgStreaming ? 'is-streaming' : ''
                          } ${msg.runStatus === 'error' ? 'studio-msg--error' : ''}`}
                        >
                          <ProjectChatTurnCard
                            message={msg}
                            running={running}
                            projectPages={project.pages}
                            projectRawSources={project.rawSources}
                            onNavigateCitation={onNavigateCitation}
                            onRetry={() => handleRegenerateFromAssistant(msg.id)}
                            onRegenerate={() => handleRegenerateFromAssistant(msg.id)}
                          />

                          {(() => {
                            const cites = !isMsgStreaming && msg.citations?.length ? msg.citations : [];
                            const showActions = hasAnswerActions && !running;
                            if (cites.length === 0 && !showActions) return null;
                            const citesOpen = Boolean(expandedCitesByMsg[msg.id]);
                            const saveMenuKey = `save:${msg.id}`;
                            const pptMenuKey = `ppt:${msg.id}`;
                            const saveMenuOpen = openActionMenuKey === saveMenuKey;
                            const pptMenuOpen = openActionMenuKey === pptMenuKey;
                            return (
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
                                        className={`wk-chat-act wk-chat-cites-toggle ${citesOpen ? 'is-open' : ''}`}
                                        aria-expanded={citesOpen}
                                        onClick={() =>
                                          setExpandedCitesByMsg((prev) => ({
                                            ...prev,
                                            [msg.id]: !prev[msg.id],
                                          }))
                                        }
                                      >
                                        <RiBookOpenLine size={13} aria-hidden="true" />
                                        <span>{cites.length} 处来源</span>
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
                                          onClick={() => handleCopyMessage(msg.id, msg.text)}
                                        >
                                          {isCopied ? (
                                            <RiCheckLine size={13} aria-hidden="true" />
                                          ) : (
                                            <RiFileCopyLine size={13} aria-hidden="true" />
                                          )}
                                          <span>{isCopied ? '已复制' : '复制'}</span>
                                        </button>
                                        <button
                                          type="button"
                                          className="studio-msg-action-btn wk-chat-act"
                                          onClick={() => handleRegenerateFromAssistant(msg.id)}
                                        >
                                          <RiRefreshLine size={13} aria-hidden="true" />
                                          <span>重生成</span>
                                        </button>
                                      </>
                                    )}
                                  </div>

                                  {showActions && (
                                    <div className="wk-chat-msg-actions__group">
                                      <Dropdown
                                        trigger={['click']}
                                        placement="topRight"
                                        disabled={extractingQaId === msg.id}
                                        onOpenChange={(open) =>
                                          setOpenActionMenuKey((cur) =>
                                            open ? saveMenuKey : cur === saveMenuKey ? null : cur,
                                          )
                                        }
                                        menu={{
                                          items: [
                                            {
                                              key: 'qa',
                                              icon: msg.savedToQa ? (
                                                <RiCheckLine size={13} />
                                              ) : (
                                                <RiBookmarkLine size={13} />
                                              ),
                                              label: msg.savedToQa ? '已存为答辩真题（重新提炼）' : '存为答辩真题',
                                              onClick: () => void handleSaveToQaClick(msg),
                                            },
                                            {
                                              key: 'wiki',
                                              icon: <RiQuillPenLine size={13} />,
                                              label: '写入知识脉络',
                                              onClick: () => handleSaveToWikiClick(msg),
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
                                          disabled={extractingQaId === msg.id}
                                        >
                                          {extractingQaId === msg.id ? (
                                            <>
                                              <RiLoader4Line size={13} className="studio-spin" aria-hidden="true" />
                                              <span>提炼中…</span>
                                            </>
                                          ) : msg.savedToQa ? (
                                            <>
                                              <RiCheckLine size={13} aria-hidden="true" />
                                              <span>已沉淀</span>
                                              <RiArrowDownSLine
                                                size={12.5}
                                                className="wk-chat-act__chev"
                                                aria-hidden="true"
                                              />
                                            </>
                                          ) : (
                                            <>
                                              <RiBookmarkLine size={13} aria-hidden="true" />
                                              <span>沉淀</span>
                                              <RiArrowDownSLine
                                                size={12.5}
                                                className="wk-chat-act__chev"
                                                aria-hidden="true"
                                              />
                                            </>
                                          )}
                                        </button>
                                      </Dropdown>

                                      {multiTurnCount >= 2 && isLatestAssistant ? (
                                        <Dropdown
                                          trigger={['click']}
                                          placement="topRight"
                                          onOpenChange={(open) =>
                                            setOpenActionMenuKey((cur) =>
                                              open ? pptMenuKey : cur === pptMenuKey ? null : cur,
                                            )
                                          }
                                          menu={{
                                            items: [
                                              {
                                                key: 'single',
                                                icon: <RiSparkling2Line size={13} />,
                                                label: '仅用本条回答建 PPT',
                                                onClick: () =>
                                                  onCreatePptWithIdea(
                                                    `结合项目「${project.name}」的资料与以下讨论要点生成一份 PPT：\n\n${msg.text.trim()}`,
                                                  ),
                                              },
                                              {
                                                key: 'thread',
                                                icon: <RiFileTextLine size={13} />,
                                                label: '汇总整段对话建 PPT',
                                                onClick: () =>
                                                  onCreatePptWithIdea(
                                                    buildThreadPptPrompt(project.name, persistedMessages),
                                                  ),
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
                                            <span>建 PPT</span>
                                            <RiArrowDownSLine
                                              size={12.5}
                                              className="wk-chat-act__chev"
                                              aria-hidden="true"
                                            />
                                          </button>
                                        </Dropdown>
                                      ) : (
                                        <Tooltip title="基于本条回答内容生成 PPT">
                                          <button
                                            type="button"
                                            className="studio-msg-action-btn wk-chat-act wk-chat-act--accent"
                                            onClick={() =>
                                              onCreatePptWithIdea(
                                                `结合项目「${project.name}」的资料与以下讨论要点生成一份 PPT：\n\n${msg.text.trim()}`,
                                              )
                                            }
                                          >
                                            <RiSparkling2Line size={13} aria-hidden="true" />
                                            <span>建 PPT</span>
                                          </button>
                                        </Tooltip>
                                      )}
                                    </div>
                                  )}
                                </div>

                                {cites.length > 0 && citesOpen && (
                                  <ProjectCitationTray
                                    citations={cites}
                                    onNavigateCitation={onNavigateCitation}
                                  />
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      );
                    })()
                  )}
                </div>
              );
            })
          )}
          </div>
        </div>

        <TimelineMinimap messages={renderedMessages} streamRef={scrollRef} />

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
                  回到底部
                </span>
              </>
            ) : (
              <span className="studio-scroll-pill__cta">
                <RiArrowDownLine size={13} />
                回到底部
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
                  <span>正在中止当前生成，保留已输出内容…</span>
                </span>
              </div>
            )}

            {running && stopPhase === 'timedOut' && (
              <div className="studio-composer-banner" data-tone="warning" role="status">
                <span className="studio-composer-banner__label">
                  <RiErrorWarningLine size={12} />
                  <span>停止响应较慢，可再次点击「重试停止」…</span>
                </span>
              </div>
            )}

            {editingMessageId && !running && (
              <div className="studio-composer-banner" data-tone="attention">
                <span className="studio-composer-banner__label">
                  <RiEditLine size={12} />
                  <span>正在修改历史消息 · 发送后将从此处重新生成</span>
                </span>
                <button
                  type="button"
                  className="studio-composer-banner__dismiss"
                  onClick={() => {
                    setEditingMessageId(null);
                    clearChatDraft();
                  }}
                  aria-label="取消修改历史消息"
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
            isDragging ? 'is-dragging' : ''
          }`}
          onDragEnter={(e) => {
            if (!running && e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              e.stopPropagation();
              dragDepthRef.current += 1;
              setIsDragging(true);
            }
          }}
          onDragOver={(e) => {
            if (!running && e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onDragLeave={(e) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.stopPropagation();
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0) setIsDragging(false);
            }
          }}
          onDrop={(e) => void handleDrop(e)}
        >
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
              ariaLabel="项目上下文对话输入框"
              placeholder={
                running
                  ? '正在思考与检索项目资料（按 Esc 可随时停止）…'
                  : `基于「${project.name}」提问，输入 / 呼出指令，或粘贴/拖入文件截图…`
              }
              onChange={(val) => {
                setInput(val);
                setSlashDismissed(false);
              }}
              onRemoveAttachments={removeAttachments}
              onPaste={handlePaste}
              onKeyDown={(e) => {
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
              }}
            />
          </div>

          <div className="studio-composer-card__foot">
            <div className="studio-composer-card__tools">
              <Tooltip title="添加临时参考图片或文档（支持拖入或 ⌘V 粘贴截图，不污染项目资料库）">
                <button
                  type="button"
                  className="studio-composer-tool studio-composer-tool--icon"
                  disabled={running}
                  aria-label="添加图片或文件"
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
                <Tooltip
                  title={
                    strictGrounding
                      ? '当前口径：仅限项目资料（绝不外推，资料未提及直接说明；点击切至「资料+通识」）'
                      : '当前口径：资料优先 + 通识补充（允许结合行业通识补充建议；点击切至「仅限资料」）'
                  }
                >
                  <button
                    type="button"
                    className={`studio-composer-context studio-composer-scope-pill wk-chat-grounding-chip ${strictGrounding ? 'is-global' : ''}`}
                    aria-pressed={strictGrounding}
                    onClick={() => setStrictGrounding((v) => !v)}
                  >
                    <RiShieldCheckLine size={11.5} aria-hidden="true" />
                    <span>{strictGrounding ? '仅限资料' : '资料+通识'}</span>
                  </button>
                </Tooltip>
              )}
            </div>

            {running ? (
              <button
                type="button"
                className={`studio-stop-pill ${stopPhase === 'pending' ? 'is-pending' : ''}`}
                disabled={stopPhase === 'pending'}
                title={stopPhase === 'timedOut' ? '点击重试停止生成' : '按 Esc 停止生成'}
                onClick={() => void handleRequestStop()}
              >
                {stopPhase === 'pending' ? (
                  <>
                    <RiLoader4Line size={11} className="studio-spin" />
                    <span>停止中…</span>
                  </>
                ) : (
                  <>
                    <RiStopFill size={10} />
                    <span>{stopPhase === 'timedOut' ? '重试停止' : '停止'}</span>
                    <kbd className="studio-kbd studio-stop-pill__kbd">Esc</kbd>
                  </>
                )}
              </button>
            ) : stopPhase === 'landed' ? (
              <button
                type="button"
                className="studio-send-btn is-landed"
                disabled
                aria-label="已停止"
              >
                <RiCheckLine size={12} />
                <span>已停止</span>
              </button>
            ) : (
              <button
                type="button"
                className={`studio-send-btn ${hasContent ? 'is-ready' : ''}`}
                disabled={!hasContent}
                onClick={() => void handleSend()}
                aria-label="发送"
                title={hasContent ? '发送（Enter 发送，Shift+Enter 换行）' : undefined}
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
