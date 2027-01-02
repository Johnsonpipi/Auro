import { formatShortcutLabel } from '../../shared/platform';
import { countNoun, tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowUpLine,
  RiAttachment2,
  RiCheckLine,
  RiCloseLine,
  RiEditLine,
  RiGlobalLine,
  RiImage2Line,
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
} from 'react';
import { FileDropHint } from '../shared/FileDropHint';
import type {
  AssetSummary,
  DeckPlaybookCatalogItem,
  DeckPlaybookId,
  LlmProfileView,
  LlmSettingsView,
  StudioActiveStep,
  StudioAgentSettingsView,
  StudioAssetRef,
  StudioChatChannel,
  StudioEditScope,
  StudioHubAttachment,
  StudioRefTarget,
  StudioScriptModelSelection,
  WikiChatEffortLevel,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { useOptionalAssetLibraryContext } from '../assets/AssetLibraryContext';
import { assetToHubAttachment, assetToStudioRef } from '../assets/assetUrl';
import { LazyAssetPickerModal as AssetPickerModal } from './LazyAssetPickerModal';
import { useLazyAssetMention as useAssetMention } from './useLazyAssetMention';
import { deleteSession, SESSION_KEYS, useSessionState } from '../statePersist';
import {
  InlineAttachmentEditor,
  type InlineAttachmentEditorHandle,
} from './InlineAttachmentEditor';
import type { SlashCommandItem } from './SlashCommandMenu';
import { useDeckSlash } from './useDeckSlash';
import { resolveEffectiveChannelModel } from './channelModel';
import { StudioModelPicker, type ControlledModelValue } from './StudioModelPicker';

const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;

interface StudioComposerDraft {
  playbookId?: DeckPlaybookId | null;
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
  activeWikiId?: string | null;
  wikis?: WikiSummary[];
  /** Enable Asset Library picker button & `@` mention autocomplete (defaults to `!isScriptStep`). */
  enableAssetLibrary?: boolean;
  draftScopePrefix?: string;
  playbooks?: DeckPlaybookCatalogItem[];
  pinnedPlaybookId?: DeckPlaybookId;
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
  onSend(
    text: string,
    attachments?: StudioHubAttachment[],
    playbookId?: DeckPlaybookId | null,
    assetRefs?: StudioAssetRef[],
  ): Promise<boolean>;
  onInterject(text: string): Promise<boolean>;
  onSlashCommand?(commandId: string, argsText: string): Promise<boolean> | boolean;
  dragCount: number;
}

export const StudioComposer = memo(
  forwardRef<StudioComposerHandle, StudioComposerProps>(function StudioComposer(
    {
      projectId = null,
      activeWikiId = null,
      wikis,
      enableAssetLibrary,
      draftScopePrefix,
      playbooks,
      pinnedPlaybookId,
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
      dragCount,
    },
    ref,
  ) {
    useUiLocale();
    const { message } = AntApp.useApp();
    const resolvedChannel: StudioChatChannel =
      chatChannel ?? (!isTemplateProject && activeStep === 'script' ? 'script' : 'deck');
    const isScriptStep = resolvedChannel === 'script';
    const canUseAssetLibrary = enableAssetLibrary ?? !isScriptStep;
    const assetLib = useOptionalAssetLibraryContext();
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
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
    const [submitting, setSubmitting] = useState(false);
    const submittingRef = useRef(false);
    const [interjecting, setInterjecting] = useState(false);
    const interjectingRef = useRef(false);
    const mountedRef = useRef(true);
    const editorRef = useRef<InlineAttachmentEditorHandle>(null);
    const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const isUltrathink = /\bultrathink\b/i.test(chatInput);
    const hasContent = chatInput.trim().length > 0 || attachments.length > 0;

    // Independent model memory for the `script` channel: reads `studioAgent.scriptModel`
    // (smoothly deriving from the PPT deck model when unset) and persists changes ONLY to
    // `studioAgent.scriptModel` without ever mutating global PPT deck model settings.
    const scriptControlledValue = useMemo<ControlledModelValue | undefined>(() => {
      if (!isScriptStep) return undefined;
      const eff = resolveEffectiveChannelModel('script', {
        studioAgent,
        llmSettings,
        llmModel,
        llmProfiles,
        activeLlmProfileId,
      });
      return {
        engine: eff.engine,
        ...(eff.engine === 'builtin' && eff.profileId ? { profileId: eff.profileId } : {}),
        model: eff.model ?? '',
        thinkingEffort: eff.thinkingEffort ?? '',
      };
    }, [isScriptStep, studioAgent, llmSettings, llmModel, llmProfiles, activeLlmProfileId]);

    const handleScriptModelChange = useCallback(
      async (next: ControlledModelValue) => {
        const selection: StudioScriptModelSelection = {
          engine: next.engine,
          ...(next.engine === 'builtin' && next.profileId ? { profileId: next.profileId } : {}),
          ...(next.model?.trim() ? { model: next.model.trim() } : {}),
          ...(next.thinkingEffort
            ? { thinkingEffort: next.thinkingEffort as WikiChatEffortLevel }
            : {}),
        };
        try {
          await api.updateSettings({ studioAgent: { scriptModel: selection } });
          message.success(tr('已切换讲稿模型（与 PPT 页面模型分开记忆）'));
        } catch (err) {
          message.error(err instanceof Error ? err.message : String(err));
        }
      },
      [message],
    );

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      };
    }, []);

    const slashCommands = useMemo<SlashCommandItem[]>(() => {
      const newSessionCmd: SlashCommandItem = {
        id: 'new',
        command: '/new',
        aliases: ['/新对话', '/新会话', '/clear'],
        description: isScriptStep
          ? tr('开启新的讲稿对话会话，清空上下文节省 Token')
          : tr('开启新对话会话，清空上下文节省 Token'),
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
            description: tr('发布或更新到模板库'),
          },
          {
            id: 'check',
            command: '/check',
            aliases: ['/自检'],
            description: tr('1920×1080 版面自检'),
          },
          {
            id: 'source',
            command: '/source',
            aliases: ['/追加文档'],
            description: tr('追加 PDF / HTML 设计文档'),
          },
        ];
      }
      return [
        newSessionCmd,
        {
          id: 'template',
          command: '/template',
          aliases: ['/模板', '/tpl'],
          description: tr('提取 PDF / HTML 为 PPT 模板'),
        },
      ];
    }, [uiLocale(), isTemplateProject, isScriptStep]);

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
          if (item.assetId) {
            const existingIdx = next.findIndex((x) => x.assetId === item.assetId);
            if (existingIdx >= 0) {
              next[existingIdx] = item;
              continue;
            }
          } else if (item.filePath) {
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
    }, [setAttachments]);

    const attachedAssetIds = useMemo(
      () => attachments.map((a) => a.assetId).filter((id): id is string => Boolean(id)),
      [attachments],
    );

    const handleSelectAssetsFromPicker = useCallback(
      (picked: AssetSummary[]) => {
        setAttachments((prev) => {
          const pickedMap = new Map(picked.map((a) => [a.id, assetToHubAttachment(a)]));
          const next: StudioHubAttachment[] = [];
          const seenAssetIds = new Set<string>();
          for (const item of prev) {
            if (!item.assetId) {
              next.push(item);
            } else if (pickedMap.has(item.assetId)) {
              next.push(pickedMap.get(item.assetId)!);
              seenAssetIds.add(item.assetId);
            }
          }
          for (const [id, att] of pickedMap) {
            if (!seenAssetIds.has(id)) next.push(att);
          }
          return next;
        });
        focusComposer();
      },
      [setAttachments, focusComposer],
    );

    const removeAttachments = useCallback((ids: string[]) => {
      if (ids.length === 0) return;
      const drop = new Set(ids);
      setAttachments((prev) => prev.filter((item) => !drop.has(item.id)));
    }, []);

    const readImageFileToAttachments = useCallback(
      (file: File) => {
        if (file.size > MAX_PASTED_IMAGE_BYTES) {
          message.warning(tr('图片「{0}」超过 10MB 限制，请压缩后再添加', file.name || tr('粘贴图片')));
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
            name: file.name || tr('粘贴图片.{0}', ext),
            sizeBytes: file.size || undefined,
            dataUrl: reader.result,
          };
          setAttachments((prev) => [...prev, att]);
        };
        reader.onerror = () => {
          if (!mountedRef.current) return;
          message.error(tr('读取图片「{0}」失败', file.name || tr('粘贴图片')));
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
          if (submittingRef.current || items.length === 0) return;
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

    const runSlashAction = useCallback(
      async (commandId: string, argsText = '') => {
        if (!onSlashCommand || submittingRef.current) return false;
        submittingRef.current = true;
        setSubmitting(true);
        clearDraft();
        try {
          return await onSlashCommand(commandId, argsText);
        } finally {
          submittingRef.current = false;
          setSubmitting(false);
        }
      },
      [onSlashCommand, clearDraft],
    );

    const supportsPlaybooks = !isScriptStep && !isTemplateProject;
    const slash = useDeckSlash({
      editorRef, text: chatInput, disabled: running || submitting,
      actions: onSlashCommand && !attachments.length ? slashCommands : undefined,
      onAction: id => void runSlashAction(id),
      playbooks: supportsPlaybooks ? playbooks : undefined,
      selectedId: draft.playbookId === undefined ? pinnedPlaybookId : draft.playbookId,
      onSelect(id, text) {
        setDraft(cur => ({
          ...cur,
          text,
          playbookId: id === null ? (pinnedPlaybookId ? null : undefined) : id === pinnedPlaybookId ? undefined : id,
        }));
      },
    });

    const mention = useAssetMention({
      editorRef,
      text: chatInput,
      disabled: !canUseAssetLibrary || running || submitting || Boolean(slash.menu),
      activeWikiId,
      wikis,
      placement: 'top',
      onSelectAsset(_asset, nextText, attachment) {
        setDraft((cur) => {
          const exists = cur.attachments.some((a) => a.assetId === attachment.assetId);
          const nextAttachments = exists
            ? cur.attachments.map((a) => (a.assetId === attachment.assetId ? attachment : a))
            : [...cur.attachments, attachment];
          return { ...cur, text: nextText, attachments: nextAttachments };
        });
      },
    });

    const handleSubmitSend = async () => {
      const trimmed = chatInput.trim();
      const currentAttachments = attachments;
      if ((!trimmed && currentAttachments.length === 0) || running || stopPhase === 'landed' || submittingRef.current) {
        return;
      }

      if (slash.selectActive() || mention.selectActive()) return;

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
      const restoreDraft = () => setDraft(cur => ({
        playbookId: cur.playbookId === undefined ? draft.playbookId : cur.playbookId,
        text: cur.text || chatInput,
        attachments: cur.attachments.length ? cur.attachments : currentAttachments,
      }));
      const outboundPlaybookId = !supportsPlaybooks
        ? undefined
        : draft.playbookId === null
          ? pinnedPlaybookId
            ? null
            : undefined
          : draft.playbookId === pinnedPlaybookId
            ? undefined
            : draft.playbookId;
      const outboundAssetRefs: StudioAssetRef[] = [];
      const seenAssetRefIds = new Set<string>();
      for (const att of currentAttachments) {
        if (!att.assetId || seenAssetRefIds.has(att.assetId)) continue;
        seenAssetRefIds.add(att.assetId);
        const liveAsset = assetLib?.assetById.get(att.assetId);
        if (liveAsset) {
          outboundAssetRefs.push(assetToStudioRef(liveAsset));
        } else {
          outboundAssetRefs.push({
            assetId: att.assetId,
            name: att.name,
            kind: att.assetKind ?? 'product',
            scope: att.assetScope ?? 'global',
            wikiId: att.assetScope === 'project' ? activeWikiId : null,
          });
        }
      }
      clearDraft();
      try {
        const ok = await onSend(
          trimmed,
          currentAttachments.length > 0 ? currentAttachments : undefined,
          outboundPlaybookId,
          outboundAssetRefs.length > 0 ? outboundAssetRefs : undefined,
        );
        if (!ok) restoreDraft();
      } catch {
        restoreDraft();
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    };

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
    const slideUnit = countNoun(isTemplateProject ? '版式' : '页', slidesCount);
    const activeSlideCode = `${slidePrefix}${String(activeSlideIndex + 1).padStart(2, '0')}`;
    const isGlobalScope = editScope === 'all-slides' && !refTarget;
    const pageScopeLabel = isScriptStep ? tr('仅 {0} 讲稿', activeSlideCode) : tr('仅 {0}', activeSlideCode);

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
                      ? tr('停止请求超时，可再次点击停止或等待当前步骤收尾')
                      : tr('正在安全中止当前生成任务…')}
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
                    {runningInOtherChannel === 'deck' ? tr('PPT 助手正在执行任务') : tr('讲稿助手正在执行任务')}
                    {otherChannelStatus ? ` · ${otherChannelStatus}` : '…'}
                  </span>
                </span>
                {onJumpToRunningChannel && (
                  <button
                    type="button"
                    className="studio-composer-banner__action"
                    onClick={onJumpToRunningChannel}
                  >
                    {tr('切回查看')}
                  </button>
                )}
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
                  onClick={onDismissEditing}
                  aria-label={tr('取消修改历史消息')}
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
                  aria-label={tr('取消局部引用')}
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
          } ${isUltrathink ? 'ultrathink-frame' : ''}`}
        >
          <FileDropHint count={dragCount} label={tr('松开添加到对话')} />
          {slash.menu}
          {mention.menu}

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
              ariaLabel={tr('AI 对话输入框')}
              prefixToken={running || submitting ? null : slash.prefixToken}
              onRemovePrefixToken={slash.onRemovePrefixToken}
              onChange={(val, meta) => {
                if (canUseAssetLibrary) mention.onChange(val, meta);
                if (!slash.onChange(val, meta)) setChatInput(val);
              }}
              onRemoveAttachments={removeAttachments}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (slash.onKeyDown(e)) return;
                if (canUseAssetLibrary && mention.onKeyDown(e)) return;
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
                      ? tr('PPT 助手正在执行任务，可先草拟讲稿要求或点上方切回查看…')
                      : tr('讲稿助手正在执行任务，可先草拟 PPT 要求或点上方切回查看…')
                    : effectiveCanInterject
                      ? tr('输入补充要求，回车直接插话…')
                      : isScriptStep
                        ? tr('当前正在执行讲稿任务，完成后可继续对话…')
                        : tr('当前正在执行画布任务，完成后可继续对话…')
                  : hasPendingAsk
                    ? tr('可直接在此回复上方的确认问题，或点击卡片选项…')
                    : refTarget
                      ? tr('告诉 AI 如何修改「{0}」…', refTarget.label)
                      : hasSlides
                        ? isScriptStep
                          ? isGlobalScope
                            ? tr('告诉 AI 如何修改全篇 {0} 页讲稿（如：统一口吻、压缩到 10 分钟）…', slidesCount || '').replace(/ {2,}/g, ' ')
                            : tr('输入讲稿修改要求，点「{0}」可切至全篇…', pageScopeLabel)
                          : isGlobalScope
                            ? tr('正在对整套全部 {0} {1}下达指令…', slidesCount || '', slideUnit).replace(/ {2,}/g, ' ')
                            : isTemplateProject
                              ? tr('输入修改要求，点「{0}」可切至全部版式…', pageScopeLabel)
                              : tr('输入修改要求，点「{0}」可切至整套…', pageScopeLabel)
                        : isTemplateProject
                          ? tr('输入微调意见，或直接粘贴/拖入参考图片与文档…')
                          : slash.prefixToken ? tr('输入汇报主题、听众与时长…') : tr('输入 / 选择体裁，或描述汇报要求…')
              }
            />
          </div>

          <div className="studio-composer-card__foot">
            <div className="studio-composer-card__tools">
              <Tooltip title={tr('添加图片或文件（支持拖入或 {0} 粘贴图片）', formatShortcutLabel('⌘V'))}>
                <button
                  type="button"
                  className="studio-composer-tool studio-composer-tool--icon"
                  disabled={running || submitting}
                  aria-label={tr('添加图片或文件')}
                  onClick={() => void handlePickFiles()}
                >
                  <RiAttachment2 size={15} />
                </button>
              </Tooltip>

              {canUseAssetLibrary && (
                <Tooltip title={tr('从资源库选择素材（也可键入 @ 快捷提及）')}>
                  <button
                    type="button"
                    className={`studio-composer-tool studio-composer-tool--icon ${
                      attachedAssetIds.length > 0 ? 'is-has-assets' : ''
                    }`}
                    disabled={running || submitting}
                    aria-label={tr('从资源库选择素材')}
                    onClick={() => setAssetPickerOpen(true)}
                  >
                    <RiImage2Line size={15} />
                  </button>
                </Tooltip>
              )}

              <StudioModelPicker
                studioAgent={studioAgent}
                llmSettings={llmSettings}
                llmModel={llmModel}
                llmProfiles={llmProfiles}
                activeLlmProfileId={activeLlmProfileId}
                controlledValue={scriptControlledValue}
                onControlledChange={isScriptStep ? handleScriptModelChange : undefined}
                scopeLabel={isScriptStep ? tr('讲稿模型') : tr('PPT 页面模型')}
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
                      ? tr('已开启联网搜索（CLI 原生联网 / 支持的 API 原生联网；点击关闭）')
                      : tr('开启后允许 CLI 或支持的 API 使用自带联网搜索核查最新公网数据')
                  }
                >
                  <button
                    type="button"
                    className={`studio-composer-web-btn ${webSearch ? 'is-active' : ''}`}
                    aria-pressed={webSearch}
                    onClick={onToggleWebSearch}
                  >
                    <RiGlobalLine size={12} aria-hidden="true" />
                    <span>{tr('联网')}</span>
                  </button>
                </Tooltip>
              )}

              {!running && hasSlides && !refTarget && (
                <Tooltip
                  title={
                    isScriptStep
                      ? isGlobalScope
                        ? tr('当前作用域：全篇全部 {0} 页讲稿（点击切回仅改当前 {1} 讲稿）', slidesCount, activeSlideCode)
                        : tr('当前作用域：仅改当前 {0} 讲稿（点击切至全篇全部 {1} 页讲稿）', activeSlideCode, slidesCount)
                      : isGlobalScope
                        ? tr('当前作用域：整套全部 {0} {1}（点击切回仅改当前 {2}）', slidesCount, slideUnit, activeSlideCode)
                        : tr('当前作用域：仅改当前 {0}（点击切至整套全部 {1} {2}）', activeSlideCode, slidesCount, slideUnit)
                  }
                >
                  <button
                    type="button"
                    className={`studio-composer-context studio-composer-scope-pill ${isGlobalScope ? 'is-global' : ''}`}
                    onClick={onToggleEditScope}
                    aria-pressed={isGlobalScope}
                  >
                    {isGlobalScope
                      ? isScriptStep
                        ? tr('全篇 {0} 页讲稿', slidesCount)
                        : tr('整套 {0} {1}', slidesCount, slideUnit)
                      : pageScopeLabel}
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
                    title={tr('回车发送补充指令，不中断当前任务')}
                    onClick={() => void handleSubmitInterject()}
                  >
                    <RiArrowUpLine size={13} />
                    <span>{tr('插话')}</span>
                  </button>
                )}
                {/* Stop button stays pinned at the right edge to prevent target jumping */}
                <button
                  type="button"
                  className={`studio-stop-pill ${stopPhase === 'pending' ? 'is-pending' : ''}`}
                  disabled={stopPhase === 'pending'}
                  title={stopPhase === 'timedOut' ? tr('点击重试停止生成') : tr('按 Esc 停止生成')}
                  onClick={onRequestStop}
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
                aria-label={tr('已停止')}
              >
                <RiCheckLine size={12} />
                <span>{tr('已停止')}</span>
              </button>
            ) : (
              <button
                type="button"
                className={`studio-send-btn ${hasContent ? 'is-ready' : ''}`}
                disabled={!hasContent || submitting}
                onClick={() => void handleSubmitSend()}
                aria-label={tr('发送')}
                title={hasContent ? tr('发送（Enter 发送，Shift+Enter 换行）') : undefined}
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

        {canUseAssetLibrary && (
          <AssetPickerModal
            open={assetPickerOpen}
            mode="multi"
            title={tr('从资源库选择素材')}
            subtitle={tr('选中的素材将以 @ 芯片带入本轮对话')}
            wikis={wikis}
            activeWikiId={activeWikiId}
            initialSelectedIds={attachedAssetIds}
            onSelect={handleSelectAssetsFromPicker}
            onClose={() => setAssetPickerOpen(false)}
          />
        )}
      </div>
    );
  }),
);
