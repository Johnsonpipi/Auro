import { tr, uiLocale } from '../../../electron/i18n';
import { displayPlaybook } from '../../../electron/studio-locale';
import {
  RiArrowDownSLine,
  RiBookOpenLine,
  RiCheckLine,
  RiDeleteBinLine,
  RiDownload2Line,
  RiEditLine,
  RiFileCopyLine,
  RiFileUploadLine,
  RiFolderZipLine,
  RiLoader4Line,
} from '@remixicon/react';
import { App, Button, Input, Modal, Switch, Tooltip } from 'antd';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import type {
  DeckDeliveryMode,
  DeckPlaybookCatalogItem,
  DeckPlaybookId,
  PlaybookImportResult,
  SettingsPatch,
  SettingsView,
  SlideChromeMode,
  StyleCatalog,
  StyleImportConflictStrategy,
} from '../../../electron/types';
import { api } from '../../api';
import { copyTextToClipboard } from '../../shared/clipboard';
import { describeMissingEngine } from '../shared/ApiKeyNotice';
import { cleanRpcError } from '../shared/cleanRpcError';
import { playbookCommands } from '../studio/playbookCommands';

type SourceFilter = 'all' | 'builtin' | 'custom';
const SOURCE_FILTERS: readonly SourceFilter[] = ['all', 'builtin', 'custom'];

export const DELIVERY_MODE_LABELS: Record<DeckDeliveryMode, string> = {
  get 'live-talk'() { return tr('现场主讲'); },
  get training() { return tr('实操带教'); },
  get handout() { return tr('外发传阅'); },
};

export const CHROME_MODE_LABELS: Record<SlideChromeMode, string> = {
  get standard() { return tr('标准结论栏'); },
  get 'no-conclusion'() { return tr('全高无结论栏'); },
  get compact() { return tr('紧凑大图'); },
};

export function formatDeliveryModeLabel(mode: DeckDeliveryMode): string {
  return DELIVERY_MODE_LABELS[mode] ?? tr('现场主讲');
}

export function formatChromeModeLabel(mode: SlideChromeMode): string {
  return CHROME_MODE_LABELS[mode] ?? tr('标准结论栏');
}

// ── Lightweight Pure-React Markdown Renderer (Pure JSX, zero raw HTML injection) ──

export type MdInlineNode =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold'; children: MdInlineNode[] };

export type MdListItem = {
  text: string;
  subItems: string[];
};

export type MdBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'ol'; items: MdListItem[] }
  | { kind: 'ul'; items: MdListItem[] }
  | { kind: 'quote'; text: string }
  | { kind: 'paragraph'; text: string };

/**
 * Find the closing `**` delimiter while skipping over balanced inline `` `code` `` spans,
 * so bold phrases like `**严禁把 \`title\` 换词复述一遍**` parse accurately.
 */
function findClosingBold(text: string, from: number): number {
  let i = from;
  while (i < text.length - 1) {
    if (text[i] === '`') {
      const closeTick = text.indexOf('`', i + 1);
      if (closeTick !== -1) {
        i = closeTick + 1;
        continue;
      }
    }
    if (text[i] === '*' && text[i + 1] === '*') {
      return i;
    }
    i += 1;
  }
  return -1;
}

