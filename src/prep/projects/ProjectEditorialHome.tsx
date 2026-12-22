import {
  RiAddLine,
  RiArrowDownSLine,
  RiArrowUpLine,
  RiArrowUpSLine,
  RiChat3Line,
  RiEditLine,
  RiErrorWarningLine,
  RiKey2Line,
  RiMicLine,
  RiQuestionAnswerLine,
  RiSlideshow2Line,
  RiUploadCloud2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectProposal } from '../../../electron/project-proposals';
import type {
  DeckSummary,
  MeetingListItem,
  WikiDetail,
  WikiSummary,
} from '../../../electron/types';
import { formatRelativeTime } from '../studio/StudioHub';
import { ProjectIcon } from './ProjectIcon';
import type { EditorialSheetTarget } from './ProjectMemoryRail';
import { ProposalCard } from './ProjectProposalsPane';

const INITIAL_VISIBLE_PROPOSALS = 4;

export interface ProjectEditorialHomeProps {
  project: WikiDetail;
  allProjects: WikiSummary[];
  proposals: ProjectProposal[];
  meetings: MeetingListItem[];
  activePagesCount: number;
  hasKey: boolean;
  studioHasKey: boolean;
  prepRunning: boolean;
  anyBusy: boolean;
  onEditMeta(): void;
  onOpenSettings(): void;
  onStartChatWithPrompt(prompt: string): Promise<boolean> | boolean;
  onOpenSession(sessionId: string): void;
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
  studioHasKey,
  prepRunning,
  anyBusy,
  onEditMeta,
  onOpenSettings,
  onStartChatWithPrompt,
  onOpenSession,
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
  const [chatDraft, setChatDraft] = useState('');
  const [startingChat, setStartingChat] = useState(false);
  const [showAllProposals, setShowAllProposals] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const submittingRef = useRef(false);
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;

  useEffect(() => {
    submittingRef.current = false;
    setStartingChat(false);
    setChatDraft('');
    setShowAllProposals(false);
  }, [project.id]);

  const pendingMemoryCount = useMemo(
    () => meetings.reduce((acc, m) => acc + (m.pendingMemoryCount || 0), 0),
    [meetings],
  );

  const sessions = useMemo(
    () => (project.chatSessions ?? []).filter((s) => s.messageCount > 0),
    [project.chatSessions],
  );

  const visibleProposals = useMemo(
    () => (showAllProposals ? proposals : proposals.slice(0, INITIAL_VISIBLE_PROPOSALS)),
    [proposals, showAllProposals],
  );

