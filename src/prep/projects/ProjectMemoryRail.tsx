import { displayQaBadge, isWikiPagePlaceholder } from '../../../electron/wiki-locale';
import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiArrowRightSLine,
  RiArrowRightUpLine,
  RiBarChartBoxLine,
  RiErrorWarningLine,
  RiExchangeLine,
  RiFileTextLine,
  RiImage2Line,
  RiImageAddLine,
  RiMicLine,
  RiStickyNoteAddLine,
  RiUploadCloud2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { App as AntApp, Dropdown, Tooltip } from 'antd';
import { memo, useCallback, useMemo } from 'react';
import { api } from '../../api';
import { useOptionalAssetLibraryContext } from '../assets/AssetLibraryContext';
import { cleanAssetRpcError, resolveSafeAssetUrl } from '../assets/assetUrl';
import { rankAssetsForWiki } from '../assets/useAssetLibrary';
import { useFileDrop } from '../shared/useFileDrop';
import { FileDropHint } from '../shared/FileDropHint';
import type {
  FactImpactReport,
  MeetingListItem,
  WikiDetail,
  WikiFactLedger,
  WikiPageSlug,
} from '../../../electron/types';
import { formatRelativeTime } from '../studio/StudioHub';

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);
const STANCE_SOFT_LIMIT = 4500;

export type EditorialSheetTarget =
  | { section: 'wiki'; slug: WikiPageSlug }
  | { section: 'ledger' }
  | { section: 'triage' }
  | { section: 'qa'; qaId?: string }
  | { section: 'raw'; sourceId?: string }
  | { section: 'meetings'; meetingId?: string }
  | { section: 'assets'; assetId?: string };

export const EDITORIAL_PAGE_META: Record<
  WikiPageSlug,
  { num: string; short: string; title: string; hint: string }
> = {
  'stance-and-redlines': {
    num: '01',
    get short() { return tr('立场与红线'); },
    get title() { return tr('立场与底线红线'); },
    get hint() { return tr('常驻答辩缓存 · 定位主张与绝不松口的商务/安全底线'); },
  },
  'facts-and-metrics': {
    num: '02',
    get short() { return tr('核心数据'); },
    get title() { return tr('核心数据与事实'); },
    get hint() { return tr('已验证的指标、客户案例与数字口径'); },
  },
  'product-and-tech': {
    num: '03',
    get short() { return tr('产品与架构'); },
    get title() { return tr('产品与技术架构'); },
    get hint() { return tr('功能边界、私有化部署形态、集成方式与交付周期'); },
  },
  'objections-and-comp': {
    num: '04',
    get short() { return tr('竞品与异议'); },
    get title() { return tr('竞品与异议拆解'); },
    get hint() { return tr('竞品差异化口径与常见质疑防守框架'); },
  },
};

export { isWikiPagePlaceholder };

