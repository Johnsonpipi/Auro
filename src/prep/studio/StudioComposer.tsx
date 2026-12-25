import {
  RiArrowUpLine,
  RiAttachment2,
  RiCheckLine,
  RiCloseLine,
  RiEditLine,
  RiGlobalLine,
  RiLoader4Line,
  RiStopFill,
} from '@remixicon/react';
import { App as AntApp, Tooltip } from 'antd';
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import type {
  LlmProfileView,
  LlmSettingsView,
  StudioActiveStep,
  StudioAgentSettingsView,
  StudioChatChannel,
  StudioEditScope,
  StudioHubAttachment,
  StudioRefTarget,
} from '../../../electron/types';
import { api } from '../../api';
import { deleteSession, SESSION_KEYS, useSessionState } from '../statePersist';
import {
  InlineAttachmentEditor,
  type InlineAttachmentEditorHandle,
} from './InlineAttachmentEditor';
import {
  filterSlashCommands,
  SlashCommandMenu,
  type SlashCommandItem,
} from './SlashCommandMenu';
import { StudioModelPicker } from './StudioModelPicker';

const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;

interface StudioComposerDraft {
  text: string;
  attachments: StudioHubAttachment[];
}

const EMPTY_COMPOSER_DRAFT: StudioComposerDraft = { text: '', attachments: [] };

export interface StudioComposerHandle {
  fill(text: string, selectEllipsis?: boolean): void;
  focus(): void;
  addAttachments(items: StudioHubAttachment[]): void;
}

export interface StudioComposerProps {
  projectId?: string | null;
  draftScopePrefix?: string;
  chatChannel?: StudioChatChannel;
  running: boolean;
  runningInOtherChannel?: StudioChatChannel | null;
  otherChannelStatus?: string;
  onJumpToRunningChannel?(): void;
  canInterject?: boolean;
  stopPhase: 'idle' | 'pending' | 'timedOut' | 'landed';
  editingMessageId: string | null;
  refTarget: StudioRefTarget | null;
  hasSlides: boolean;
  slidesCount?: number;
  isTemplateProject?: boolean;
  activeStep?: StudioActiveStep;
  activeSlideIndex: number;
  editScope?: StudioEditScope;
  onToggleEditScope?: () => void;
  webSearch?: boolean;
  onToggleWebSearch?: () => void;
  hasPendingAsk?: boolean;
  hasMessages?: boolean;
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
  onOpenSettings?(): void;
  onDismissEditing(): void;
  onDismissRefTarget(): void;
  onClickRefTarget?(slideIndex: number): void;
  onRequestStop(): void;
  onSend(text: string, attachments?: StudioHubAttachment[]): Promise<boolean>;
  onInterject(text: string): Promise<boolean>;
  onSlashCommand?(commandId: string, argsText: string): Promise<boolean> | boolean;
  onClearParentDrag?(): void;
}