export function parseInlineMarkdown(text: string, depth = 0): MdInlineNode[] {
  const nodes: MdInlineNode[] = [];
  let i = 0;
  let buf = '';

  const flushText = () => {
    if (buf) {
      nodes.push({ kind: 'text', text: buf });
      buf = '';
    }
  };

  while (i < text.length) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flushText();
        nodes.push({ kind: 'code', text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (depth < 2 && text[i] === '*' && text[i + 1] === '*') {
      const end = findClosingBold(text, i + 2);
      if (end > i + 2) {
        flushText();
        nodes.push({
          kind: 'bold',
          children: parseInlineMarkdown(text.slice(i + 2, end), depth + 1),
        });
        i = end + 2;
        continue;
      }
    }
    buf += text[i];
    i += 1;
  }
  flushText();
  return nodes;
}

export function parsePlaybookMarkdown(source: string): MdBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(3, headingMatch[1].length) as 1 | 2 | 3;
      blocks.push({ kind: 'heading', level, text: headingMatch[2].trim() });
      i += 1;
      continue;
    }

    if (/^>\s*/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s*/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'quote', text: quoteLines.join(' ').trim() });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: MdListItem[] = [];
      while (i < lines.length) {
        const line = lines[i];
        const t = line.trim();
        if (!t) break;
        const olMatch = /^\d+\.\s+(.+)$/.exec(t);
        if (olMatch && !/^\s{2,}/.test(line)) {
          items.push({ text: olMatch[1].trim(), subItems: [] });
          i += 1;
          continue;
        }
        const subBullet = /^\s{2,}[-*•]\s+(.+)$/.exec(line);
        if (subBullet && items.length > 0) {
          items[items.length - 1].subItems.push(subBullet[1].trim());
          i += 1;
          continue;
        }
        if (/^\s{2,}/.test(line) && items.length > 0) {
          const last = items[items.length - 1];
          if (last.subItems.length > 0) {
            last.subItems[last.subItems.length - 1] += ` ${t}`;
          } else {
            last.text += ` ${t}`;
          }
          i += 1;
          continue;
        }
        break;
      }
      if (items.length > 0) {
        blocks.push({ kind: 'ol', items });
        continue;
      }
    }

    if (/^[-*•]\s+/.test(trimmed)) {
      const items: MdListItem[] = [];
      while (i < lines.length) {
        const line = lines[i];
        const t = line.trim();
        if (!t) break;
        const subBullet = /^\s{2,}[-*•]\s+(.+)$/.exec(line);
        if (subBullet && items.length > 0) {
          items[items.length - 1].subItems.push(subBullet[1].trim());
          i += 1;
          continue;
        }
        const ulMatch = /^[-*•]\s+(.+)$/.exec(t);
        if (ulMatch) {
          items.push({ text: ulMatch[1].trim(), subItems: [] });
          i += 1;
          continue;
        }
        if (/^\s{2,}/.test(line) && items.length > 0) {
          const last = items[items.length - 1];
          if (last.subItems.length > 0) {
            last.subItems[last.subItems.length - 1] += ` ${t}`;
          } else {
            last.text += ` ${t}`;
          }
          i += 1;
          continue;
        }
        break;
      }
      if (items.length > 0) {
        blocks.push({ kind: 'ul', items });
        continue;
      }
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const t = lines[i].trim();
      if (!t || /^(#{1,4})\s+/.test(t) || /^\d+\.\s+/.test(t) || /^[-*•]\s+/.test(t) || /^>\s*/.test(t)) {
        break;
      }
      paraLines.push(t);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: 'paragraph', text: paraLines.join(' ') });
    } else {
      i += 1;
    }
  }

  return blocks;
}

function renderInlineNodes(nodes: MdInlineNode[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (node.kind === 'code') {
      return (
        <code key={key} className="sm-pb-md__code">
          {node.text}
        </code>
      );
    }
    if (node.kind === 'bold') {
      return <strong key={key}>{renderInlineNodes(node.children, key)}</strong>;
    }
    return <Fragment key={key}>{node.text}</Fragment>;
  });
}

