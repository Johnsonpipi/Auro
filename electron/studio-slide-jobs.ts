import { tr } from './i18n';
import { sourceChanged } from './studio-charts/snapshot';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentToolCall, AgentToolResultItem } from './llm-agent';
import { buildGeneratingSlideSection } from './ppt-styles';
import { slideTextHash } from './studio-store';
import type { StudioAgentHost, StudioAgentRunParams } from './studio-agent';
import type { StudioOutline, StudioOutlineSlide, StudioProject, StudioSlide, StudioSlideJob } from './types';

const RETRYABLE_PAGE_ERROR = /timeout|timed out|超时|ECONNRESET|EAI_AGAIN|temporarily unavailable|\b50[234]\b/i;

export const suspendSlideJob = Symbol('suspend-slide-job');

function outlineHash(outline: StudioOutline): string {
  return createHash('sha256').update(JSON.stringify(outline)).digest('hex');
}

export function slideOutlineSpecHash(styleId: string, spec: StudioOutlineSlide, playbookId?: string): string {
  const payload: Record<string, unknown> = {
    styleId,
    layoutId: spec.layoutId,
    chapter: spec.chapter,
    title: spec.title,
    conclusion: spec.conclusion,
    pointsMarkdown: spec.pointsMarkdown,
    visualBrief: spec.visualBrief,
    ...(spec.screenshot ? { screenshot: spec.screenshot } : {}),
    speakerIntent: spec.speakerIntent,
  };
  if (playbookId && playbookId !== 'solution-pitch') {
    payload.playbookId = playbookId;
  }
  if (spec.archetype && spec.archetype !== 'auto') {
    payload.archetype = spec.archetype;
  }
  if (spec.chromeMode && spec.chromeMode !== 'standard') {
    payload.chromeMode = spec.chromeMode;
  }
  if (spec.assetRefs && spec.assetRefs.length > 0) {
    payload.assetRefs = spec.assetRefs;
  }
  return createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 16);
}

// An ACP job can have inserted its placeholders before the generation worker starts.
export function previousSlide(project: StudioProject, slide: StudioSlide): StudioSlide {
  const revision = slide.status === 'generating' && project.revisions[slide.id]?.at(-1);
  if (!revision) return { ...slide };
  return { ...slide, ...revision.chartMeta, status: 'done', layoutId: revision.layoutId,
    sectionHtml: revision.sectionHtml, composition: revision.composition, showcase: revision.showcase };
}

