import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiArrowDownSLine,
  RiArrowRightUpLine,
  RiArrowUpLine,
  RiArrowUpSLine,
  RiChat3Line,
  RiCloseLine,
  RiEditLine,
  RiErrorWarningLine,
  RiExchangeLine,
  RiFilePpt2Line,
  RiGlobalLine,
  RiLoader4Line,
  RiMicLine,
  RiQuestionAnswerLine,
  RiRefreshLine,
  RiSlideshow2Line,
  RiStopFill,
  RiUploadCloud2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { App as AntApp, Tooltip } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectProposal } from '../../../electron/project-proposals';
import type {
  DeckSummary,
  FactImpactHit,
  FactImpactReport,
  FactImpactTarget,
  FactSurface,
  LlmProfileView,
  LlmSettingsView,
  MeetingListItem,
  StudioAgentEngine,
  StudioAgentSettingsView,
  WikiActiveChatTurn,
  WikiChatEffortLevel,
  WikiChatModelSelection,
  WikiChatScope,
  WikiDetail,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { ApiKeyBanner } from '../shared/ApiKeyNotice';
import { PERSIST_KEYS, readLru, writeLru } from '../statePersist';
import { formatRelativeTime } from '../studio/StudioHub';
import { StudioModelPicker, type ControlledModelValue } from '../studio/StudioModelPicker';
import { ProjectIcon } from './ProjectIcon';
import type { EditorialSheetTarget } from './ProjectMemoryRail';
import { ProposalCard } from './ProjectProposalsPane';

const INITIAL_VISIBLE_PROPOSALS = 4;
const DEFAULT_WIKI_CHAT_SCOPE: Required<WikiChatScope> = { wiki: true, raw: true, qa: true };

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

function formatImpactSurface(surface: FactSurface): string {
  if (surface === 'chart') return t('图表', 'Chart');
  if (surface === 'script') return t('讲稿', 'Script');
  return t('幻灯片', 'Slide');
}

function summarizeImpactSample(report: FactImpactReport): string {
  const updated = report.changes.find((c) => c.oldValue && c.newValue);
  if (updated) {
    const oldPart = updated.oldUnit && !updated.oldValue!.includes(updated.oldUnit)
      ? `${updated.oldValue}${updated.oldUnit}`
      : updated.oldValue!;
    const newPart = updated.newUnit && !updated.newValue!.includes(updated.newUnit)
      ? `${updated.newValue}${updated.newUnit}`
      : updated.newValue!;
    return `${updated.label} ${oldPart} → ${newPart}`;
  }
  const firstHit = report.impactedTargets[0]?.hits[0];
  if (firstHit && firstHit.oldValue && firstHit.newValue) {
    return `${firstHit.factLabel} ${firstHit.oldValue} → ${firstHit.newValue}`;
  }
  if (report.changes[0]?.label) {
    return report.changes[0].label;
  }
  return '';
}

interface HomeGroundingPref {
  scope: Required<WikiChatScope>;
  strictGrounding: boolean;
  webSearch?: boolean;
}

function isHomeGroundingPref(v: unknown): v is HomeGroundingPref {
  if (typeof v !== 'object' || v === null) return false;
  const obj = v as Record<string, unknown>;
  if (typeof obj.strictGrounding !== 'boolean') return false;
  if (obj.webSearch !== undefined && typeof obj.webSearch !== 'boolean') return false;
  if (typeof obj.scope !== 'object' || obj.scope === null) return false;
  const sc = obj.scope as Record<string, unknown>;
  return typeof sc.wiki === 'boolean' && typeof sc.raw === 'boolean' && typeof sc.qa === 'boolean';
}

export interface ProjectEditorialHomeProps {
  project: WikiDetail;
  allProjects: WikiSummary[];
  proposals: ProjectProposal[];
  meetings: MeetingListItem[];
  activePagesCount: number;
  hasKey: boolean;
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
  studioHasKey: boolean;
  prepRunning: boolean;
  anyBusy: boolean;
  activeChatTurn?: WikiActiveChatTurn | null;
  impactReport?: FactImpactReport | null;
  impactExpanded?: boolean;
  dismissingImpact?: boolean;
  refreshingImpact?: boolean;
  onImpactExpandedChange?(expanded: boolean): void;
  onDismissImpact?(): void;
  onRefreshImpact?(): void;
  onFixImpactHit?(target: FactImpactTarget, hit: FactImpactHit): void;
  onEditMeta(): void;
  onOpenSettings(): void;
  onStartChatWithPrompt(prompt: string): Promise<boolean> | boolean;
  onOpenSession(sessionId: string): void;
  onResumeRunningChat?(): void;
  onOpenSheet(target: EditorialSheetTarget): void;
  onCreatePpt(initialPrompt?: string): void;
  onImportDeck(): void;
  onOpenStudio(studioId: string): void;
  onOpenDeck(deckId: string): void;
  onStartDeckShow(sourcePath: string): void;
  onDeleteDeck(deck: DeckSummary): void;
  onStartedStudio(studioId: string): void;
  onRefreshLists(): void;
}

export const ProjectEditorialHome = memo(function ProjectEditorialHome({
  project,
  allProjects,
  proposals,
  meetings,
  activePagesCount,
  hasKey,
  llmModel,
  llmSettings,
  llmProfiles,
  activeLlmProfileId,
  studioAgent,
  studioHasKey,
  prepRunning,
  anyBusy,
  activeChatTurn = null,
  impactReport = null,
  impactExpanded = false,
  dismissingImpact = false,
  refreshingImpact = false,
  onImpactExpandedChange,
  onDismissImpact,
  onRefreshImpact,
  onFixImpactHit,
  onEditMeta,
  onOpenSettings,
  onStartChatWithPrompt,
  onOpenSession,
  onResumeRunningChat,
  onOpenSheet,
  onCreatePpt,
  onImportDeck,
  onOpenStudio,
  onOpenDeck,
  onStartDeckShow,
  onDeleteDeck,
  onStartedStudio,
  onRefreshLists,
}: ProjectEditorialHomeProps) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const [chatDraft, setChatDraft] = useState('');
  const [startingChat, setStartingChat] = useState(false);
  const [stoppingChat, setStoppingChat] = useState(false);
  const [showAllProposals, setShowAllProposals] = useState(false);
  const [localModelSelection, setLocalModelSelection] = useState<WikiChatModelSelection | null>(
    project.chatModelSelection ?? null,
  );
  const [webSearch, setWebSearch] = useState<boolean>(() => {
    const saved = readLru<HomeGroundingPref>(PERSIST_KEYS.wikiChatGrounding, project.id, isHomeGroundingPref);
    return Boolean(saved?.webSearch && !saved.strictGrounding);
  });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const stoppingChatRef = useRef(false);
  const pendingModelSaveRef = useRef<Promise<unknown> | null>(null);
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;

  const chatRunning = Boolean(
    activeChatTurn &&
      activeChatTurn.wikiId === project.id &&
      (activeChatTurn.status === 'running' ||
        activeChatTurn.message?.streaming ||
        activeChatTurn.message?.runStatus === 'running'),
  );
  const chatRunningRef = useRef(chatRunning);
  chatRunningRef.current = chatRunning;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submittingRef.current = false;
      stoppingChatRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!chatRunning) {
      stoppingChatRef.current = false;
      setStoppingChat(false);
    }
  }, [chatRunning]);

  useEffect(() => {
    submittingRef.current = false;
    stoppingChatRef.current = false;
    setStartingChat(false);
    setStoppingChat(false);
    setChatDraft('');
    setShowAllProposals(false);
    const saved = readLru<HomeGroundingPref>(PERSIST_KEYS.wikiChatGrounding, project.id, isHomeGroundingPref);
    setWebSearch(Boolean(saved?.webSearch && !saved.strictGrounding));
  }, [project.id]);

  const handleToggleWebSearch = useCallback(() => {
    setWebSearch((prev) => {
      const next = !prev;
      const existing = readLru<HomeGroundingPref>(
        PERSIST_KEYS.wikiChatGrounding,
        projectIdRef.current,
        isHomeGroundingPref,
      );
      writeLru<HomeGroundingPref>(PERSIST_KEYS.wikiChatGrounding, projectIdRef.current, {
        scope: existing?.scope ?? DEFAULT_WIKI_CHAT_SCOPE,
        strictGrounding: next ? false : (existing?.strictGrounding ?? false),
        webSearch: next,
      });
      return next;
    });
  }, []);

  useEffect(() => {
    setLocalModelSelection(project.chatModelSelection ?? null);
  }, [project.id, project.chatModelSelection]);

  const allowedEngines = useMemo<StudioAgentEngine[]>(() => {
    const list: StudioAgentEngine[] = ['builtin'];
    if (studioAgent?.codexDetected) list.push('codex-cli');
    if (studioAgent?.claudeDetected) list.push('claude-cli');
    if (studioAgent?.agyDetected) list.push('antigravity-cli');
    if (localModelSelection?.engine && !list.includes(localModelSelection.engine)) {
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
      const savePromise = api.wikiSetChatModel(targetProjectId, normalized).catch((err) => {
        if (mountedRef.current && projectIdRef.current === targetProjectId) {
          setLocalModelSelection(fallbackSelection);
          const msg = err instanceof Error ? err.message : String(err);
          message.error(msg.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, ''));
        }
      });
      pendingModelSaveRef.current = savePromise;
      void savePromise.finally(() => {
        if (pendingModelSaveRef.current === savePromise) {
          pendingModelSaveRef.current = null;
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

  const handleStopRunningChat = useCallback(async () => {
    if (!chatRunningRef.current || stoppingChatRef.current) return;
    const targetProjectId = projectIdRef.current;
    stoppingChatRef.current = true;
    setStoppingChat(true);
    try {
      await api.wikiStopChat(targetProjectId);
    } catch (err) {
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        stoppingChatRef.current = false;
        setStoppingChat(false);
        const msg = err instanceof Error ? err.message : String(err);
        message.error(msg.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, ''));
      }
    }
  }, [message]);

  const startChatWithLatestModel = useCallback(
    async (prompt: string): Promise<boolean> => {
      if (submittingRef.current) return false;
      if (chatRunningRef.current) {
        message.info(tr('当前项目有正在进行的研判对话，请先查看或停止后再发起新提问'));
        return false;
      }
      const submittedProjectId = projectIdRef.current;
      submittingRef.current = true;
      setStartingChat(true);
      try {
        if (pendingModelSaveRef.current) {
          await pendingModelSaveRef.current;
        }
        if (!mountedRef.current || projectIdRef.current !== submittedProjectId) {
          return false;
        }
        if (chatRunningRef.current) {
          message.info(tr('当前项目有正在进行的研判对话，请先查看或停止后再发起新提问'));
          return false;
        }
        return await onStartChatWithPrompt(prompt);
      } finally {
        if (projectIdRef.current === submittedProjectId) {
          submittingRef.current = false;
          if (mountedRef.current) {
            setStartingChat(false);
          }
        }
      }
    },
    [message, onStartChatWithPrompt],
  );

  const pendingMemoryCount = useMemo(
    () => meetings.reduce((acc, m) => acc + (m.pendingMemoryCount || 0), 0),
    [meetings],
  );

  const sessions = useMemo(
    () => (project.chatSessions ?? []).filter((s) => s.messageCount > 0),
    [project.chatSessions],
  );

  const runningSessionTitle = useMemo(() => {
    if (!chatRunning || !activeChatTurn?.sessionId) return '';
    return (project.chatSessions ?? []).find((s) => s.id === activeChatTurn.sessionId)?.title ?? '';
  }, [activeChatTurn?.sessionId, chatRunning, project.chatSessions]);

  const visibleProposals = useMemo(
    () => (showAllProposals ? proposals : proposals.slice(0, INITIAL_VISIBLE_PROPOSALS)),
    [proposals, showAllProposals],
  );

  const handleSubmitChat = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (submittingRef.current) return;
      if (chatRunningRef.current) {
        message.info(tr('当前项目有正在进行的研判对话，请先查看或停止后再发起新提问'));
        return;
      }
      const trimmed = chatDraft.trim();
      if (!trimmed) return;
      const submittedRaw = chatDraft;
      const submittedProjectId = project.id;
      submittingRef.current = true;
      setStartingChat(true);
      try {
        if (pendingModelSaveRef.current) {
          await pendingModelSaveRef.current;
        }
        if (!mountedRef.current || projectIdRef.current !== submittedProjectId) {
          return;
        }
        if (chatRunningRef.current) {
          message.info(tr('当前项目有正在进行的研判对话，请先查看或停止后再发起新提问'));
          return;
        }
        const ok = await onStartChatWithPrompt(trimmed);
        if (ok && projectIdRef.current === submittedProjectId) {
          if (mountedRef.current) {
            setChatDraft((cur) => (cur === submittedRaw ? '' : cur));
          }
        }
      } finally {
        if (projectIdRef.current === submittedProjectId) {
          submittingRef.current = false;
          if (mountedRef.current) {
            setStartingChat(false);
          }
        }
      }
    },
    [chatDraft, message, onStartChatWithPrompt, project.id],
  );

  const canSendChat = chatDraft.trim().length > 0 && !startingChat && !chatRunning;
  const hasImpactAlert = Boolean(impactReport && impactReport.impactedTargets.length > 0);
  const impactSample = useMemo(
    () => (impactReport && impactReport.impactedTargets.length > 0 ? summarizeImpactSample(impactReport) : ''),
    [impactReport],
  );

  return (
    <div className="wk-ed-home">
      <div className="wk-ed-home__inner">
        {/* Editorial Project Title & Quiet Description */}
        <header className="wk-ed-hero">
          <div className="wk-ed-hero__title-row">
            <span className="wk-ed-hero__icon" aria-hidden="true">
              <ProjectIcon icon={project.icon} size={18} />
            </span>
            <h1 className="wk-ed-hero__title">{project.name}</h1>
            <button
              type="button"
              className="wk-ed-hero__edit"
              title={tr('编辑项目名称与简介')}
              aria-label={tr('编辑项目名称与简介')}
              onClick={onEditMeta}
            >
              <RiEditLine size={14} />
            </button>
          </div>
          {project.description?.trim() ? (
            <p className="wk-ed-hero__desc">{project.description.trim()}</p>
          ) : (
            <button
              type="button"
              className="wk-ed-hero__desc-add"
              onClick={onEditMeta}
            >
              {tr('添加一句项目简介或汇报对象背景…')}
            </button>
          )}
        </header>

        {/* Knowledge Change-Impact Alert Banner */}
        {hasImpactAlert && impactReport && (
          <section
            className={`wk-impact-card ${impactExpanded ? 'is-expanded' : ''}`}
            aria-label={t('知识口径变更影响提醒', 'Knowledge change impact alert')}
          >
            <div className="wk-impact-card__head">
              <button
                type="button"
                className="wk-impact-card__toggle"
                aria-expanded={impactExpanded}
                onClick={() => onImpactExpandedChange?.(!impactExpanded)}
              >
                <span className="wk-impact-card__ico" aria-hidden="true">
                  <RiExchangeLine size={14} />
                </span>
                <span className="wk-impact-card__summary">
                  {impactSample
                    ? t(
                        `知识口径已更新（如：${impactSample}），影响到 ${impactReport.impactedTargets.length} 份文稿共 ${impactReport.summary.totalHits} 处页面/讲稿`,
                        `Knowledge updated (e.g. ${impactSample}), affecting ${impactReport.summary.totalHits} spot${impactReport.summary.totalHits === 1 ? '' : 's'} across ${impactReport.impactedTargets.length} deck${impactReport.impactedTargets.length === 1 ? '' : 's'}`,
                      )
                    : t(
                        `知识口径已更新，影响到 ${impactReport.impactedTargets.length} 份文稿共 ${impactReport.summary.totalHits} 处页面/讲稿`,
                        `Knowledge updated, affecting ${impactReport.summary.totalHits} spot${impactReport.summary.totalHits === 1 ? '' : 's'} across ${impactReport.impactedTargets.length} deck${impactReport.impactedTargets.length === 1 ? '' : 's'}`,
                      )}
                </span>
                <span className="wk-impact-card__chev" aria-hidden="true">
                  {impactExpanded ? <RiArrowUpSLine size={15} /> : <RiArrowDownSLine size={15} />}
                </span>
              </button>

              <div className="wk-impact-card__head-acts">
                {onRefreshImpact && (
                  <Tooltip title={t('重新检测影响范围', 'Re-scan impacted decks')}>
                    <button
                      type="button"
                      className="wk-impact-card__icon-btn"
                      aria-label={t('重新检测影响范围', 'Re-scan impacted decks')}
                      disabled={refreshingImpact || dismissingImpact}
                      onClick={onRefreshImpact}
                    >
                      <RiRefreshLine size={13} className={refreshingImpact ? 'spin' : undefined} />
                    </button>
                  </Tooltip>
                )}
                <button
                  type="button"
                  className="wk-impact-card__btn"
                  onClick={() => onImpactExpandedChange?.(!impactExpanded)}
                >
                  {impactExpanded ? t('收起', 'Hide') : t('查看明细', 'Details')}
                </button>
                {onDismissImpact && (
                  <button
                    type="button"
                    className="wk-impact-card__dismiss"
                    disabled={dismissingImpact}
                    onClick={onDismissImpact}
                  >
                    <RiCloseLine size={12.5} aria-hidden="true" />
                    <span>{t('已处理 / 忽略', 'Dismiss')}</span>
                  </button>
                )}
              </div>
            </div>

            {impactExpanded && (
              <div className="wk-impact-card__body">
                {impactReport.impactedTargets.map((target) => (
                  <div key={`${target.targetKind}:${target.targetId}`} className="wk-impact-target">
                    <div className="wk-impact-target__head">
                      <span className="wk-impact-target__ico" aria-hidden="true">
                        {target.targetKind === 'studio' ? (
                          <RiSlideshow2Line size={13.5} />
                        ) : (
                          <RiFilePpt2Line size={13.5} />
                        )}
                      </span>
                      <strong className="wk-impact-target__title" title={target.targetTitle}>
                        {target.targetTitle}
                      </strong>
                      <span className="wk-impact-target__kind">
                        {target.targetKind === 'studio'
                          ? t('PPT 创作坊', 'Studio')
                          : t('本地文稿', 'Deck')}
                      </span>
                      <span className="wk-impact-target__cnt">
                        {t(`${target.hits.length} 处`, `${target.hits.length} hit${target.hits.length === 1 ? '' : 's'}`)}
                      </span>
                    </div>

                    <div className="wk-impact-hits">
                      {target.hits.map((hit, idx) => (
                        <div
                          key={`${target.targetId}:${hit.changeId}:${hit.slideIndex}:${hit.surface}:${idx}`}
                          className="wk-impact-hit"
                        >
                          <div className="wk-impact-hit__main">
                            <div className="wk-impact-hit__meta">
                              <span className="wk-impact-slide-pill">P{hit.slideIndex}</span>
                              <span className="wk-impact-surface-pill">
                                {formatImpactSurface(hit.surface)}
                              </span>
                              <span className="wk-impact-fact">{hit.factLabel}</span>
                              {(hit.oldValue || hit.newValue) && (
                                <span className="wk-impact-delta">
                                  {hit.oldValue || '—'} → {hit.newValue || '—'}
                                </span>
                              )}
                            </div>
                            {hit.matchedExcerpt && (
                              <p className="wk-impact-hit__excerpt" title={hit.matchedExcerpt}>
                                {hit.matchedExcerpt}
                              </p>
                            )}
                          </div>
                          {onFixImpactHit && (
                            <button
                              type="button"
                              className="wk-impact-fix-btn"
                              onClick={() => onFixImpactHit(target, hit)}
                            >
                              <span>{t('去修改', 'Fix')}</span>
                              <RiArrowRightUpLine size={12} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Centered Single-Purpose Project Inquiry Composer */}
        <section className="wk-ed-omni" aria-label={tr('项目研判对话输入框')}>
          {chatRunning && (
            <div className="wk-ed-running-hint" role="status">
              <RiLoader4Line size={13.5} className="spin" aria-hidden="true" />
              <span className="wk-ed-running-hint__text">
                {runningSessionTitle
                  ? tr('「{0}」正在生成中，发起新提问前请先查看或停止', runningSessionTitle)
                  : tr('当前项目有一轮研判对话正在生成中，发起新提问前请先查看或停止')}
              </span>
              <div className="wk-ed-running-hint__acts">
                <button
                  type="button"
                  className="wk-ed-running-hint__view"
                  onClick={() => {
                    if (onResumeRunningChat) {
                      onResumeRunningChat();
                    } else if (activeChatTurn?.sessionId) {
                      onOpenSession(activeChatTurn.sessionId);
                    }
                  }}
                >
                  {tr('查看对话')}
                </button>
                <button
                  type="button"
                  className="wk-ed-running-hint__stop"
                  disabled={stoppingChat}
                  onClick={() => void handleStopRunningChat()}
                >
                  <RiStopFill size={10} aria-hidden="true" />
                  <span>{stoppingChat ? tr('停止中…') : tr('停止')}</span>
                </button>
              </div>
            </div>
          )}

          {!hasSelectedEngineCreds && (
            <ApiKeyBanner
              layout="inline"
              title={tr('当前模型未配置 API Key')}
              description={tr('前往配置或在右下角切换已就绪引擎即可对话')}
              actionLabel={tr('去配置')}
              onAction={onOpenSettings}
            />
          )}

          <form className="wk-ed-composer" onSubmit={handleSubmitChat}>
            <textarea
              ref={textareaRef}
              rows={2}
              className="wk-ed-composer__input"
              value={chatDraft}
              placeholder={tr('基于「{0}」的脉络、资料与真题提问，打磨开场口播或模拟评委追问…', project.name)}
              onChange={(e) => setChatDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmitChat();
                }
              }}
            />
            <div className="wk-ed-composer__foot">
              <div className="wk-ed-composer__meta">
                <button
                  type="button"
                  className="wk-ed-composer__ctx"
                  title={tr('查看当前挂载的项目知识脉络')}
                  onClick={() => onOpenSheet({ section: 'wiki', slug: 'stance-and-redlines' })}
                >
                  <ProjectIcon icon={project.icon} size={12.5} />
                  <span>{project.name}</span>
                  <i>
                    {tr('{0}/4 脉络 · {1} 资料', activePagesCount, project.rawSources.length)}
                  </i>
                </button>
                <Tooltip
                  title={
                    webSearch
                      ? tr('已开启联网搜索（CLI 原生联网 / 支持的 API 原生联网；仍优先项目资料，点击关闭）')
                      : tr('开启后允许 CLI 或支持的 API 使用自带联网搜索核查最新公网动态与竞品信息')
                  }
                >
                  <button
                    type="button"
                    className={`wk-ed-composer__web ${webSearch ? 'is-active' : ''}`}
                    aria-pressed={webSearch}
                    disabled={startingChat}
                    onClick={handleToggleWebSearch}
                  >
                    <RiGlobalLine size={12.5} aria-hidden="true" />
                    <span>{tr('联网')}</span>
                  </button>
                </Tooltip>
              </div>
              <div className="wk-ed-composer__actions">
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
                  confirmCacheInvalidation={false}
                  disabled={startingChat}
                  isUltrathink={/\bultrathink\b/i.test(chatDraft)}
                  placement="topRight"
                  variant="hub"
                  onOpenSettings={onOpenSettings}
                />
                <button
                  type="submit"
                  className="wk-ed-send"
                  disabled={!canSendChat}
                  aria-label={tr('发送提问')}
                  title={tr('Enter 发送，Shift+Enter 换行')}
                >
                  <RiArrowUpLine size={15} />
                </button>
              </div>
            </div>
          </form>

          {/* Whisper-Quiet Contextual Starter Pills (1:1 parity with StudioHub starters) */}
          <div className={`wk-ed-starters ${chatDraft.trim().length > 0 ? 'is-dimmed' : ''}`}>
            {project.conflicts.length > 0 && (
              <button
                type="button"
                className="wk-ed-starter wk-ed-starter--warn"
                onClick={() => onOpenSheet({ section: 'triage' })}
              >
                <RiErrorWarningLine size={12.5} aria-hidden="true" />
                <span>{tr('裁决 {0} 处口径冲突', project.conflicts.length)}</span>
              </button>
            )}
            {pendingMemoryCount > 0 && (
              <button
                type="button"
                className="wk-ed-starter"
                onClick={() => onOpenSheet({ section: 'triage' })}
              >
                <RiVoiceprintLine size={12.5} aria-hidden="true" />
                <span>{tr('确认 {0} 条会议记忆', pendingMemoryCount)}</span>
              </button>
            )}
            <button
              type="button"
              className="wk-ed-starter"
              disabled={startingChat || chatRunning}
              onClick={() =>
                void startChatWithLatestModel(
                  tr('结合「{0}」的立场与核心数据，帮我提炼一段 30 秒开场定调口播。', project.name),
                )
              }
            >
              <RiMicLine size={12.5} aria-hidden="true" />
              <span>{tr('提炼 30 秒定调口播')}</span>
            </button>
            <button
              type="button"
              className="wk-ed-starter"
              disabled={startingChat || chatRunning}
              onClick={() =>
                void startChatWithLatestModel(
                  tr('请扮演挑剔的客户或评委，针对「{0}」最容易被挑战的薄弱点提出 2 个尖锐追问，并给出稳妥拆招话术。', project.name),
                )
              }
            >
              <RiQuestionAnswerLine size={12.5} aria-hidden="true" />
              <span>{tr('模拟评委尖锐追问')}</span>
            </button>
            <button
              type="button"
              className="wk-ed-starter"
              onClick={() => onCreatePpt()}
            >
              <RiSlideshow2Line size={12.5} aria-hidden="true" />
              <span>{tr('前往制作 PPT')}</span>
            </button>
          </div>
        </section>

        {/* Project PPT Deliverables Showcase (Clean 2-Column Visual Shelf) */}
        <section className="wk-ed-sec">
          <div className="wk-ed-sec__head">
            <div className="wk-ed-sec__title">
              <h2>{tr('演示方案')}</h2>
              <span>{proposals.length}</span>
            </div>
            <div className="wk-ed-sec__acts">
              <button
                type="button"
                className="wk-ghost-btn"
                disabled={prepRunning}
                onClick={onImportDeck}
              >
                <RiUploadCloud2Line size={14} />
                <span>{tr('导入 .pptx / .pdf')}</span>
              </button>
              <button
                type="button"
                className="wk-btn wk-btn--sm wk-ed-new-ppt-btn"
                onClick={() => onCreatePpt()}
              >
                <RiAddLine size={14} />
                <span>{tr('新建 PPT')}</span>
              </button>
            </div>
          </div>

          {proposals.length === 0 ? (
            <div className="wk-ed-empty-decks">
              <span>{tr('当前项目暂无演示文稿，点击右上角「新建 PPT」直接基于本项目资料生成，或导入本地文稿。')}</span>
            </div>
          ) : (
            <>
              <div className="wk-prop-grid wk-prop-grid--editorial">
                {visibleProposals.map((prop) => (
                  <ProposalCard
                    key={prop.key}
                    proposal={prop}
                    projects={allProjects}
                    projectBadge={null}
                    busy={anyBusy}
                    studioHasKey={studioHasKey}
                    currentProjectId={project.id}
                    onOpenStudio={onOpenStudio}
                    onOpenDeck={onOpenDeck}
                    onStartDeckShow={onStartDeckShow}
                    onDeleteDeck={onDeleteDeck}
                    onStartedStudio={onStartedStudio}
                    onRefresh={onRefreshLists}
                  />
                ))}
              </div>
              {proposals.length > INITIAL_VISIBLE_PROPOSALS && (
                <button
                  type="button"
                  className="wk-ed-expand-btn"
                  onClick={() => setShowAllProposals((v) => !v)}
                >
                  {showAllProposals ? (
                    <>
                      <RiArrowUpSLine size={14} />
                      <span>{tr('收起部分方案')}</span>
                    </>
                  ) : (
                    <>
                      <RiArrowDownSLine size={14} />
                      <span>{tr('展开全部 {0} 份方案', proposals.length)}</span>
                    </>
                  )}
                </button>
              )}
            </>
          )}
        </section>

        {/* Recent Conversations Flat List (Claude-Projects Aesthetic) */}
        <section className="wk-ed-sec">
          <div className="wk-ed-sec__head">
            <div className="wk-ed-sec__title">
              <h2>{tr('近期研判对话')}</h2>
              <span>{sessions.length}</span>
            </div>
          </div>

          {sessions.length === 0 ? (
            <div className="wk-ed-empty-decks">
              <span>{tr('在上方输入框提问，即可开启围绕本项目的上下文研判对话。')}</span>
            </div>
          ) : (
            <div className="wk-ed-threads">
              {sessions.slice(0, 8).map((sess) => {
                const isRunningHere = chatRunning && activeChatTurn?.sessionId === sess.id;
                return (
                  <button
                    key={sess.id}
                    type="button"
                    className={`wk-ed-thread-row ${isRunningHere ? 'is-running' : ''}`}
                    onClick={() => {
                      if (isRunningHere && onResumeRunningChat) {
                        onResumeRunningChat();
                      } else {
                        onOpenSession(sess.id);
                      }
                    }}
                  >
                    <span className="wk-ed-thread-row__ico" aria-hidden="true">
                      {isRunningHere ? (
                        <RiLoader4Line size={13.5} className="spin" />
                      ) : (
                        <RiChat3Line size={13.5} />
                      )}
                    </span>
                    <span className="wk-ed-thread-row__title">{sess.title || tr('未命名对话')}</span>
                    <span className="wk-ed-thread-row__meta">
                      {isRunningHere
                        ? tr('生成中… · 点击查看')
                        : tr('{0} 条消息 · {1}', sess.messageCount, formatRelativeTime(sess.updatedAt))}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
});