export const StudioComposer = memo(
  forwardRef<StudioComposerHandle, StudioComposerProps>(function StudioComposer(
    {
      projectId = null,
      draftScopePrefix,
      chatChannel,
      running,
      runningInOtherChannel = null,
      otherChannelStatus,
      onJumpToRunningChannel,
      canInterject = true,
      stopPhase,
      editingMessageId,
      refTarget,
      hasSlides,
      slidesCount = 0,
      isTemplateProject = false,
      activeStep = 'slides',
      activeSlideIndex,
      editScope = 'active-slide',
      onToggleEditScope,
      webSearch = false,
      onToggleWebSearch,
      hasPendingAsk = false,
      hasMessages = false,
      llmModel,
      llmSettings,
      llmProfiles,
      activeLlmProfileId,
      studioAgent,
      onOpenSettings,
      onDismissEditing,
      onDismissRefTarget,
      onClickRefTarget,
      onRequestStop,
      onSend,
      onInterject,
      onSlashCommand,
      onClearParentDrag,
    },
    ref,
  ) {
    const { message } = AntApp.useApp();
    const resolvedChannel: StudioChatChannel =
      chatChannel ?? (!isTemplateProject && activeStep === 'script' ? 'script' : 'deck');
    const isScriptStep = resolvedChannel === 'script';
    const otherChannelRunning = Boolean(
      running && runningInOtherChannel && runningInOtherChannel !== resolvedChannel,
    );
    const effectiveCanInterject = Boolean(canInterject && !otherChannelRunning);
    const draftKey = `${draftScopePrefix ?? SESSION_KEYS.studioComposerDraftPrefix}:${projectId || '__empty__'}:${resolvedChannel}`;
    const [draft, setDraft] = useSessionState<StudioComposerDraft>(draftKey, EMPTY_COMPOSER_DRAFT);
    const chatInput = draft.text;
    const attachments = draft.attachments;
    const setChatInput = useCallback(
      (next: string | ((prev: string) => string)) => {
        setDraft((cur) => {
          const val = typeof next === 'function' ? next(cur.text) : next;
          return val === cur.text ? cur : { ...cur, text: val };
        });
      },
      [setDraft],
    );
    const setAttachments = useCallback(
      (next: StudioHubAttachment[] | ((prev: StudioHubAttachment[]) => StudioHubAttachment[])) => {
        setDraft((cur) => {
          const val = typeof next === 'function' ? next(cur.attachments) : next;
          return val === cur.attachments ? cur : { ...cur, attachments: val };
        });
      },
      [setDraft],
    );
    const clearDraft = useCallback(() => {
      deleteSession(draftKey);
    }, [draftKey]);
    const [isDragging, setIsDragging] = useState(false);
    const [slashDismissed, setSlashDismissed] = useState(false);
    const [slashActiveIdx, setSlashActiveIdx] = useState(0);
    const [submitting, setSubmitting] = useState(false);
    const submittingRef = useRef(false);
    const [interjecting, setInterjecting] = useState(false);
    const interjectingRef = useRef(false);
    const mountedRef = useRef(true);
    const dragDepthRef = useRef(0);
    const editorRef = useRef<InlineAttachmentEditorHandle>(null);
    const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const isUltrathink = /\bultrathink\b/i.test(chatInput);
    const hasContent = chatInput.trim().length > 0 || attachments.length > 0;

    useEffect(() => {
      mountedRef.current = true;
      const resetDrag = () => {
        dragDepthRef.current = 0;
        setIsDragging(false);
      };
      window.addEventListener('drop', resetDrag, true);
      window.addEventListener('dragend', resetDrag, true);
      window.addEventListener('blur', resetDrag);
      return () => {
        mountedRef.current = false;
        window.removeEventListener('drop', resetDrag, true);
        window.removeEventListener('dragend', resetDrag, true);
        window.removeEventListener('blur', resetDrag);
        if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      };
    }, []);

    const slashCommands = useMemo<SlashCommandItem[]>(() => {
      const newSessionCmd: SlashCommandItem = {
        id: 'new',
        command: '/new',
        aliases: ['/新对话', '/新会话', '/clear'],
        description: isScriptStep
          ? '开启新的讲稿对话会话，清空上下文节省 Token'
          : '开启新对话会话，清空上下文节省 Token',
      };
      if (isScriptStep) {
        return [newSessionCmd];
      }
      if (isTemplateProject) {
        return [
          newSessionCmd,
          {
            id: 'publish',
            command: '/publish',
            aliases: ['/发布'],
            description: '发布或更新到模板库',
          },
          {
            id: 'check',
            command: '/check',
            aliases: ['/自检'],
            description: '1920×1080 版面自检',
          },
          {
            id: 'source',
            command: '/source',
            aliases: ['/追加文档'],
            description: '追加 PDF / HTML 设计文档',
          },
        ];
      }
      return [
        newSessionCmd,
        {
          id: 'template',
          command: '/template',
          aliases: ['/模板', '/tpl'],
          description: '提取 PDF / HTML 为 PPT 模板',
        },
      ];
    }, [isTemplateProject, isScriptStep]);

    const matchedSlashItems = useMemo(
      () =>
        running || slashDismissed || !onSlashCommand || attachments.length > 0
          ? []
          : filterSlashCommands(chatInput, slashCommands),
      [running, slashDismissed, onSlashCommand, attachments.length, chatInput, slashCommands],
    );
    const slashMenuOpen = matchedSlashItems.length > 0;

    useEffect(() => {
      setSlashActiveIdx(0);
    }, [matchedSlashItems.length, chatInput]);

    const focusComposer = useCallback((selectEllipsisIn?: string) => {
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      focusTimerRef.current = setTimeout(() => {
        focusTimerRef.current = null;
        editorRef.current?.focus({
          selectToken: selectEllipsisIn && selectEllipsisIn.includes('…') ? '…' : undefined,
        });
      }, 30);
    }, []);

    const appendAttachments = useCallback((incoming: StudioHubAttachment[]) => {
      if (incoming.length === 0) return;
      setAttachments((prev) => {
        const next = [...prev];
        for (const item of incoming) {
          if (item.filePath) {
            const existingIdx = next.findIndex((x) => x.filePath === item.filePath);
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
          const att: StudioHubAttachment = {
            id: `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
            kind: 'image',
            name: file.name || `粘贴图片.${ext}`,
            sizeBytes: file.size || undefined,
            dataUrl: reader.result,
          };
          setAttachments((prev) => [...prev, att]);
        };
        reader.onerror = () => {
          if (!mountedRef.current) return;
          message.error(`读取图片「${file.name || '粘贴图片'}」失败`);
        };
        reader.readAsDataURL(file);
      },
      [message],
    );

    useImperativeHandle(
      ref,
      () => ({
        fill(text: string, selectEllipsis = false) {
          setChatInput(text);
          focusComposer(selectEllipsis ? text : undefined);
        },
        focus() {
          focusComposer();
        },
        addAttachments(items: StudioHubAttachment[]) {
          if (items.length === 0) return;
          appendAttachments(items);
          focusComposer();
        },
      }),
      [focusComposer, appendAttachments],
    );

    const handlePickFiles = useCallback(async () => {
      if (running || submittingRef.current) return;
      try {
        const picked = await api.studioPickHubFiles('any');
        if (picked && picked.length > 0) {
          appendAttachments(picked);
          focusComposer();
        }
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      }
    }, [running, appendAttachments, focusComposer, message]);

    const handlePaste = useCallback(
      (e: ClipboardEvent<HTMLDivElement>) => {
        const items = Array.from(e.clipboardData?.items ?? []);
        const files = Array.from(e.clipboardData?.files ?? []);
        const hasFileOrImage = items.some((it) => it.kind === 'file') || files.length > 0;
        const plain = e.clipboardData?.getData('text/plain') ?? '';
        if (running) {
          if (hasFileOrImage && !plain) {
            e.preventDefault();
          }
          return;
        }
        let imageFiles = items
          .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
          .map((it) => it.getAsFile())
          .filter((f): f is File => Boolean(f));
        if (imageFiles.length === 0 && files.length > 0) {
          imageFiles = files.filter((f) => f.type.startsWith('image/'));
        }
        if (imageFiles.length === 0) {
          if (hasFileOrImage && !plain) {
            e.preventDefault();
          }
          return;
        }
        if (!plain) {
          e.preventDefault();
        }
        for (const file of imageFiles) {
          readImageFileToAttachments(file);
        }
      },
      [running, readImageFileToAttachments],
    );

    const handleDrop = useCallback(
      async (e: DragEvent<HTMLDivElement>) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.stopPropagation();
        dragDepthRef.current = 0;
        setIsDragging(false);
        onClearParentDrag?.();
        if (running || submittingRef.current) return;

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
              const inspected = await api.studioInspectHubPaths(validPaths);
              if (inspected && inspected.length > 0) {
                appendAttachments(inspected);
              }
            } catch (err) {
              message.error(err instanceof Error ? err.message : String(err));
            }
          }
        }
        for (const img of memoryImages) {
          readImageFileToAttachments(img);
        }
        focusComposer();
      },
      [running, appendAttachments, readImageFileToAttachments, focusComposer, message, onClearParentDrag],
    );

    const runSlashAction = useCallback(
      async (commandId: string, argsText = '') => {
        if (!onSlashCommand || submittingRef.current) return false;
        submittingRef.current = true;
        setSubmitting(true);
        clearDraft();
        setSlashDismissed(false);
        try {
          return await onSlashCommand(commandId, argsText);
        } finally {
          submittingRef.current = false;
          setSubmitting(false);
        }
      },
      [onSlashCommand, clearDraft],
    );

    const handleSelectSlash = useCallback(
      (item: SlashCommandItem) => {
        void runSlashAction(item.id, '');
      },
      [runSlashAction],
    );

    const handleSubmitSend = useCallback(async () => {
      const trimmed = chatInput.trim();
      const currentAttachments = attachments;
      if ((!trimmed && currentAttachments.length === 0) || running || stopPhase === 'landed' || submittingRef.current) {
        return;
      }

      // Dispatch explicit slash commands when no attachments are queued
      if (onSlashCommand && currentAttachments.length === 0 && trimmed.startsWith('/')) {
        const m = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
        if (m) {
          const token = `/${m[1].toLowerCase()}`;
          const rest = (m[2] || '').trim();
          const hit = slashCommands.find(
            (c) =>
              c.command.toLowerCase() === token ||
              c.aliases?.some((a) => a.toLowerCase() === token),
          );
          if (hit) {
            await runSlashAction(hit.id, rest);
            return;
          }
        }
      }

      submittingRef.current = true;
      setSubmitting(true);
      const savedDraft = chatInput;
      const savedAttachments = currentAttachments;
      clearDraft();
      try {
        const ok = await onSend(
          trimmed,
          savedAttachments.length > 0 ? savedAttachments : undefined,
        );
        if (!ok) {
          setDraft((cur) => ({
            text: cur.text ? cur.text : savedDraft,
            attachments: cur.attachments.length > 0 ? cur.attachments : savedAttachments,
          }));
        }
      } catch {
        setDraft((cur) => ({
          text: cur.text ? cur.text : savedDraft,
          attachments: cur.attachments.length > 0 ? cur.attachments : savedAttachments,
        }));
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }, [chatInput, attachments, running, stopPhase, onSlashCommand, slashCommands, runSlashAction, onSend, clearDraft, setDraft]);

    const handleSubmitInterject = useCallback(async () => {
      const trimmed = chatInput.trim();
      if (!trimmed || !running || !effectiveCanInterject || interjectingRef.current) return;
      interjectingRef.current = true;
      setInterjecting(true);
      const savedDraft = chatInput;
      setChatInput('');
      try {
        const ok = await onInterject(trimmed);
        if (!ok) {
          setChatInput((cur) => (cur ? cur : savedDraft));
        }
      } catch {
        setChatInput((cur) => (cur ? cur : savedDraft));
      } finally {
        interjectingRef.current = false;
        setInterjecting(false);
      }
    }, [chatInput, running, effectiveCanInterject, onInterject, setChatInput]);

    const slidePrefix = isTemplateProject ? 'L' : 'P';
    const slideUnit = isTemplateProject ? '版式' : '页';
    const activeSlideCode = `${slidePrefix}${String(activeSlideIndex + 1).padStart(2, '0')}`;
    const isGlobalScope = editScope === 'all-slides' && !refTarget;

    return (
      <div className="studio-composer">
        {/* Tucked-seam composer banner stack (status above attention) */}
        {((running && (stopPhase === 'pending' || stopPhase === 'timedOut')) ||
          otherChannelRunning ||
          (editingMessageId && !running) ||
          Boolean(refTarget)) && (
          <div className="studio-composer-banners">
            {running && (stopPhase === 'pending' || stopPhase === 'timedOut') && (
              <div className="studio-composer-banner" data-tone="warning" role="status">
                <span className="studio-composer-banner__label">
                  <RiLoader4Line size={12} className="studio-spin" />
                  <span>
                    {stopPhase === 'timedOut'
                      ? '停止请求超时，可再次点击停止或等待当前步骤收尾'
                      : '正在安全中止当前生成任务…'}
                  </span>
                </span>
              </div>
            )}

            {otherChannelRunning && (
              <div
                className="studio-composer-banner studio-composer-banner--other-channel"
                data-tone="attention"
                role="status"
              >
                <span className="studio-composer-banner__label">
                  <RiLoader4Line size={12} className="studio-spin" />
                  <span>
                    {runningInOtherChannel === 'deck' ? 'PPT 助手正在执行任务' : '讲稿助手正在执行任务'}
                    {otherChannelStatus ? ` · ${otherChannelStatus}` : '…'}
                  </span>
                </span>
                {onJumpToRunningChannel && (
                  <button
                    type="button"
                    className="studio-composer-banner__action"
                    onClick={onJumpToRunningChannel}
                  >
                    切回查看
                  </button>
                )}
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
                  onClick={onDismissEditing}
                  aria-label="取消修改历史消息"
                >
                  <RiCloseLine size={13} />
                </button>
              </div>
            )}

            {refTarget && (
              <div className="studio-composer-banner" data-tone="element">
                {onClickRefTarget ? (
                  <button
                    type="button"
                    className="studio-composer-banner__label studio-composer-banner__jump"
                    title={refTarget.snippet}
                    onClick={() => onClickRefTarget(refTarget.slideIndex)}
                  >
                    @{refTarget.label}
                  </button>
                ) : (
                  <span className="studio-composer-banner__label" title={refTarget.snippet}>
                    @{refTarget.label}
                  </span>
                )}
                <button
                  type="button"
                  className="studio-composer-banner__dismiss"
                  onClick={onDismissRefTarget}
                  aria-label="取消局部引用"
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
          } ${isUltrathink ? 'ultrathink-frame' : ''}`}
          onDragEnter={(e) => {
            if (!running && e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              e.stopPropagation();
              dragDepthRef.current += 1;
              setIsDragging(true);
              onClearParentDrag?.();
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
              value={chatInput}
              attachments={attachments}
              disabled={running ? interjecting : submitting}
              ariaLabel="AI 对话输入框"
              onChange={(val) => {
                setChatInput(val);
                setSlashDismissed(false);
              }}
              onRemoveAttachments={removeAttachments}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (slashMenuOpen && !e.nativeEvent.isComposing) {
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
                    const chosen = matchedSlashItems[Math.min(slashActiveIdx, matchedSlashItems.length - 1)];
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
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (running) {
                    e.preventDefault();
                    onRequestStop();
                    return;
                  }
                  if (editingMessageId) {
                    e.preventDefault();
                    onDismissEditing();
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (running) {
                    if (effectiveCanInterject) void handleSubmitInterject();
                  } else if (stopPhase !== 'landed') {
                    void handleSubmitSend();
                  }
                }
              }}
              placeholder={
                running
                  ? otherChannelRunning
                    ? runningInOtherChannel === 'deck'
                      ? 'PPT 助手正在执行任务，可先草拟讲稿要求或点上方切回查看…'
                      : '讲稿助手正在执行任务，可先草拟 PPT 要求或点上方切回查看…'
                    : effectiveCanInterject
                      ? '输入补充要求，回车直接插话…'
                      : isScriptStep
                        ? '当前正在执行讲稿任务，完成后可继续对话…'
                        : '当前正在执行画布任务，完成后可继续对话…'
                  : hasPendingAsk
                    ? '可直接在此回复上方的确认问题，或点击卡片选项…'
                    : refTarget
                      ? `告诉 AI 如何修改「${refTarget.label}」…`
                      : hasSlides
                        ? isScriptStep
                          ? isGlobalScope
                            ? `告诉 AI 如何修改全篇 ${slidesCount || ''} 页讲稿（如：统一口吻、压缩到 10 分钟）…`
                            : `告诉 AI 如何修改 ${activeSlideCode} 讲稿（点左下角胶囊可切至全篇）…`
                          : isGlobalScope
                            ? `正在对整套全部 ${slidesCount || ''} ${slideUnit}下达指令…`
                            : `仅调整 ${activeSlideCode}（点击左下角胶囊可切至整套）…`
                        : isTemplateProject
                          ? '输入微调意见，或直接粘贴/拖入参考图片与文档…'
                          : '输入汇报主题、听众与时长，或直接添加图片与参考文件…'
              }
            />
          </div>

          <div className="studio-composer-card__foot">
            <div className="studio-composer-card__tools">
              <Tooltip title="添加图片或文件（支持拖入或 ⌘V 粘贴图片）">
                <button
                  type="button"
                  className="studio-composer-tool studio-composer-tool--icon"
                  disabled={running || submitting}
                  aria-label="添加图片或文件"
                  onClick={() => void handlePickFiles()}
                >
                  <RiAttachment2 size={15} />
                </button>
              </Tooltip>

              <StudioModelPicker
                studioAgent={studioAgent}
                llmSettings={llmSettings}
                llmModel={llmModel}
                llmProfiles={llmProfiles}
                activeLlmProfileId={activeLlmProfileId}
                confirmCacheInvalidation={hasMessages}
                disabled={running}
                isUltrathink={isUltrathink}
                placement="topLeft"
                variant="composer"
                onOpenSettings={onOpenSettings}
              />

              {!running && onToggleWebSearch && (
                <Tooltip
                  title={
                    webSearch
                      ? '已开启联网搜索（CLI 原生联网 / 支持的 API 原生联网；点击关闭）'
                      : '开启后允许 CLI 或支持的 API 使用自带联网搜索核查最新公网数据'
                  }
                >
                  <button
                    type="button"
                    className={`studio-composer-web-btn ${webSearch ? 'is-active' : ''}`}
                    aria-pressed={webSearch}
                    onClick={onToggleWebSearch}
                  >
                    <RiGlobalLine size={12} aria-hidden="true" />
                    <span>联网</span>
                  </button>
                </Tooltip>
              )}

              {!running && hasSlides && !refTarget && (
                <Tooltip
                  title={
                    isScriptStep
                      ? isGlobalScope
                        ? `当前作用域：全篇全部 ${slidesCount} 页讲稿（点击切回仅改当前 ${activeSlideCode} 讲稿）`
                        : `当前作用域：仅改当前 ${activeSlideCode} 讲稿（点击切至全篇全部 ${slidesCount} 页讲稿）`
                      : isGlobalScope
                        ? `当前作用域：整套全部 ${slidesCount} ${slideUnit}（点击切回仅改当前 ${activeSlideCode}）`
                        : `当前作用域：仅改当前 ${activeSlideCode}（点击切至整套全部 ${slidesCount} ${slideUnit}）`
                  }
                >
                  <button
                    type="button"
                    className={`studio-composer-context studio-composer-scope-pill ${isGlobalScope ? 'is-global' : ''}`}
                    onClick={onToggleEditScope}
                    aria-pressed={isGlobalScope}
                  >
                    {isScriptStep
                      ? isGlobalScope
                        ? `全篇 ${slidesCount} 页讲稿`
                        : `仅 ${activeSlideCode} 讲稿`
                      : isGlobalScope
                        ? `整套 ${slidesCount} ${slideUnit}`
                        : `仅 ${activeSlideCode}`}
                  </button>
                </Tooltip>
              )}
            </div>

            {running ? (
              <div className="studio-interject-controls">
                {effectiveCanInterject && chatInput.trim().length > 0 && (
                  <button
                    type="button"
                    className="studio-interject-pill"
                    disabled={interjecting}
                    title="回车发送补充指令，不中断当前任务"
                    onClick={() => void handleSubmitInterject()}
                  >
                    <RiArrowUpLine size={13} />
                    <span>插话</span>
                  </button>
                )}
                {/* Stop button stays pinned at the right edge to prevent target jumping */}
                <button
                  type="button"
                  className={`studio-stop-pill ${stopPhase === 'pending' ? 'is-pending' : ''}`}
                  disabled={stopPhase === 'pending'}
                  title={stopPhase === 'timedOut' ? '点击重试停止生成' : '按 Esc 停止生成'}
                  onClick={onRequestStop}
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
                      {chatInput.trim().length === 0 && (
                        <kbd className="studio-kbd studio-stop-pill__kbd">Esc</kbd>
                      )}
                    </>
                  )}
                </button>
              </div>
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
                disabled={!hasContent || submitting}
                onClick={() => void handleSubmitSend()}
                aria-label="发送"
                title={hasContent ? '发送（Enter 发送，Shift+Enter 换行）' : undefined}
              >
                {submitting ? (
                  <RiLoader4Line size={14} className="studio-spin" />
                ) : (
                  <RiArrowUpLine size={15} />
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }),
);