export function isSlideUpToDateDone(
  slide: StudioSlide | undefined,
  styleId: string,
  spec: StudioOutlineSlide,
  brief: StudioProject['brief'],
  playbookId?: string,
): boolean {
  if (!slide || slide.status !== 'done' || slide.error || sourceChanged(slide, brief)) return false;
  if (slide.outlineSpecHash) {
    return slide.outlineSpecHash === slideOutlineSpecHash(styleId, spec, playbookId);
  }
  // Legacy slides generated before `outlineSpecHash` existed: match visible outline fields.
  return (
    slide.layoutId === spec.layoutId &&
    slide.chapter === spec.chapter &&
    slide.title === spec.title &&
    slide.conclusion === spec.conclusion
  );
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Immediately reconciles `project.slides` into `outline.slides` order and places shimmering
 * `status: 'generating'` placeholders directly at every target slide's exact insertion position,
 * while preserving every non-target existing slide intact. Flushes canvas + rail + focus right away
 * so mid-deck insertions appear in place with zero wait.
 */
export async function syncInPlaceGeneratingSlides(
  project: StudioProject,
  targetIds: string[],
  host: Partial<Pick<StudioAgentHost, 'writeDeckAndSyncCanvas' | 'emitStateChanged' | 'focusSlide' | 'pushRevision'>>,
): Promise<{ changed: boolean; firstTargetIndex: number }> {
  const outline = project.outline;
  if (!outline || outline.slides.length === 0 || targetIds.length === 0) {
    return { changed: false, firstTargetIndex: 0 };
  }
  const targetIdSet = new Set(targetIds);
  const prevById = new Map(project.slides.map((s) => [s.id, s] as const));
  const expectedSpecs = outline.slides.filter((spec) => targetIdSet.has(spec.id) || prevById.has(spec.id));
  const needsSync =
    project.slides.length !== expectedSpecs.length ||
    expectedSpecs.some((spec, i) => project.slides[i]?.id !== spec.id) ||
    expectedSpecs.some((spec) => targetIdSet.has(spec.id) && prevById.get(spec.id)?.status !== 'generating');

  const firstTargetIndex = Math.max(
    0,
    expectedSpecs.findIndex((spec) => targetIdSet.has(spec.id)),
  );
  if (!needsSync) {
    return { changed: false, firstTargetIndex };
  }

  project.phase = 'generating';
  const nextSlides: StudioSlide[] = [];
  for (const spec of outline.slides) {
    const prev = prevById.get(spec.id);
    const shouldGen = targetIdSet.has(spec.id);
    if (!shouldGen && !prev) {
      // Do not materialize unconfirmed historical pending outline slides into project.slides.
      continue;
    }
    if (!shouldGen && prev) {
      nextSlides.push(prev);
      continue;
    }
    if (prev && prev.status === 'done' && prev.sectionHtml.trim()) {
      if (typeof host.pushRevision === 'function') {
        host.pushRevision(prev, tr('重生成前自动快照'));
      }
    }
    const preservedCardsHtmlHash =
      prev?.cardsHtmlHash ??
      (prev?.cards && prev.status === 'done' && prev.sectionHtml.trim()
        ? slideTextHash(prev.sectionHtml)
        : undefined);
    nextSlides.push({
      ...(prev ?? {}),
      ...(prev?.composition ? { composition: undefined } : {}),
      id: spec.id,
      layoutId: spec.layoutId,
      chapter: spec.chapter,
      title: spec.title,
      conclusion: spec.conclusion,
      skip: spec.skip,
      status: 'generating',
      error: undefined,
      ...(preservedCardsHtmlHash ? { cardsHtmlHash: preservedCardsHtmlHash } : {}),
      sectionHtml: buildGeneratingSlideSection(outline.styleId, nextSlides.length, expectedSpecs.length, spec, {
        brandName: outline.brandName,
        projectName: outline.projectName,
      }),
      budgetSec: prev?.budgetSec || spec.budgetSec || 60,
    });
  }
  project.slides = nextSlides;

  if (typeof host.writeDeckAndSyncCanvas === 'function') {
    await host.writeDeckAndSyncCanvas('reload');
  }
  if (typeof host.emitStateChanged === 'function') {
    await host.emitStateChanged();
  }
  if (typeof host.focusSlide === 'function') {
    host.focusSlide(firstTargetIndex);
  }
  return { changed: true, firstTargetIndex };
}

export type BatchScopeValidator = (
  targetSlideNumbers: number[],
  opts: {
    omittedSlideNumbers: boolean;
    confirmFullRebuild: boolean;
    hasMissingOrStale: boolean;
  },
) => string | null;

// The service owns the AbortSignal and project lock for the entire run. HTTP only
// submits work. The driver joins it before releasing that lock or starting QA.
export class StudioSlideJobs {
  private worker?: Promise<void>;
  private plannerIdleResolved = false;
  private plannerIdleWaiters: Array<() => void> = [];
  job?: StudioSlideJob;

  constructor(
    private readonly params: StudioAgentRunParams,
    private readonly generate: (call: AgentToolCall, params: StudioAgentRunParams) => Promise<AgentToolResultItem>,
    private readonly validateBatchScope?: BatchScopeValidator,
    private readonly onWorkerSettled?: () => void,
  ) {}

  get pendingCompletion(): boolean {
    return !!this.worker;
  }

  /** Signal that the ACP planner turn has yielded/exited so deferred Slide 1 generation can start immediately. */
  notifyPlannerIdle(): void {
    this.plannerIdleResolved = true;
    const waiters = this.plannerIdleWaiters.splice(0);
    for (const fn of waiters) fn();
  }

  private waitForPlannerIdle(maxMs: number, signal: AbortSignal): Promise<void> {
    if (maxMs <= 0 || this.plannerIdleResolved || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        const idx = this.plannerIdleWaiters.indexOf(finish);
        if (idx >= 0) this.plannerIdleWaiters.splice(idx, 1);
        resolve();
      };
      this.plannerIdleWaiters.push(finish);
      const timer = setTimeout(finish, maxMs);
      timer.unref?.();
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  async accept(call: AgentToolCall): Promise<AgentToolResultItem> {
    const { host } = this.params;
    const { project } = host;
    const outline = project.outline;
    const respond = (output: Record<string, unknown>) => ({ callId: call.id, name: call.name, output });
    if (!outline?.slides.length) return respond({ ok: false, error: tr('请先确认大纲') });

    const raw = call.args.slideNumbers;
    if (raw !== undefined && (!Array.isArray(raw) || raw.some(
      n => !Number.isInteger(n) || n < 1 || n > outline.slides.length,
    ))) return respond({ ok: false, error: tr('页码超出大纲范围') });

    const selected: number[] = Array.isArray(raw) ? raw : [];
    const confirmFullRebuild = Boolean(call.args.confirmFullRebuild);
    const requested = new Set(selected.map(n => outline.slides[n - 1].id));
    const hash = outlineHash(outline);
    const sameOutline = this.job?.outlineHash === hash;
    const slideById = new Map(project.slides.map((s) => [s.id, s]));
    const upToDateDoneIds = new Set(
      outline.slides
        .filter((spec) => isSlideUpToDateDone(slideById.get(spec.id), outline.styleId, spec, project.brief, outline.playbookId))
        .map((spec) => spec.id),
    );
    const hasMissingOrStale = outline.slides.some((s) => !upToDateDoneIds.has(s.id));
    const incrementalAllowedIds =
      this.params.incrementalSlideNumbers && this.params.incrementalSlideNumbers.length > 0
        ? new Set(
            this.params.incrementalSlideNumbers
              .map((n) => outline.slides[Math.round(Number(n)) - 1]?.id)
              .filter((id): id is string => Boolean(id)),
          )
        : null;
    const rawTargetIds = outline.slides
      .filter((s) => (requested.size ? requested.has(s.id) : !hasMissingOrStale || !upToDateDoneIds.has(s.id)))
      .map((s) => s.id);
    const targetIds = incrementalAllowedIds
      ? (() => {
          const intersected = rawTargetIds.filter((id) => incrementalAllowedIds.has(id));
          if (intersected.length > 0) return intersected;
          return outline.slides.filter((s) => incrementalAllowedIds.has(s.id)).map((s) => s.id);
        })()
      : rawTargetIds;
    const sameScope = Boolean(this.job && targetIds.length > 0 && targetIds.every((id) => this.job!.targetIds.includes(id)));
    const exactSameScope = Boolean(
      this.job &&
        targetIds.length > 0 &&
        targetIds.length === this.job.targetIds.length &&
        targetIds.every((id) => this.job!.targetIds.includes(id)),
    );
    const allTargetsAlreadyHealthy = targetIds.every(id => upToDateDoneIds.has(id) && slideById.get(id)?.sectionHtml.trim());
    const isActiveGenerating = Boolean(this.worker || this.job?.phase === 'generating');
    const isReusablePostJob =
      !isActiveGenerating &&
      sameOutline &&
      exactSameScope &&
      requested.size === 0 &&
      (this.job?.phase === 'checking' || this.job?.phase === 'done') &&
      allTargetsAlreadyHealthy &&
      !confirmFullRebuild;
    if (this.job && (isActiveGenerating || isReusablePostJob)) {
      const reuseMatched = isActiveGenerating ? sameScope : exactSameScope;
      return respond({
        ok: reuseMatched,
        jobId: this.job.id,
        status: this.job.phase,
        instruction: reuseMatched ? '同一任务已经受理，请结束本轮，应用会回传结果。' : '当前任务占用画布，请等待结果后调整范围。',
      });
    }
    const targetSlideNumbers = targetIds
      .map((id) => outline.slides.findIndex((s) => s.id === id) + 1)
      .filter((n) => n >= 1);
    const scopeError = this.validateBatchScope?.(targetSlideNumbers, {
      omittedSlideNumbers: requested.size === 0,
      confirmFullRebuild,
      hasMissingOrStale,
    });
    if (scopeError) {
      return respond({ ok: false, error: scopeError });
    }
    if (!this.validateBatchScope && requested.size === 0 && !hasMissingOrStale && this.params.mode === 'chat' && !confirmFullRebuild) {
      return respond({
        ok: false,
        error: `当前全部 ${outline.slides.length} 页已完成且无变更；若需局部精修请用 read_slide + edit_slide，若确需整套重做请传 confirmFullRebuild: true 或指定 slideNumbers。`,
      });
    }
    const hasExistingDoneSlides = project.slides.some((s) => s.status === 'done');
    const isIncrementalScope = Boolean(
      (incrementalAllowedIds && incrementalAllowedIds.size > 0) ||
        (hasExistingDoneSlides && targetIds.length < outline.slides.length),
    );
    const job: StudioSlideJob = {
      id: randomUUID(),
      userPrompt: this.params.userPrompt,
      outlineHash: hash,
      targetIds,
      pendingIds: [...targetIds],
      phase: 'generating',
      mode: this.params.mode,
      ...(typeof this.params.activeSlideIndex === 'number' ? { activeSlideIndex: this.params.activeSlideIndex } : {}),
      ...(isIncrementalScope ? { incremental: true } : {}),
    };
    const previous = project.slideJob;
    project.slideJob = job;
    try {
      await host.saveProject();
    } catch (err) {
      project.slideJob = previous;
      throw err;
    }
    // Insert generating placeholder(s) directly at the exact target position(s) right now (before the
    // planner-idle wait) so mid-deck insertions show up in place and move canvas focus immediately.
    await syncInPlaceGeneratingSlides(project, targetIds, host);
    this.plannerIdleResolved = false;
    this.start(job, { deferUntilPlannerIdleMs: 2_500 });
    return respond({ ok: true, jobId: job.id, status: 'accepted',
      instruction: '应用正在后台于插入位置原位逐页生成并保存。请立即结束本轮，应用会在完成后唤起你质检本次生成的页面。' });
  }

  start(job: StudioSlideJob, opts?: { deferUntilPlannerIdleMs?: number }): void {
    this.job = job;
    this.worker = this.run(job, opts?.deferUntilPlannerIdleMs ?? 0)
      .catch(async (err) => {
        if (this.params.signal.reason === suspendSlideJob) return;
        job.phase = this.params.signal.aborted ? 'stopped' : 'failed';
        job.error = message(err);
        await this.params.host.saveProject();
      })
      .finally(() => {
        this.onWorkerSettled?.();
      });
    // join() observes any persistence failure after the current ACP turn returns.
    void this.worker.catch(() => {});
  }

  private async run(job: StudioSlideJob, deferUntilPlannerIdleMs = 0): Promise<void> {
    const { host, signal } = this.params;
    if (deferUntilPlannerIdleMs > 0) {
      await this.waitForPlannerIdle(deferUntilPlannerIdleMs, signal);
    }
    const outline = host.project.outline;
    signal.throwIfAborted();
    if (!outline) throw new Error(tr('大纲已更改，请重新选择生成范围'));
    if (job.pendingIds.length) {
      const missingPending = job.pendingIds.some((id) => !outline.slides.some((s) => s.id === id));
      if (missingPending) throw new Error(tr('大纲已更改，请重新选择生成范围'));
    }
    if (job.pendingIds.length) {
      const slideNumbers = job.pendingIds.map(id => outline.slides.findIndex(s => s.id === id) + 1);
      const workerHost: StudioAgentHost = {
        ...host,
        generateSingleSlideFromSpec: async input => {
          for (let attempt = 1; ; attempt++) {
            signal.throwIfAborted();
            const start = Date.now();
            const actualSlideIdx = host.project.slides.findIndex((s) => s.id === input.slideSpec.id);
            const displayPageNum = actualSlideIdx >= 0 ? actualSlideIdx + 1 : input.slideIndex + 1;
            const progress = () => host.setProgress({
              stage: 'slides', done: job.targetIds.length - job.pendingIds.length, total: job.targetIds.length,
              label: tr('正在{0} P{1} · {2} 秒', attempt > 1 ? tr('重试') : tr('生成'), String(displayPageNum).padStart(2, '0'), Math.floor((Date.now() - start) / 1000)),
            });
            progress();
            const timer = setInterval(progress, 1000);
            try {
              return await host.generateSingleSlideFromSpec(input);
            } catch (err) {
              if (signal.aborted || attempt >= 2 || !RETRYABLE_PAGE_ERROR.test(message(err))) throw err;
            } finally {
              clearInterval(timer);
            }
          }
        },
        generateSlidesBatchFromSpecs: host.generateSlidesBatchFromSpecs
          ? async (input) => {
              const pageLabel = input.items
                .map((it) => {
                  const actualIdx = host.project.slides.findIndex((s) => s.id === it.slideSpec.id);
                  const displayNum = actualIdx >= 0 ? actualIdx + 1 : it.slideIndex + 1;
                  return `P${String(displayNum).padStart(2, '0')}`;
                })
                .join(' / ');
              for (let attempt = 1; ; attempt++) {
                signal.throwIfAborted();
                const start = Date.now();
                const progress = () =>
                  host.setProgress({
                    stage: 'slides',
                    done: job.targetIds.length - job.pendingIds.length,
                    total: job.targetIds.length,
                    label: tr('正在{0} {1} · {2} 秒', attempt > 1 ? tr('重试') : tr('生成'), pageLabel, Math.floor((Date.now() - start) / 1000)),
                  });
                progress();
                const timer = setInterval(progress, 1000);
                try {
                  return await host.generateSlidesBatchFromSpecs!(input);
                } catch (err) {
                  if (signal.aborted || attempt >= 2 || !RETRYABLE_PAGE_ERROR.test(message(err))) throw err;
                } finally {
                  clearInterval(timer);
                }
              }
            }
          : undefined,
        writeDeckAndSyncCanvas: async (mode, index) => {
          // The host commits slide content and this checkpoint in the same project.json.
          if (mode !== 'single' || index === undefined) return host.writeDeckAndSyncCanvas(mode, index);
          const slide = host.project.slides[index];
          const slideId = slide?.id;
          const hadPendingId = Boolean(slideId && job.pendingIds.includes(slideId));
          let removedSlideId = false;
          // Only checkpoint a page out of pendingIds when it actually succeeded (`done`);
          // failed pages stay pending so quitting and reopening retries them instead of skipping to QA.
          if (slide?.status === 'done' && !slide.error && slideId && hadPendingId) {
            job.pendingIds = job.pendingIds.filter((id) => id !== slideId);
            removedSlideId = true;
          }
          try {
            await host.writeDeckAndSyncCanvas(mode, index);
          } catch (err) {
            if (removedSlideId && slideId && !job.pendingIds.includes(slideId)) {
              const order = new Map(outline.slides.map((s, idx) => [s.id, idx]));
              job.pendingIds = [...job.pendingIds, slideId].sort(
                (a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER),
              );
            }
            if (slide) {
              slide.status = 'error';
              slide.error = tr('页面保存失败：{0}', message(err));
            }
            throw err;
          }
        },
      };
      const result = await this.generate({ id: job.id, name: 'generate_slides_batch', args: { slideNumbers } },
        { ...this.params, host: workerHost, mcpBatchBudgetMs: 0, activeSlideJob: true });
      signal.throwIfAborted();
      const byId = new Map(host.project.slides.map((s) => [s.id, s]));
      const unattemptedPending = job.pendingIds.filter((id) => {
        const s = byId.get(id);
        return !s || s.status === 'generating';
      });
      if (result.output.pausedForInterjection) job.phase = 'stopped';
      else if (result.output.error) throw new Error(String(result.output.error));
      else if (unattemptedPending.length) throw new Error(tr('生成中断，部分页面尚未保存'));
    }
    if (job.phase !== 'stopped') job.phase = 'checking';
    await host.saveProject();
  }

  async join(): Promise<void> {
    await this.worker;
    this.worker = undefined;
  }

  async finish(_checked: boolean, err?: string): Promise<void> {
    const job = this.job;
    if (!job) return;
    await this.join();
    if (this.params.signal.reason === suspendSlideJob) return;
    if (this.params.signal.aborted) job.phase = 'stopped';
    if (job.phase === 'checking') {
      const missing = this.incompletePages();
      // Only missing/errored pages or an execution error fail the job. Residual layout warnings/problems
      // after all slides & cards are generated remain visible in project.checkReport without throwing away
      // the completed deck and final assistant summary.
      job.error = err || (missing.length ? tr('以下页面未完成：{0}', missing.join(tr('、'))) : undefined);
      job.phase = job.error ? 'failed' : 'done';
    }
    await this.params.host.saveProject();
  }

  incompletePages(): string[] {
    const project = this.params.host.project;
    const outline = project.outline;
    return (this.job?.targetIds || []).flatMap((id) => {
      const projectIndex = project.slides.findIndex((s) => s.id === id);
      const outlineIndex = outline?.slides.findIndex((s) => s.id === id) ?? -1;
      const slide = projectIndex >= 0 ? project.slides[projectIndex] : undefined;
      if (outlineIndex >= 0 && slide?.status === 'done' && !slide.error && slide.sectionHtml.trim()) return [];
      const displayIndex = projectIndex >= 0 ? projectIndex : outlineIndex;
      const reason = slide?.error || (slide?.status === 'done' ? tr('缺少页面内容') : tr('未完成'));
      return [`${displayIndex >= 0 ? 'P' + (displayIndex + 1) : id} ${reason}`];
    });
  }
}