function formatCompactChars(count: number): string {
  if (count <= 0) return tr('空');
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

export interface ProjectMemoryRailProps {
  project: WikiDetail;
  meetings: MeetingListItem[];
  factLedger?: WikiFactLedger | null;
  impactReport?: FactImpactReport | null;
  isBusyHere: boolean;
  recordingActive: boolean;
  onOpenSheet(target: EditorialSheetTarget): void;
  onOpenImpact?(): void;
  onChooseFiles(): void;
  onOpenNoteModal(): void;
  onStartMeeting(mode: 'online' | 'offline'): void;
  onDropFiles(paths: string[]): Promise<void>;
  onOpenGlobalAssets?(wikiId: string): void;
}

export const ProjectMemoryRail = memo(function ProjectMemoryRail({
  project,
  meetings,
  factLedger = null,
  impactReport = null,
  isBusyHere,
  recordingActive,
  onOpenSheet,
  onOpenImpact,
  onChooseFiles,
  onOpenNoteModal,
  onStartMeeting,
  onDropFiles,
  onOpenGlobalAssets,
}: ProjectMemoryRailProps) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const assetCtx = useOptionalAssetLibraryContext();

  const { dragCount, dropProps } = useFileDrop({
    target: 'documents',
    disabled: isBusyHere,
    disabledHint: tr('当前有资料正在编译，请等待本批完成后再拖入'),
    onFiles: ({ paths }) => onDropFiles(paths),
  });

  const handleUploadProjectAssets = useCallback(async () => {
    try {
      const res = await api.assetChooseFiles({ scope: 'project', wikiId: project.id });
      if (res.added.length > 0) {
        message.success(tr('已将 {0} 项素材归入「{1}」', res.added.length, project.name));
      } else if (res.duplicates.length > 0) {
        message.info(tr('项目中已存在相同素材（{0}）', res.duplicates.map((d) => d.name).join(tr('、'))));
      } else if (res.skipped.length > 0) {
        message.warning(tr('已跳过 {0} 个文件：{1}', res.skipped.length, res.skipped[0].reason));
      }
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    }
  }, [project.id, project.name, message]);

  const { dragCount: assetDragCount, dropProps: assetDropProps } = useFileDrop({
    target: 'asset',
    onFiles: async ({ paths, images }) => {
      let addedCount = 0;
      let dupCount = 0;
      let skippedCount = 0;
      if (paths.length > 0) {
        const res = await api.assetIngestPaths(paths, { scope: 'project', wikiId: project.id });
        addedCount += res.added.length;
        dupCount += res.duplicates.length;
        skippedCount += res.skipped.length;
      }
      for (const file of images) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const res = await api.assetIngestBytes({
            name: file.name || 'project-image.png',
            bytes,
            scope: 'project',
            wikiId: project.id,
          });
          if (res.duplicated) dupCount += 1;
          else addedCount += 1;
        } catch {
          skippedCount += 1;
        }
      }
      if (addedCount > 0) {
        message.success(tr('已将 {0} 项素材归入「{1}」', addedCount, project.name));
      } else if (dupCount > 0) {
        message.info(tr('项目中已存在 {0} 项相同素材', dupCount));
      } else if (skippedCount > 0) {
        message.warning(tr('有 {0} 个素材未能入库', skippedCount));
      }
    },
  });

  const projectAssets = useMemo(() => {
    const raw = (assetCtx?.assets ?? []).filter(
      (a) => a.scope === 'project' && a.wikiId === project.id,
    );
    return rankAssetsForWiki(raw, project.id);
  }, [assetCtx?.assets, project.id]);

  const compiledCount = useMemo(
    () => project.pages.filter((p) => !isWikiPagePlaceholder(p.markdown)).length,
    [project.pages],
  );

  const pendingMemoryCount = useMemo(
    () => meetings.reduce((acc, m) => acc + (m.pendingMemoryCount || 0), 0),
    [meetings],
  );

  const triageTotal = project.conflicts.length + pendingMemoryCount;
  const impactTargetCount = impactReport?.impactedTargets.length ?? 0;
  const impactHitCount = impactReport?.summary.totalHits ?? 0;

  const ledgerStats = useMemo(() => {
    const entries = factLedger?.entries ?? [];
    let stale = 0;
    let conflicted = 0;
    for (const e of entries) {
      if (e.status === 'stale') stale += 1;
      else if (e.status === 'conflicted') conflicted += 1;
    }
    return { total: entries.length, stale, conflicted };
  }, [factLedger]);

  // Unified chronological feed of raw sources + project-linked meetings (compact index)
  const unifiedFeed = useMemo(() => {
    const items: Array<{
      key: string;
      kind: 'raw' | 'meeting';
      id: string;
      name: string;
      meta: string;
      version?: number;
      hasPending?: boolean;
      ts: number;
    }> = [];

    for (const m of meetings) {
      const ts = new Date(m.updatedAt).getTime() || m.startedAt || 0;
      const modeText = m.mode === 'online' ? tr('线上双路') : m.mode === 'offline' ? tr('线下静默') : tr('导入音频');
      const metaParts = [modeText];
      if (m.pendingMemoryCount > 0) metaParts.push(tr('{0} 待入库', m.pendingMemoryCount));
      else if (m.committedMemoryCount > 0) metaParts.push(tr('已入库 {0}', m.committedMemoryCount));
      metaParts.push(formatRelativeTime(m.updatedAt));
      items.push({
        key: `m:${m.id}`,
        kind: 'meeting',
        id: m.id,
        name: m.title,
        meta: metaParts.join(' · '),
        hasPending: m.pendingMemoryCount > 0,
        ts,
      });
    }

    for (const src of project.rawSources) {
      const effectiveDate = src.updatedAt || src.addedAt;
      const ts = new Date(effectiveDate).getTime() || 0;
      items.push({
        key: `r:${src.id}`,
        kind: 'raw',
        id: src.id,
        name: src.name,
        version: src.version,
        meta: tr('{0} 字 · {1}', src.chars.toLocaleString(), formatRelativeTime(effectiveDate)),
        ts,
      });
    }

    items.sort((a, b) => b.ts - a.ts);
    return items;
  }, [uiLocale(), meetings, project.rawSources]);

  return (
    <aside
      className={`wk-ed-rail ${dragCount ? 'is-drag' : ''}`}
      aria-label={tr('项目记忆索引栏')}
      {...dropProps}
    >
      <FileDropHint count={dragCount} label={tr('松开导入项目资料')} />
      <div className="wk-ed-rail__head">
        <span className="wk-ed-rail__title">{tr('项目记忆')}</span>
        <Dropdown
          trigger={['click']}
          placement="bottomRight"
          menu={{
            items: [
              {
                key: 'files',
                icon: <RiUploadCloud2Line size={14} />,
                label: tr('上传文档（PDF / Word / PPTX / MD）'),
                disabled: isBusyHere,
                onClick: onChooseFiles,
              },
              {
                key: 'note',
                icon: <RiStickyNoteAddLine size={14} />,
                label: tr('粘贴口述笔记 / 背景…'),
                disabled: isBusyHere,
                onClick: onOpenNoteModal,
              },
              {
                key: 'asset',
                icon: <RiImageAddLine size={14} />,
                label: tr('上传项目素材（Logo / 截图 / 图标）'),
                onClick: () => void handleUploadProjectAssets(),
              },
              { type: 'divider' },
              {
                key: 'rec-online',
                icon: <RiVoiceprintLine size={14} />,
                label: tr('发起线上双路录音'),
                disabled: recordingActive,
                onClick: () => onStartMeeting('online'),
              },
              {
                key: 'rec-offline',
                icon: <RiMicLine size={14} />,
                label: tr('发起线下静默录音'),
                disabled: recordingActive,
                onClick: () => onStartMeeting('offline'),
              },
            ],
          }}
        >
          <button
            type="button"
            className="wk-ed-rail__add-btn"
            disabled={isBusyHere}
          >
            <RiAddLine size={13} aria-hidden="true" />
            <span>{tr('投喂 / 录音')}</span>
          </button>
        </Dropdown>
      </div>

      <div className="wk-ed-rail__scroll">
        {/* Conditional Triage & Impact Index Cards */}
        {(triageTotal > 0 || impactTargetCount > 0) && (
          <div className="wk-ed-rail__sec">
            <div className="wk-ed-rail__sec-head">
              <span>{tr('待确认')}</span>
              <span className="wk-ed-rail__warn-count">{triageTotal + impactHitCount}</span>
            </div>
            <div className="wk-ed-rail__list">
              {triageTotal > 0 && (
                <button
                  type="button"
                  className="wk-ed-rail__triage-card"
                  onClick={() => onOpenSheet({ section: 'triage' })}
                >
                  <div className="wk-ed-rail__triage-top">
                    <span className="wk-ed-rail__triage-lead">
                      <RiErrorWarningLine size={13.5} aria-hidden="true" />
                      <span>
                        {[
                          project.conflicts.length > 0 ? tr('{0} 冲突', project.conflicts.length) : '',
                          pendingMemoryCount > 0 ? tr('{0} 会议记忆', pendingMemoryCount) : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                    <RiArrowRightSLine size={14} className="wk-ed-rail__chev" aria-hidden="true" />
                  </div>
                  <span className="wk-ed-rail__triage-sub">{tr('展开宽屏对照裁决与一键入库')}</span>
                </button>
              )}
              {impactTargetCount > 0 && onOpenImpact && (
                <button
                  type="button"
                  className="wk-ed-rail__triage-card wk-ed-rail__impact-card"
                  onClick={onOpenImpact}
                >
                  <div className="wk-ed-rail__triage-top">
                    <span className="wk-ed-rail__triage-lead">
                      <RiExchangeLine size={13.5} aria-hidden="true" />
                      <span>
                        {t(
                          `口径更新影响 ${impactTargetCount} 份文稿`,
                          `${impactTargetCount} deck${impactTargetCount === 1 ? '' : 's'} impacted`,
                        )}
                      </span>
                    </span>
                    <RiArrowRightSLine size={14} className="wk-ed-rail__chev" aria-hidden="true" />
                  </div>
                  <span className="wk-ed-rail__triage-sub">
                    {t(
                      `共 ${impactHitCount} 处页面/讲稿建议同步更新`,
                      `${impactHitCount} slide/script reference${impactHitCount === 1 ? '' : 's'} to review`,
                    )}
                  </span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* 1. Four-Dimension Wiki Index + Metrics Ledger Entry */}
        <div className="wk-ed-rail__sec">
          <div className="wk-ed-rail__sec-head">
            <span>{tr('知识脉络')}</span>
            <span className="wk-ed-rail__num">{compiledCount}/4</span>
          </div>
          <div className="wk-ed-rail__group">
            {project.pages.map((p) => {
              const meta = EDITORIAL_PAGE_META[p.slug];
              const empty = isWikiPagePlaceholder(p.markdown);
              const chars = empty ? 0 : p.markdown.trim().length;
              const isOverStanceLimit =
                p.slug === 'stance-and-redlines' &&
                (Boolean(project.stanceOverLimit) || chars > STANCE_SOFT_LIMIT);
              return (
                <button
                  key={p.slug}
                  type="button"
                  className="wk-ed-rail__wiki-row"
                  title={
                    isOverStanceLimit
                      ? t(
                          `点击宽屏精读「${meta.title}」（已超建议 4,500 字，保存不会截断）`,
                          `Inspect "${meta.title}" (over recommended 4,500 chars; never truncated)`,
                        )
                      : tr('点击宽屏精读「{0}」', meta.title)
                  }
                  onClick={() => onOpenSheet({ section: 'wiki', slug: p.slug })}
                >
                  <span className="wk-ed-rail__wiki-num">{meta.num}</span>
                  <span className="wk-ed-rail__wiki-name">{meta.title}</span>
                  <span
                    className={`wk-ed-rail__wiki-meta ${isOverStanceLimit ? 'is-over-limit' : ''}`}
                  >
                    {formatCompactChars(chars)}
                  </span>
                  <span
                    className={`wk-ed-rail__dot ${
                      isOverStanceLimit ? 'is-warn' : empty ? '' : 'is-filled'
                    }`}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="wk-ed-rail__ledger-row"
            onClick={() => onOpenSheet({ section: 'ledger' })}
          >
            <RiBarChartBoxLine size={13.5} className="wk-ed-rail__ledger-ico" aria-hidden="true" />
            <span className="wk-ed-rail__ledger-name">{t('指标账本', 'Metrics Ledger')}</span>
            {ledgerStats.conflicted + ledgerStats.stale > 0 ? (
              <span className="wk-ed-rail__ledger-warn">
                {ledgerStats.conflicted > 0
                  ? t(`${ledgerStats.conflicted} 冲突`, `${ledgerStats.conflicted} conflict`)
                  : t(`${ledgerStats.stale} 过期`, `${ledgerStats.stale} stale`)}
              </span>
            ) : (
              <span className="wk-ed-rail__wiki-meta">{ledgerStats.total}</span>
            )}
            <RiArrowRightSLine size={13} className="wk-ed-rail__chev" aria-hidden="true" />
          </button>
        </div>

        {/* 2. Q&A Defense Bank Index */}
        <div className="wk-ed-rail__sec">
          <div className="wk-ed-rail__sec-head">
            <span>{tr('答辩真题')}</span>
            <button
              type="button"
              className="wk-ed-rail__link"
              onClick={() => onOpenSheet({ section: 'qa' })}
            >
              {project.qaItems.length > 0 ? tr('全部 {0}', project.qaItems.length) : tr('去录入')}
            </button>
          </div>
          {project.qaItems.length === 0 ? (
            <button
              type="button"
              className="wk-ed-rail__empty"
              onClick={() => onOpenSheet({ section: 'qa' })}
            >
              {tr('暂无沉淀真题，可在对话后一键转存')}
            </button>
          ) : (
            <div className="wk-ed-rail__list">
              {project.qaItems.slice(0, 3).map((q) => (
                <button
                  key={q.id}
                  type="button"
                  className="wk-ed-rail__qa-item"
                  onClick={() => onOpenSheet({ section: 'qa', qaId: q.id })}
                >
                  <strong>{q.question}</strong>
                  <span>
                    {displayQaBadge(q.badge) || tr('答辩真题')} · {q.hits > 0 ? tr('实战 {0} 次', q.hits) : tr('待实战')}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 3. Unified Files & Meetings Index */}
        <div className="wk-ed-rail__sec">
          <div className="wk-ed-rail__sec-head">
            <span>{tr('资料与会议')}</span>
            <span className="wk-ed-rail__num">{unifiedFeed.length}</span>
          </div>
          {unifiedFeed.length === 0 ? (
            <button
              type="button"
              className="wk-ed-rail__empty"
              disabled={isBusyHere}
              onClick={onChooseFiles}
            >
              {tr('拖入文档或点击上方「投喂 / 录音」')}
            </button>
          ) : (
            <div className="wk-ed-rail__list">
              {unifiedFeed.slice(0, 8).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="wk-ed-rail__src-item"
                  onClick={() =>
                    item.kind === 'meeting'
                      ? onOpenSheet({ section: 'meetings', meetingId: item.id })
                      : onOpenSheet({ section: 'raw', sourceId: item.id })
                  }
                >
                  <span className="wk-ed-rail__src-ico" aria-hidden="true">
                    {item.kind === 'meeting' ? (
                      <RiVoiceprintLine size={13.5} />
                    ) : (
                      <RiFileTextLine size={13.5} />
                    )}
                  </span>
                  <div className="wk-ed-rail__src-copy">
                    <div className="wk-ed-rail__src-title-row">
                      <strong>{item.name}</strong>
                      {item.kind === 'raw' && (item.version ?? 1) > 1 && (
                        <span className="wk-raw-ver-pill wk-raw-ver-pill--xs">v{item.version}</span>
                      )}
                    </div>
                    <span>{item.meta}</span>
                  </div>
                  {item.hasPending && (
                    <span className="wk-ed-rail__pending-dot" aria-label={tr('有待入库记忆')} />
                  )}
                </button>
              ))}
              {unifiedFeed.length > 8 && (
                <button
                  type="button"
                  className="wk-ed-rail__more"
                  onClick={() => onOpenSheet({ section: 'raw' })}
                >
                  {tr('查看全部 {0} 条资料与会议', unifiedFeed.length)}
                </button>
              )}
            </div>
          )}
        </div>

        {/* 4. Project Visual Assets Section (drag-drop image/SVG straight into project space) */}
        <div
          className={`wk-ed-rail__sec wk-ed-rail__assets-zone ${assetDragCount ? 'is-asset-drag' : ''}`}
          {...assetDropProps}
        >
          <FileDropHint count={assetDragCount} label={tr('松开归入本项目素材')} />
          <div className="wk-ed-rail__sec-head">
            <span>{tr('项目素材')}</span>
            <div className="wk-ed-rail__sec-acts">
              <button
                type="button"
                className="wk-ed-rail__link"
                onClick={() => onOpenSheet({ section: 'assets' })}
              >
                {projectAssets.length > 0 ? tr('全部 {0}', projectAssets.length) : tr('管理')}
              </button>
              {onOpenGlobalAssets && (
                <Tooltip title={tr('在全局资源库中查看与管理')}>
                  <button
                    type="button"
                    className="wk-ed-rail__link-ico"
                    aria-label={tr('在全局资源库中打开')}
                    onClick={() => onOpenGlobalAssets(project.id)}
                  >
                    <RiArrowRightUpLine size={13} />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          {projectAssets.length === 0 ? (
            <button
              type="button"
              className="wk-ed-rail__empty"
              onClick={() => void handleUploadProjectAssets()}
            >
              {tr('拖入图片 / SVG 或点击上传项目 Logo、截图与图标')}
            </button>
          ) : (
            <>
              <div className="wk-ed-rail__assets-grid">
                {projectAssets.slice(0, 6).map((asset) => {
                  const safeSrc = resolveSafeAssetUrl(asset.thumbUrl || asset.rawUrl);
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      className="wk-ed-rail__asset-tile"
                      title={asset.name}
                      onClick={() => onOpenSheet({ section: 'assets', assetId: asset.id })}
                    >
                      {safeSrc ? (
                        <img src={safeSrc} alt={asset.name} loading="lazy" decoding="async" />
                      ) : (
                        <RiImage2Line size={15} aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className="wk-ed-rail__more"
                onClick={() => onOpenSheet({ section: 'assets' })}
              >
                {tr('管理 {0} 项项目素材…', projectAssets.length)}
              </button>
            </>
          )}
        </div>
      </div>
    </aside>
  );
});