  const handleSubmitChat = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (submittingRef.current) return;
      const trimmed = chatDraft.trim();
      if (!trimmed) return;
      const submittedRaw = chatDraft;
      const submittedProjectId = project.id;
      submittingRef.current = true;
      setStartingChat(true);
      try {
        const ok = await onStartChatWithPrompt(trimmed);
        if (ok && projectIdRef.current === submittedProjectId) {
          setChatDraft((cur) => (cur === submittedRaw ? '' : cur));
        }
      } finally {
        if (projectIdRef.current === submittedProjectId) {
          submittingRef.current = false;
          setStartingChat(false);
        }
      }
    },
    [chatDraft, onStartChatWithPrompt, project.id],
  );

  const canSendChat = chatDraft.trim().length > 0 && !startingChat;

  return (
    <div className="wk-ed-home">
      <div className="wk-ed-home__inner">
        {/* Editorial Project Title & Quiet Description */}
        <header className="wk-ed-hero">
          <div className="wk-ed-hero__title-row">
            <span className="wk-ed-hero__icon" aria-hidden="true">
              <ProjectIcon icon={project.icon} size={16} />
            </span>
            <h1 className="wk-ed-hero__title">{project.name}</h1>
            <button
              type="button"
              className="wk-ed-hero__edit"
              title="编辑项目名称与简介"
              aria-label="编辑项目名称与简介"
              onClick={onEditMeta}
            >
              <RiEditLine size={13} />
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
              添加一句项目简介或汇报对象背景…
            </button>
          )}
        </header>

        {/* Centered Single-Purpose Project Inquiry Composer */}
        <section className="wk-ed-omni" aria-label="项目研判对话输入框">
          {!hasKey && (
            <div className="wk-ed-key-hint">
              <RiKey2Line size={13.5} aria-hidden="true" />
              <span>尚未配置模型 API Key，请先配置或切换已就绪的本地 CLI 引擎。</span>
              <button type="button" onClick={onOpenSettings}>
                去设置
              </button>
            </div>
          )}

          <form className="wk-ed-composer" onSubmit={handleSubmitChat}>
            <textarea
              ref={textareaRef}
              rows={2}
              className="wk-ed-composer__input"
              value={chatDraft}
              placeholder={`基于「${project.name}」的脉络、资料与真题提问，打磨开场口播或模拟评委追问…`}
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
                  title="查看当前挂载的项目知识脉络"
                  onClick={() => onOpenSheet({ section: 'wiki', slug: 'stance-and-redlines' })}
                >
                  <ProjectIcon icon={project.icon} size={12.5} />
                  <span>{project.name}</span>
                  <i>
                    {activePagesCount}/4 脉络 · {project.rawSources.length} 资料
                  </i>
                </button>
              </div>
              <button
                type="submit"
                className={`studio-send-btn ${canSendChat ? 'is-ready' : ''}`}
                disabled={!canSendChat}
                aria-label="发送提问"
                title="Enter 发送，Shift+Enter 换行"
              >
                <RiArrowUpLine size={15} />
              </button>
            </div>
          </form>

          {/* Whisper-Quiet Contextual Starter Pills */}
          <div className="wk-ed-starters">
            {project.conflicts.length > 0 && (
              <button
                type="button"
                className="wk-ed-starter wk-ed-starter--warn"
                onClick={() => onOpenSheet({ section: 'triage' })}
              >
                <RiErrorWarningLine size={12.5} aria-hidden="true" />
                <span>裁决 {project.conflicts.length} 处口径冲突</span>
              </button>
            )}
            {pendingMemoryCount > 0 && (
              <button
                type="button"
                className="wk-ed-starter"
                onClick={() => onOpenSheet({ section: 'triage' })}
              >
                <RiVoiceprintLine size={12.5} aria-hidden="true" />
                <span>确认 {pendingMemoryCount} 条会议记忆</span>
              </button>
            )}
            <button
              type="button"
              className="wk-ed-starter"
              disabled={startingChat}
              onClick={() =>
                void onStartChatWithPrompt(
                  `结合「${project.name}」的立场与核心数据，帮我提炼一段 30 秒开场定调口播。`,
                )
              }
            >
              <RiMicLine size={12.5} aria-hidden="true" />
              <span>提炼 30 秒定调口播</span>
            </button>
            <button
              type="button"
              className="wk-ed-starter"
              disabled={startingChat}
              onClick={() =>
                void onStartChatWithPrompt(
                  `请扮演挑剔的客户或评委，针对「${project.name}」最容易被挑战的薄弱点提出 2 个尖锐追问，并给出稳妥拆招话术。`,
                )
              }
            >
              <RiQuestionAnswerLine size={12.5} aria-hidden="true" />
              <span>模拟评委尖锐追问</span>
            </button>
            <button
              type="button"
              className="wk-ed-starter"
              onClick={() => onCreatePpt()}
            >
              <RiSlideshow2Line size={12.5} aria-hidden="true" />
              <span>前往制作 PPT</span>
            </button>
          </div>
        </section>

        {/* Project PPT Deliverables Showcase (Clean 2-Column Visual Shelf) */}
        <section className="wk-ed-sec">
          <div className="wk-ed-sec__head">
            <div className="wk-ed-sec__title">
              <h2>演示方案</h2>
              <span>{proposals.length}</span>
            </div>
            <div className="wk-ed-sec__acts">
              <button
                type="button"
                className="wk-ghost-btn"
                disabled={prepRunning}
                onClick={onImportDeck}
              >
                <RiUploadCloud2Line size={13} />
                <span>导入 .pptx / .pdf</span>
              </button>
              <button
                type="button"
                className="wk-btn wk-btn--sm wk-ed-new-ppt-btn"
                onClick={() => onCreatePpt()}
              >
                <RiAddLine size={13.5} />
                <span>新建 PPT</span>
              </button>
            </div>
          </div>

          {proposals.length === 0 ? (
            <div className="wk-ed-empty-decks">
              <span>当前项目暂无演示文稿，点击右上角「新建 PPT」直接基于本项目资料生成，或导入本地文稿。</span>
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
                      <span>收起部分方案</span>
                    </>
                  ) : (
                    <>
                      <RiArrowDownSLine size={14} />
                      <span>展开全部 {proposals.length} 份方案</span>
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
              <h2>近期研判对话</h2>
              <span>{sessions.length}</span>
            </div>
          </div>

          {sessions.length === 0 ? (
            <div className="wk-ed-empty-decks">
              <span>在上方输入框提问，即可开启围绕本项目的上下文研判对话。</span>
            </div>
          ) : (
            <div className="wk-ed-threads">
              {sessions.slice(0, 8).map((sess) => (
                <button
                  key={sess.id}
                  type="button"
                  className="wk-ed-thread-row"
                  onClick={() => onOpenSession(sess.id)}
                >
                  <span className="wk-ed-thread-row__ico" aria-hidden="true">
                    <RiChat3Line size={13.5} />
                  </span>
                  <span className="wk-ed-thread-row__title">{sess.title || '未命名对话'}</span>
                  <span className="wk-ed-thread-row__meta">
                    {sess.messageCount} 条消息 · {formatRelativeTime(sess.updatedAt)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
});