function PlaybookMarkdown({ markdown }: { markdown: string }) {
  const blocks = useMemo(() => parsePlaybookMarkdown(markdown), [markdown]);

  if (blocks.length === 0) {
    return <p className="sm-pb-md__empty">{tr('暂无详细规范正文。')}</p>;
  }

  return (
    <div className="sm-pb-md">
      {blocks.map((block, bIdx) => {
        const key = `b-${bIdx}`;
        if (block.kind === 'heading') {
          const content = renderInlineNodes(parseInlineMarkdown(block.text), key);
          if (block.level === 1) {
            return (
              <h4 key={key} className="sm-pb-md__h1">
                {content}
              </h4>
            );
          }
          if (block.level === 2) {
            return (
              <h5 key={key} className="sm-pb-md__h2">
                {content}
              </h5>
            );
          }
          return (
            <h6 key={key} className="sm-pb-md__h3">
              {content}
            </h6>
          );
        }
        if (block.kind === 'quote') {
          return (
            <blockquote key={key} className="sm-pb-md__quote">
              {renderInlineNodes(parseInlineMarkdown(block.text), key)}
            </blockquote>
          );
        }
        if (block.kind === 'ol') {
          return (
            <ol key={key} className="sm-pb-md__ol">
              {block.items.map((item, iIdx) => (
                <li key={`${key}-li-${iIdx}`}>
                  <span>{renderInlineNodes(parseInlineMarkdown(item.text), `${key}-li-${iIdx}`)}</span>
                  {item.subItems.length > 0 && (
                    <ul className="sm-pb-md__sublist">
                      {item.subItems.map((sub, sIdx) => (
                        <li key={`${key}-li-${iIdx}-sub-${sIdx}`}>
                          {renderInlineNodes(parseInlineMarkdown(sub), `${key}-li-${iIdx}-sub-${sIdx}`)}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ol>
          );
        }
        if (block.kind === 'ul') {
          return (
            <ul key={key} className="sm-pb-md__ul">
              {block.items.map((item, iIdx) => (
                <li key={`${key}-li-${iIdx}`}>
                  <span>{renderInlineNodes(parseInlineMarkdown(item.text), `${key}-li-${iIdx}`)}</span>
                  {item.subItems.length > 0 && (
                    <ul className="sm-pb-md__sublist">
                      {item.subItems.map((sub, sIdx) => (
                        <li key={`${key}-li-${iIdx}-sub-${sIdx}`}>
                          {renderInlineNodes(parseInlineMarkdown(sub), `${key}-li-${iIdx}-sub-${sIdx}`)}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={key} className="sm-pb-md__p">
            {renderInlineNodes(parseInlineMarkdown(block.text), key)}
          </p>
        );
      })}
    </div>
  );
}

// ── Playbooks Settings Tab ──────────────────────────────────────────────────

export interface PlaybooksSettingsSectionProps {
  settings: SettingsView;
  hasKey: boolean;
  playbooks?: DeckPlaybookCatalogItem[];
  catalogs?: StyleCatalog[];
  studioRunning?: boolean;
  flashId: string | null;
  enqueueSettingsUpdate(patch: SettingsPatch): Promise<void>;
  onTab(tab: 'ai' | 'agent'): void;
  onClose(): void;
  onConfirmLeave?(): Promise<boolean>;
  onOpenTemplateWorkbench?(projectId: string, autoStarted: boolean, opts?: { leaveConfirmed?: boolean }): void;
  onPlaybooksChanged?(): void;
}

export function PlaybooksSettingsSection({
  settings,
  hasKey,
  playbooks: playbooksProp,
  catalogs = [],
  studioRunning = false,
  flashId,
  enqueueSettingsUpdate,
  onTab,
  onClose,
  onConfirmLeave,
  onOpenTemplateWorkbench,
  onPlaybooksChanged,
}: PlaybooksSettingsSectionProps) {
  const { message, modal } = App.useApp();
  const [localPlaybooks, setLocalPlaybooks] = useState<DeckPlaybookCatalogItem[]>([]);
  const [filter, setFilter] = useState<SourceFilter>('all');
  const [expandedId, setExpandedId] = useState<DeckPlaybookId | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<DeckPlaybookId | null>(null);
  const [conflict, setConflict] = useState<Extract<PlaybookImportResult, { status: 'conflict' }> | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ id: DeckPlaybookId; name: string } | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const copyTimerRef = useRef<number | null>(null);
  const confirmingLeaveRef = useRef(false);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );

  const refreshPlaybooks = useCallback(async () => {
    try {
      const list = await api.studioListPlaybooks();
      setLocalPlaybooks(list);
    } catch {
      /* ignore */
    }
    onPlaybooksChanged?.();
  }, [onPlaybooksChanged]);

  useEffect(() => {
    if (!playbooksProp || playbooksProp.length === 0) {
      void api
        .studioListPlaybooks()
        .then((list) => setLocalPlaybooks(list))
        .catch(() => {});
    }
  }, [playbooksProp]);

  const language = uiLocale();
  const playbooks = useMemo(
    () => playbooksProp?.length ? playbooksProp : localPlaybooks.map(item => displayPlaybook(item, language)),
    [playbooksProp, localPlaybooks, language],
  );

  const builtinCount = useMemo(() => playbooks.filter((p) => p.source !== 'custom').length, [playbooks]);
  const customCount = useMemo(() => playbooks.filter((p) => p.source === 'custom').length, [playbooks]);

  const visiblePlaybooks = useMemo(() => {
    if (filter === 'builtin') return playbooks.filter((p) => p.source !== 'custom');
    if (filter === 'custom') return playbooks.filter((p) => p.source === 'custom');
    return playbooks;
  }, [playbooks, filter]);

  const commandByPlaybookId = useMemo(() => {
    const map = new Map<DeckPlaybookId, string>();
    for (const cmd of playbookCommands(playbooks, false)) {
      if (cmd.playbookId) map.set(cmd.playbookId, cmd.command);
    }
    return map;
  }, [playbooks]);

  const catalogById = useMemo(() => new Map(catalogs.map((c) => [c.id, c])), [catalogs]);

  const studioEngine = settings.studioAgent?.engine;
  const engineReady =
    studioEngine === 'codex-cli'
      ? Boolean(settings.studioAgent?.codexDetected)
      : studioEngine === 'claude-cli'
        ? Boolean(settings.studioAgent?.claudeDetected)
        : studioEngine === 'antigravity-cli'
          ? Boolean(settings.studioAgent?.agyDetected)
          : hasKey;

  const handleToggleDualExtract = useCallback(
    (checked: boolean) => {
      void enqueueSettingsUpdate({ extractPlaybookWithTemplate: checked }).catch((err) =>
        message.error(cleanRpcError(err)),
      );
    },
    [enqueueSettingsUpdate, message],
  );

  const handleImportResult = useCallback(
    async (res: PlaybookImportResult | null) => {
      if (!res) return;
      if (res.status === 'conflict') {
        setConflict(res);
        return;
      }
      setConflict(null);
      if (filter === 'builtin') setFilter('custom');
      await refreshPlaybooks();
    },
    [filter, refreshPlaybooks],
  );

  const handleChooseImportZip = useCallback(async () => {
    if (busy || studioRunning) return;
    setBusy(true);
    try {
      const res = await api.studioChooseImportCustomPlaybook();
      await handleImportResult(res);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusy(false);
    }
  }, [busy, studioRunning, handleImportResult, message]);

  const handleResolveConflict = useCallback(
    async (strategy: StyleImportConflictStrategy) => {
      if (!conflict || busy || studioRunning) return;
      setBusy(true);
      try {
        const res = await api.studioImportCustomPlaybook(conflict.filePath, strategy);
        await handleImportResult(res);
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [conflict, busy, studioRunning, handleImportResult, message],
  );

  const handleExtractFromSample = useCallback(async () => {
    if (busy || studioRunning || confirmingLeaveRef.current) return;
    if (!engineReady) {
      const missing = describeMissingEngine(settings.studioAgent);
      message.warning(missing.toastText);
      onTab(missing.isCli ? 'agent' : 'ai');
      return;
    }
    if (onConfirmLeave) {
      confirmingLeaveRef.current = true;
      let canLeave = false;
      try {
        canLeave = await onConfirmLeave();
      } finally {
        confirmingLeaveRef.current = false;
      }
      if (!canLeave) return;
    }
    setBusy(true);
    try {
      const res = await api.studioChooseTemplateSources({
        autoRunAgent: true,
        extractPlaybook: true,
      });
      if (res?.projectId) {
        onClose();
        onOpenTemplateWorkbench?.(res.projectId, true, { leaveConfirmed: Boolean(onConfirmLeave) });
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusy(false);
    }
  }, [
    busy,
    studioRunning,
    engineReady,
    settings.studioAgent,
    message,
    onTab,
    onConfirmLeave,
    onClose,
    onOpenTemplateWorkbench,
  ]);

  const handleExport = useCallback(
    async (playbookId: DeckPlaybookId) => {
      if (busy) return;
      setBusy(true);
      try {
        await api.studioExportCustomPlaybook(playbookId);
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, message],
  );

  const handleDelete = useCallback(
    (pb: DeckPlaybookCatalogItem) => {
      modal.confirm({
        title: tr('删除自定义体裁「{0}」？', pb.name),
        content: tr('删除后新建 PPT 将不再提供此体裁，已有历史项目的页面内容不受影响。'),
        okText: tr('删除'),
        okButtonProps: { danger: true },
        cancelText: tr('取消'),
        centered: true,
        className: 'settings-portal-scope',
        onOk: async () => {
          try {
            await api.studioDeleteCustomPlaybook(pb.id);
            setExpandedId((cur) => (cur === pb.id ? null : cur));
            await refreshPlaybooks();
          } catch (err) {
            message.error(cleanRpcError(err));
          }
        },
      });
    },
    [modal, refreshPlaybooks, message],
  );

  const handleConfirmRename = useCallback(async () => {
    if (!renameTarget || busy) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      message.warning(tr('请输入体裁名称'));
      return;
    }
    if (trimmed === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setBusy(true);
    try {
      await api.studioRenameCustomPlaybook(renameTarget.id, trimmed);
      setRenameTarget(null);
      await refreshPlaybooks();
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusy(false);
    }
  }, [renameTarget, renameValue, busy, refreshPlaybooks, message]);

  const handleCopySpec = useCallback(
    (pb: DeckPlaybookCatalogItem) => {
      void copyTextToClipboard(pb.playbookMd)
        .then(() => {
          setCopiedId(pb.id);
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = window.setTimeout(() => {
            copyTimerRef.current = null;
            setCopiedId((cur) => (cur === pb.id ? null : cur));
          }, 1500);
        })
        .catch(() => {
          message.error(tr('复制失败，请检查剪贴板权限'));
        });
    },
    [message],
  );

  const handleFilterKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const idx = SOURCE_FILTERS.indexOf(filter);
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % SOURCE_FILTERS.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + SOURCE_FILTERS.length) % SOURCE_FILTERS.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = SOURCE_FILTERS.length - 1;
    }
    if (nextIdx < 0) return;
    e.preventDefault();
    setFilter(SOURCE_FILTERS[nextIdx]);
    const tabs = e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]');
    tabs[nextIdx]?.focus();
  }, [filter]);

  const dualFlash = flashId === 'playbooks-dual-extract';
  const libraryFlash = flashId === 'playbooks-library';

  return (
    <div className="settings-canvas">
      {/* 分组一：样稿联动 */}
      <section className="settings-group">
        <h2>{tr('样稿联动')}</h2>
        <div className="settings-group__body">
          <div
            id="setting-playbooks-dual-extract"
            data-setting-id="playbooks-dual-extract"
            className={`settings-row ${dualFlash ? 'is-flash' : ''}`}
          >
            <div className="settings-row__text">
              <h3>{tr('导入样稿时同步提取配套体裁')}</h3>
              <p>
                {tr('开启后，在模板库导入 PDF、HTML 或 PPTX 样稿时，将同步归纳章节推进骨架与标题规范，并与新模板自动配对。')}
              </p>
            </div>
            <div className="settings-row__control">
              <Switch
                aria-label={tr('导入样稿时同步提取配套体裁')}
                checked={Boolean(settings.extractPlaybookWithTemplate)}
                onChange={handleToggleDualExtract}
              />
            </div>
          </div>
        </div>
      </section>

      {/* 分组二：体裁列表 */}
      <section
        id="setting-playbooks-library"
        data-setting-id="playbooks-library"
        className="settings-group"
      >
        <div className="sm-pb-head">
          <div className="sm-pb-head__left">
            <h2>{tr('体裁列表')}</h2>
            <div
              className="sm-pb-filter"
              role="tablist"
              aria-label={tr('按来源筛选叙事体裁')}
              onKeyDown={handleFilterKeyDown}
            >
              {(
                [
                  { id: 'all', label: tr('全部'), count: playbooks.length },
                  { id: 'builtin', label: tr('内置'), count: builtinCount },
                  { id: 'custom', label: tr('自定义'), count: customCount },
                ] as const
              ).map((item) => {
                const active = filter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    tabIndex={active ? 0 : -1}
                    aria-selected={active}
                    className={`sm-pb-filter__pill ${active ? 'is-active' : ''}`}
                    onClick={() => setFilter(item.id)}
                  >
                    <span>{item.label}</span>
                    <span className="sm-pb-filter__count">{item.count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="sm-pb-head__actions">
            <button
              type="button"
              className="sm-pb-btn"
              disabled={busy || studioRunning}
              onClick={() => void handleChooseImportZip()}
            >
              {busy ? <RiLoader4Line size={13.5} className="spin" /> : <RiFolderZipLine size={13.5} />}
              <span>{tr('导入 .zip')}</span>
            </button>
            <button
              type="button"
              className="sm-pb-btn sm-pb-btn--primary"
              disabled={busy || studioRunning}
              onClick={() => void handleExtractFromSample()}
            >
              {busy ? <RiLoader4Line size={13.5} className="spin" /> : <RiFileUploadLine size={13.5} />}
              <span>{tr('从样稿提取')}</span>
            </button>
          </div>
        </div>

        <div className={`settings-group__body sm-pb-list ${libraryFlash ? 'is-flash' : ''}`}>
          {visiblePlaybooks.length === 0 ? (
            <div className="sm-pb-empty">
              <RiBookOpenLine size={20} className="sm-pb-empty__ico" aria-hidden="true" />
              <p className="sm-pb-empty__text">
                {filter === 'custom'
                  ? tr('还没有自定义体裁，可以从现成样稿自动归纳，或直接导入 .playbook.zip 共享包。')
                  : tr('暂无可用体裁规范。')}
              </p>
              {filter === 'custom' && (
                <div className="sm-pb-empty__actions">
                  <button
                    type="button"
                    className="sm-pb-btn sm-pb-btn--primary"
                    disabled={busy || studioRunning}
                    onClick={() => void handleExtractFromSample()}
                  >
                    <RiFileUploadLine size={13.5} />
                    <span>{tr('从样稿提取')}</span>
                  </button>
                  <button
                    type="button"
                    className="sm-pb-btn"
                    disabled={busy || studioRunning}
                    onClick={() => void handleChooseImportZip()}
                  >
                    <RiFolderZipLine size={13.5} />
                    <span>{tr('导入 .zip')}</span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            visiblePlaybooks.map((pb) => {
              const expanded = expandedId === pb.id;
              const isCustom = pb.source === 'custom';
              const slashCmd = commandByPlaybookId.get(pb.id);
              const pairedStyle = pb.pairedStyleId ? catalogById.get(pb.pairedStyleId) : undefined;
              const deliveryLabel = formatDeliveryModeLabel(pb.defaultDeliveryMode);
              const chromeLabel = formatChromeModeLabel(pb.defaultChromeMode);
              const isCopied = copiedId === pb.id;
              const specPanelId = `sm-pb-spec-${pb.id}`;

              return (
                <article key={pb.id} className={`sm-pb-row ${expanded ? 'is-expanded' : ''}`}>
                  <div className="sm-pb-row__head">
                    <div className="sm-pb-row__ident">
                      <h3 className="sm-pb-row__name">{pb.name}</h3>
                      {slashCmd && <code className="sm-pb-cmd">{slashCmd}</code>}
                      {isCustom && <span className="sm-pb-badge">{tr('自定义')}</span>}
                    </div>

                    <div className="sm-pb-row__actions">
                      {isCustom && (
                        <>
                          <Tooltip title={tr('导出 .playbook.zip')}>
                            <button
                              type="button"
                              className="sm-pb-icon-btn"
                              aria-label={tr('导出体裁「{0}」', pb.name)}
                              disabled={busy}
                              onClick={() => void handleExport(pb.id)}
                            >
                              <RiDownload2Line size={14} />
                            </button>
                          </Tooltip>
                          <Tooltip title={tr('重命名')}>
                            <button
                              type="button"
                              className="sm-pb-icon-btn"
                              aria-label={tr('重命名体裁「{0}」', pb.name)}
                              disabled={busy || studioRunning}
                              onClick={() => {
                                setRenameTarget({ id: pb.id, name: pb.name });
                                setRenameValue(pb.name);
                              }}
                            >
                              <RiEditLine size={14} />
                            </button>
                          </Tooltip>
                          <Tooltip title={tr('删除')}>
                            <button
                              type="button"
                              className="sm-pb-icon-btn sm-pb-icon-btn--danger"
                              aria-label={tr('删除体裁「{0}」', pb.name)}
                              disabled={busy || studioRunning}
                              onClick={() => handleDelete(pb)}
                            >
                              <RiDeleteBinLine size={14} />
                            </button>
                          </Tooltip>
                          <span className="sm-pb-actions-sep" aria-hidden="true" />
                        </>
                      )}

                      <button
                        type="button"
                        className="sm-pb-toggle"
                        aria-expanded={expanded}
                        aria-controls={specPanelId}
                        onClick={() => setExpandedId(expanded ? null : pb.id)}
                      >
                        <span>{expanded ? tr('收起') : tr('查看规范')}</span>
                        <RiArrowDownSLine
                          size={14}
                          className={`sm-pb-toggle__chev ${expanded ? 'is-open' : ''}`}
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  </div>

                  <p className="sm-pb-row__summary">{pb.summary}</p>

                  <div className="sm-pb-row__meta">
                    <span>{deliveryLabel}</span>
                    <span className="sm-pb-meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <span>{chromeLabel}</span>
                    {pairedStyle && (
                      <>
                        <span className="sm-pb-meta-sep" aria-hidden="true">
                          ·
                        </span>
                        <span>{tr('配对模板：{0}', pairedStyle.name)}</span>
                      </>
                    )}
                  </div>

                  {expanded && (
                    <div id={specPanelId} className="sm-pb-spec">
                      <div className="sm-pb-spec__bar">
                        <dl className="sm-pb-spec__params">
                          <div className="sm-pb-spec__param">
                            <dt>{tr('交付方式')}</dt>
                            <dd>{deliveryLabel}</dd>
                          </div>
                          <div className="sm-pb-spec__param">
                            <dt>{tr('页框版式')}</dt>
                            <dd>{chromeLabel}</dd>
                          </div>
                          <div className="sm-pb-spec__param">
                            <dt>{tr('标题上限')}</dt>
                            <dd className="sm-pb-num">{tr('≤ {0} 字', pb.titleMaxChars)}</dd>
                          </div>
                          <div className="sm-pb-spec__param">
                            <dt>{tr('底部结论条')}</dt>
                            <dd>{pb.requireConclusion ? tr('必填') : tr('按需')}</dd>
                          </div>
                        </dl>

                        <button
                          type="button"
                          className={`sm-pb-copy-btn ${isCopied ? 'is-copied' : ''}`}
                          onClick={() => handleCopySpec(pb)}
                        >
                          {isCopied ? <RiCheckLine size={12.5} /> : <RiFileCopyLine size={12.5} />}
                          <span>{isCopied ? tr('已复制') : tr('复制规范')}</span>
                        </button>
                      </div>

                      {pb.triggerKeywords && pb.triggerKeywords.length > 0 && (
                        <div className="sm-pb-spec__triggers">
                          <span className="sm-pb-spec__triggers-label">{tr('自动路由词')}</span>
                          <div className="sm-pb-spec__triggers-chips">
                            {pb.triggerKeywords.map((kw) => (
                              <span key={kw} className="sm-pb-kw-chip">
                                {kw}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="sm-pb-spec__body">
                        <PlaybookMarkdown markdown={pb.playbookMd} />
                      </div>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </section>

      {/* 导入冲突弹窗 */}
      <Modal
        rootClassName="settings-portal-scope"
        title={tr('本机已存在相同体裁包')}
        open={Boolean(conflict)}
        centered
        keyboard={!busy}
        maskClosable={!busy}
        closable={!busy}
        onCancel={() => !busy && setConflict(null)}
        width={440}
        destroyOnHidden
        footer={
          conflict ? (
            <div className="sm-pb-modal-footer">
              <Button disabled={busy} onClick={() => setConflict(null)}>
                {tr('取消')}
              </Button>
              <Button
                danger
                loading={busy}
                onClick={() => void handleResolveConflict('overwrite')}
              >
                {tr('覆盖原体裁包')}
              </Button>
              <Button
                type="primary"
                loading={busy}
                onClick={() => void handleResolveConflict('copy')}
              >
                {tr('保留两者（新建副本）')}
              </Button>
            </div>
          ) : null
        }
      >
        {conflict && (
          <p className="sm-pb-modal-desc">
            {tr('本地已有相同标识的自定义体裁包「')}<strong>{conflict.existingName}</strong>{tr('」。即将导入「')}
            <strong>{conflict.incomingName}</strong>{tr('」，请选择处理方式：')}
          </p>
        )}
      </Modal>

      {/* 重命名弹窗 */}
      <Modal
        rootClassName="settings-portal-scope"
        title={tr('重命名自定义体裁')}
        open={Boolean(renameTarget)}
        centered
        keyboard={!busy}
        maskClosable={!busy}
        closable={!busy}
        onCancel={() => !busy && setRenameTarget(null)}
        onOk={() => void handleConfirmRename()}
        okText={tr('保存')}
        cancelText={tr('取消')}
        confirmLoading={busy}
        okButtonProps={{
          disabled: !renameValue.trim() || renameValue.trim() === renameTarget?.name,
        }}
        width={400}
        destroyOnHidden
      >
        <div className="sm-pb-modal-field">
          <Input
            aria-label={tr('体裁名称')}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onPressEnter={(e) => {
              if (!e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                void handleConfirmRename();
              }
            }}
            placeholder={tr('请输入体裁名称')}
            maxLength={40}
            autoFocus
          />
        </div>
      </Modal>
    </div>
  );
}
