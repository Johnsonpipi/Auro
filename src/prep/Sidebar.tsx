import { tr } from '../../electron/i18n';
import { useUiLocale } from '../shared/useUiLocale';
import auroIcon from '../assets/auro.png';
import {
  RiAddCircleLine,
  RiAddLine,
  RiArchiveLine,
  RiArrowDownSLine,
  RiArrowRightSLine,
  RiCloseLine,
  RiCollapseVerticalLine,
  RiDeleteBinLine,
  RiExpandVerticalLine,
  RiFilePdf2Line,
  RiFilePpt2Line,
  RiFileTextLine,
  RiFilter3Line,
  RiFolderAddLine,
  RiFolderOpenLine,
  RiFolderTransferLine,
  RiImage2Line,
  RiLayoutGridLine,
  RiLoader4Line,
  RiMoreFill,
  RiPaletteLine,
  RiPictureInPicture2Line,
  RiPlayFill,
  RiPushpin2Line,
  RiSearchLine,
  RiSettings3Line,
  RiSparkling2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { Dropdown, Popover, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { formatShortcutHint } from '../../electron/shortcuts';
import type { PresentationInfo, ShortcutBindings } from '../../electron/types';
import { api } from '../api';
import { formatShortcutLabel } from '../shared/platform';
import { ProjectIcon } from './projects/ProjectIcon';
import { SidebarIcon } from './SidebarIcon';
import type { StudioAppearance, StudioThemeId } from './studio/studioTheme';
import './studio/studio-tokens.css';
import './sidebar-glass.css';

export type Page = 'wiki' | 'deck' | 'studio' | 'templates' | 'assets' | 'live';

export interface SideProposal {
  key: string;
  title: string;
  projectId: string | null;
  sourceKind: 'studio' | 'ppt' | 'pdf';
  studioId?: string;
  deckId?: string;
  sourcePath?: string;
  updatedAt?: string;
  openInfo?: PresentationInfo;
  slideCount: number;
  state: 'running' | 'ready' | 'open' | 'partial' | 'draft' | 'unsaved' | 'error';
  canPlay: boolean;
  canDelete: boolean;
  canMove: boolean;
}

export interface SideProjectNode {
  id: string;
  name: string;
  icon?: string;
  pinned?: boolean;
  busy?: boolean;
  proposals: SideProposal[];
}

// The bottom pod: calm truthful prompter & display-topology status.
export interface StatusSummary {
  tone: 'ok' | 'warn' | 'error' | 'busy' | 'idle';
  code?: 'mirror-fused' | 'no-stealth' | 'console-live' | 'hud-live' | 'ready';
  title: string;
  suffix?: string;
  detail: string;
}

interface Props {
  collapsed: boolean;
  showInlineCollapseToggle?: boolean;
  onToggleSidebar?(): void;
  appearance?: StudioAppearance;
  themeId?: StudioThemeId;
  contrastStyle?: CSSProperties;
  page: Page;
  inStudioWorkbench?: boolean;
  settingsOpen?: boolean;
  projects: SideProjectNode[];
  wikisLoaded?: boolean;
  uncategorizedProposals: SideProposal[];
  activeProjectId?: string | null;
  activeStudioId?: string | null;
  activeDeckId?: string | null;
  hasKey: boolean;
  listening: boolean;
  studioRunning?: boolean;
  wikiBusy?: boolean;
  inShow?: boolean;
  status: StatusSummary;
  statusPanel: ReactNode;
  statusOpen: boolean;
  shortcuts?: ShortcutBindings;
  onStatusOpenChange(open: boolean): void;
  onToggleHud(visible: boolean): void;
  onCollapseMini(): void;
  onNavigate(page: Page): void;
  onOpenProject(projectId: string): void;
  onQuickCreateProject(name: string): Promise<boolean | void>;
  onCreatePptInProject(projectId: string): void;
  onImportInProject(projectId: string | null): void;
  onTogglePinProject(projectId: string, nextPinned: boolean): void;
  onArchiveProject(projectId: string): void;
  onOpenProposal(proposal: SideProposal, surface?: 'studio' | 'deck'): void;
  onPlayProposal(proposal: SideProposal): void;
  onMoveProposal(proposal: SideProposal, targetProjectId: string | null): void;
  onDeleteProposal(proposal: SideProposal): void;
  onOpenSettings(): void;
  onOpenFile(): void;
  onOpenSearch(): void;
}

const COLLAPSED_PROJECTS_KEY = 'aside.sidebar.collapsedProjects';
const UNCAT_COLLAPSED_KEY = 'aside.sidebar.uncatCollapsed';
const UNCAT_PREVIEW_LIMIT = 5;

function readCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_PROJECTS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveCollapsedProjects(ids: Set<string>) {
  try {
    localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...ids]));
  } catch {
    /* ignore storage errors */
  }
}

function readUncatCollapsed(): boolean {
  try {
    return localStorage.getItem(UNCAT_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function saveUncatCollapsed(collapsed: boolean) {
  try {
    localStorage.setItem(UNCAT_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

const EMPTY_MENU: MenuProps = { items: [] };

export const Sidebar = memo(function Sidebar({
  collapsed,
  showInlineCollapseToggle = false,
  onToggleSidebar,
  appearance = 'light',
  themeId = 'default',
  contrastStyle,
  page,
  inStudioWorkbench = false,
  settingsOpen = false,
  projects,
  wikisLoaded = false,
  uncategorizedProposals,
  activeProjectId = null,
  activeStudioId = null,
  activeDeckId = null,
  hasKey,
  listening,
  studioRunning = false,
  wikiBusy = false,
  inShow,
  status,
  statusPanel,
  statusOpen,
  shortcuts,
  onStatusOpenChange,
  onToggleHud,
  onCollapseMini,
  onNavigate,
  onOpenProject,
  onQuickCreateProject,
  onCreatePptInProject,
  onImportInProject,
  onTogglePinProject,
  onArchiveProject,
  onOpenProposal,
  onPlayProposal,
  onMoveProposal,
  onDeleteProposal,
  onOpenSettings,
  onOpenFile,
  onOpenSearch,
}: Props) {
  useUiLocale();
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(readCollapsedProjects);
  const [uncatCollapsed, setUncatCollapsed] = useState<boolean>(readUncatCollapsed);
  const [uncatExpandedAll, setUncatExpandedAll] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [creatingProj, setCreatingProj] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [submittingProj, setSubmittingProj] = useState(false);

  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const [dragOverUncat, setDragOverUncat] = useState(false);
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [openProjMenuId, setOpenProjMenuId] = useState<string | null>(null);

  const navRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const newProjInputRef = useRef<HTMLInputElement>(null);

  // Use native `inert` when collapsed so focus cannot enter or linger inside the hidden sidebar.
  useEffect(() => {
    const el = navRef.current as (HTMLElement & { inert?: boolean }) | null;
    if (el) el.inert = collapsed;
  }, [collapsed]);

  const proposalByKey = useMemo(() => {
    const map = new Map<string, SideProposal>();
    for (const proj of projects) {
      for (const p of proj.proposals) map.set(p.key, p);
    }
    for (const p of uncategorizedProposals) map.set(p.key, p);
    return map;
  }, [projects, uncategorizedProposals]);

  useEffect(() => {
    if (!activeProjectId) return;
    setCollapsedIds((prev) => {
      if (!prev.has(activeProjectId)) return prev;
      const next = new Set(prev);
      next.delete(activeProjectId);
      saveCollapsedProjects(next);
      return next;
    });
  }, [activeProjectId]);

  // Prune deleted/archived project IDs from aside.sidebar.collapsedProjects once wikis have hydrated
  useEffect(() => {
    if (!wikisLoaded) return;
    const validIds = new Set(projects.map((p) => p.id));
    setCollapsedIds((prev) => {
      let hasStale = false;
      for (const id of prev) {
        if (!validIds.has(id)) {
          hasStale = true;
          break;
        }
      }
      if (!hasStale) return prev;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
      }
      saveCollapsedProjects(next);
      return next;
    });
  }, [wikisLoaded, projects]);

  const toggleProjectCollapsed = (projectId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      saveCollapsedProjects(next);
      return next;
    });
  };

  const toggleUncatCollapsed = () => {
    setUncatCollapsed((prev) => {
      const next = !prev;
      saveUncatCollapsed(next);
      return next;
    });
  };

  const anyProjectCollapsed = projects.some((p) => collapsedIds.has(p.id));
  const toggleAllExpanded = () => {
    const next = anyProjectCollapsed ? new Set<string>() : new Set(projects.map((p) => p.id));
    setCollapsedIds(next);
    saveCollapsedProjects(next);
  };

  const openSearch = (next?: boolean) => {
    const willOpen = typeof next === 'boolean' ? next : !searchOpen;
    setSearchOpen(willOpen);
    if (!willOpen) setQuery('');
    else requestAnimationFrame(() => searchInputRef.current?.focus());
  };

  const openQuickCreate = (next?: boolean) => {
    const willOpen = typeof next === 'boolean' ? next : !creatingProj;
    setCreatingProj(willOpen);
    if (willOpen) {
      setNewProjName('');
      requestAnimationFrame(() => newProjInputRef.current?.focus());
    }
  };

  const submittingProjRef = useRef(false);
  const submitQuickCreate = async () => {
    const trimmed = newProjName.trim();
    if (!trimmed || submittingProj || submittingProjRef.current) return;
    submittingProjRef.current = true;
    setSubmittingProj(true);
    try {
      const ok = await onQuickCreateProject(trimmed);
      if (ok !== false) {
        setCreatingProj(false);
        setNewProjName('');
      }
    } catch {
      /* keep user input intact on creation failure */
    } finally {
      submittingProjRef.current = false;
      setSubmittingProj(false);
    }
  };

  const q = query.trim().toLowerCase();

  const visibleProjects = useMemo(() => {
    if (!q) return projects.map((p) => ({ project: p, items: p.proposals }));
    return projects
      .map((p) => {
        const projMatches = p.name.toLowerCase().includes(q);
        const items = projMatches ? p.proposals : p.proposals.filter((item) => item.title.toLowerCase().includes(q));
        return projMatches || items.length > 0 ? { project: p, items } : null;
      })
      .filter((x): x is { project: SideProjectNode; items: SideProposal[] } => x !== null);
  }, [projects, q]);

  const visibleUncat = useMemo(() => {
    if (!q) return uncategorizedProposals;
    return uncategorizedProposals.filter((item) => item.title.toLowerCase().includes(q));
  }, [uncategorizedProposals, q]);

  const searchResultCount = useMemo(() => {
    if (!q) return 0;
    const projMatches = visibleProjects.reduce((acc, g) => acc + Math.max(1, g.items.length), 0);
    return projMatches + visibleUncat.length;
  }, [q, visibleProjects, visibleUncat]);

  const openFirstSearchResult = () => {
    if (!q) return;
    for (const g of visibleProjects) {
      if (g.items.length > 0 && !g.project.name.toLowerCase().includes(q)) {
        onOpenProposal(g.items[0]);
        openSearch(false);
        return;
      }
      onOpenProject(g.project.id);
      openSearch(false);
      return;
    }
    if (visibleUncat.length > 0) {
      onOpenProposal(visibleUncat[0]);
      openSearch(false);
    }
  };

  const isProposalActive = useCallback((item: SideProposal): boolean => {
    if (page === 'studio' && inStudioWorkbench) return Boolean(item.studioId && item.studioId === activeStudioId);
    return page === 'deck' && Boolean(item.deckId && item.deckId === activeDeckId);
  }, [page, inStudioWorkbench, activeStudioId, activeDeckId]);

  const activeUncatItem = useMemo(() => {
    const idx = uncategorizedProposals.findIndex(isProposalActive);
    return idx >= 0 ? { key: uncategorizedProposals[idx].key, index: idx } : null;
  }, [uncategorizedProposals, isProposalActive]);

  const lastAutoExpandedUncatKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const activeKey = activeUncatItem?.key ?? null;
    if (!activeKey) {
      lastAutoExpandedUncatKeyRef.current = null;
      return;
    }
    if (lastAutoExpandedUncatKeyRef.current === activeKey) return;
    lastAutoExpandedUncatKeyRef.current = activeKey;
    setUncatCollapsed(false);
    saveUncatCollapsed(false);
    if (activeUncatItem && activeUncatItem.index >= UNCAT_PREVIEW_LIMIT) {
      setUncatExpandedAll(true);
    }
  }, [activeUncatItem]);

  const clearDragState = () => {
    setDraggingKey(null);
    setDragOverProjectId(null);
    setDragOverUncat(false);
  };

  const draggingItem = draggingKey ? proposalByKey.get(draggingKey) : undefined;

  const buildProposalMenu = (item: SideProposal): MenuProps => {
    const moveTargets = projects.filter((p) => p.id !== item.projectId);
    const moveChildren: MenuProps['items'] = [
      ...moveTargets.map((p) => ({
        key: `move:${p.id}`,
        icon: <ProjectIcon icon={p.icon} size={13} />,
        label: p.name,
        onClick: () => onMoveProposal(item, p.id),
      })),
      ...(item.projectId
        ? [
            ...(moveTargets.length > 0 ? [{ type: 'divider' as const }] : []),
            {
              key: 'move:__none__',
              label: tr('移至未归类文稿'),
              onClick: () => onMoveProposal(item, null),
            },
          ]
        : []),
    ];

    const items: MenuProps['items'] = [
      ...(item.studioId
        ? [
            {
              key: 'open-studio',
              icon: <RiSparkling2Line size={14} />,
              label: tr('在 PPT 创作坊打开'),
              onClick: () => onOpenProposal(item, 'studio'),
            },
          ]
        : []),
      ...(item.deckId
        ? [
            {
              key: 'open-deck',
              icon: <RiFileTextLine size={14} />,
              label: tr('打开提词演练页'),
              onClick: () => onOpenProposal(item, 'deck'),
            },
          ]
        : []),
      ...(item.canPlay
        ? [
            {
              key: 'play',
              icon: <RiPlayFill size={14} />,
              label: tr('放映'),
              onClick: () => onPlayProposal(item),
            },
          ]
        : []),
      ...(item.canMove && moveChildren.length > 0
        ? [
            { type: 'divider' as const },
            {
              key: 'move',
              icon: <RiFolderTransferLine size={14} />,
              label: item.projectId ? tr('移动到其他项目') : tr('归入项目'),
              children: moveChildren,
            },
          ]
        : []),
      ...(item.canDelete
        ? [
            { type: 'divider' as const },
            {
              key: 'delete',
              danger: true,
              icon: <RiDeleteBinLine size={14} />,
              label: item.studioId ? tr('删除方案…') : tr('删除提词卡…'),
              onClick: () => onDeleteProposal(item),
            },
          ]
        : []),
    ];

    return { items };
  };

  const proposalHasMenu = (item: SideProposal): boolean => {
    if (item.studioId || item.deckId || item.canPlay || item.canDelete) return true;
    if (item.canMove && (projects.some((p) => p.id !== item.projectId) || Boolean(item.projectId))) return true;
    return false;
  };

  const buildProjectMenu = (project: SideProjectNode): MenuProps => ({
    items: [
      {
        key: 'open',
        icon: <RiFolderOpenLine size={14} />,
        label: tr('打开项目空间'),
        onClick: () => onOpenProject(project.id),
      },
      {
        key: 'new-ppt',
        icon: <RiAddLine size={14} />,
        label: tr('在本项目新建 PPT'),
        onClick: () => onCreatePptInProject(project.id),
      },
      {
        key: 'import',
        icon: <ImportTrayIcon size={14} />,
        label: tr('导入文稿到本项目…'),
        onClick: () => onImportInProject(project.id),
      },
      { type: 'divider' },
      {
        key: 'pin',
        icon: <RiPushpin2Line size={14} />,
        label: project.pinned ? tr('取消置顶') : tr('置顶项目'),
        onClick: () => onTogglePinProject(project.id, !project.pinned),
      },
      {
        key: 'archive',
        icon: <RiArchiveLine size={14} />,
        label: tr('归档项目'),
        onClick: () => onArchiveProject(project.id),
      },
    ],
  });

  const renderProposalRow = (item: SideProposal) => {
    const active = isProposalActive(item);
    const dragging = draggingKey === item.key;
    const hasMenu = proposalHasMenu(item);
    const menuOpen = openMenuKey === item.key;

    return (
      <li key={item.key} className="sb-ppt-li">
        <div
          draggable={item.canMove}
          className={`sb-ppt-row ${active ? 'is-active' : ''} ${dragging ? 'is-dragging' : ''} ${menuOpen ? 'is-menu-open' : ''}`}
          onContextMenu={(e) => {
            if (!hasMenu) return;
            e.preventDefault();
            setOpenMenuKey(item.key);
          }}
          onDragStart={(e) => {
            if (!item.canMove) return;
            setDraggingKey(item.key);
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/aside-proposal', item.key);
          }}
          onDragEnd={clearDragState}
        >
          <button
            type="button"
            className="sb-ppt-main"
            aria-current={active ? 'page' : undefined}
            title={item.canMove ? tr('{0}（可拖拽归类，右键查看更多）', item.title) : item.title}
            onClick={() => onOpenProposal(item)}
          >
            <ProposalSourceIcon kind={item.sourceKind} />
            <span className="sb-ppt-title">{item.title}</span>
          </button>

          <span className="sb-ppt-tail">
            <span className="sb-ppt-meta" aria-hidden="true">
              {item.state === 'running' ? (
                <span className="sb-pill sb-pill--busy">{tr('处理中')}</span>
              ) : item.slideCount > 0 ? (
                <span className="sb-pages">{tr('{0} 页', item.slideCount)}</span>
              ) : null}
            </span>
            {hasMenu && (
              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                open={menuOpen}
                onOpenChange={(v) => setOpenMenuKey(v ? item.key : null)}
                menu={menuOpen ? buildProposalMenu(item) : EMPTY_MENU}
              >
                <button
                  type="button"
                  className="sb-icon-btn sb-ppt-more"
                  aria-label={tr('「{0}」更多操作', item.title)}
                  onClick={(e) => e.stopPropagation()}
                >
                  <RiMoreFill size={13} />
                </button>
              </Dropdown>
            )}
          </span>
        </div>
      </li>
    );
  };

  const inNewPptHub = page === 'studio' && !inStudioWorkbench;
  const inProjectsOverview = page === 'wiki' && !activeProjectId;

  return (
    <nav
      ref={navRef}
      className={`sidebar sidebar--glass studio-theme-scope ${collapsed ? 'sidebar--collapsed' : ''}`}
      data-appearance={appearance}
      data-theme-id={themeId}
      style={contrastStyle}
      aria-label={tr('主导航')}
      aria-hidden={collapsed || undefined}
    >
      {/* Unified single-row Titlebar Header: macOS leaves left inset for traffic lights + floating toggle;
          Windows (Plan A) aligns Auro brand flush-left and places import + collapse toggle on the right. */}
      <header className="sb-header drag">
        <button
          type="button"
          className="sb-brand-btn no-drag"
          title={api.isDevProfile ? tr('Auro Dev · 回到首页') : tr('回到首页')}
          onClick={() => onNavigate('studio')}
        >
          <img className="sb-logo" src={auroIcon} alt="" />
          <span className="sb-brand-name">{api.isDevProfile ? 'Dev' : 'Auro'}</span>
        </button>
        <div className="sb-header-actions no-drag">
          <Tooltip title={tr('全局搜索 · {0}', formatShortcutLabel('⌘K'))} placement="bottom">
            <button
              type="button"
              className="sb-icon-btn sb-header-action"
              aria-label={tr('全局搜索')}
              aria-haspopup="dialog"
              onClick={onOpenSearch}
            >
              <RiSearchLine size={14.5} />
            </button>
          </Tooltip>
          <Tooltip title={tr('导入本地演示文稿（.pptx / .pdf）')} placement="bottom">
            <button type="button" className="sb-icon-btn sb-header-action sb-header-import" onClick={onOpenFile} aria-label={tr('导入演示文稿')}>
              <ImportTrayIcon size={14.5} />
            </button>
          </Tooltip>
          {showInlineCollapseToggle && onToggleSidebar && (
            <Tooltip title={tr('收起侧边栏')} placement="bottom" mouseEnterDelay={0.35}>
              <button
                type="button"
                className="sb-icon-btn sb-header-action sb-header-collapse"
                onClick={onToggleSidebar}
                aria-label={tr('收起侧边栏')}
                aria-expanded={!collapsed}
              >
                <SidebarIcon size={15.5} />
              </button>
            </Tooltip>
          )}
        </div>
      </header>

      {/* Primary Navigation: 4 Symmetrical Full-Width Rows */}
      <div className="sb-top-actions">
        {searchOpen && (
          <div className="sb-search-wrap">
            <RiSearchLine size={13} className="sb-search-prefix" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              className="sb-search-input"
              placeholder={tr('过滤项目或 PPT…')}
              aria-label={tr('过滤项目或 PPT')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  openSearch(false);
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  openFirstSearchResult();
                }
              }}
            />
            {q && (
              <span className="sb-search-count" aria-live="polite">
                {searchResultCount}
              </span>
            )}
            {query && (
              <button
                type="button"
                className="sb-search-clear"
                aria-label={tr('清除搜索')}
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <RiCloseLine size={13} />
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          className={`sb-nav-row ${inNewPptHub ? 'is-active' : ''}`}
          aria-current={inNewPptHub ? 'page' : undefined}
          onClick={() => onNavigate('studio')}
        >
          <RiAddCircleLine size={15.5} className="sb-nav-icon" />
          <span className="sidebar__label">{tr('新建 PPT')}</span>
          {studioRunning && !activeStudioId && (
            <RiLoader4Line size={13} className="spin deck-dot--running" aria-label={tr('创作坊生成中')} />
          )}
        </button>

        <button
          type="button"
          className={`sb-nav-row ${inProjectsOverview ? 'is-active' : ''}`}
          aria-current={inProjectsOverview ? 'page' : undefined}
          onClick={() => onNavigate('wiki')}
        >
          <RiLayoutGridLine size={15.5} className="sb-nav-icon" />
          <span className="sidebar__label">{tr('项目空间')}</span>
        </button>

        <button
          type="button"
          className={`sb-nav-row ${page === 'templates' ? 'is-active' : ''}`}
          aria-current={page === 'templates' ? 'page' : undefined}
          onClick={() => onNavigate('templates')}
        >
          <RiPaletteLine size={15.5} className="sb-nav-icon" />
          <span className="sidebar__label">{tr('模板库')}</span>
        </button>

        <button
          type="button"
          className={`sb-nav-row ${page === 'assets' ? 'is-active' : ''}`}
          aria-current={page === 'assets' ? 'page' : undefined}
          onClick={() => onNavigate('assets')}
        >
          <RiImage2Line size={15.5} className="sb-nav-icon" />
          <span className="sidebar__label">{tr('资源库')}</span>
        </button>

        <button
          type="button"
          className={`sb-nav-row ${page === 'live' ? 'is-active' : ''}`}
          aria-current={page === 'live' ? 'page' : undefined}
          onClick={() => onNavigate('live')}
        >
          <RiVoiceprintLine size={15.5} className="sb-nav-icon" />
          <span className="sidebar__label">{tr('会议助手')}</span>
          {listening && (
            <span className="sidebar__live-pill" aria-label={tr('会议录音进行中')}>
              <i />
              {tr('录音')}
            </span>
          )}
        </button>
      </div>

      {/* Scrollable Tree: Projects (+ nested PPTs) & Uncategorized PPTs at bottom */}
      <div className="sidebar__scroll sb-tree-scroll">
        {/* Section 1: Projects */}
        <section className="sb-section">
          <div className="sb-sec-head">
            <button
              type="button"
              className="sb-sec-title-btn"
              title={tr('查看全部方案与项目空间')}
              onClick={() => onNavigate('wiki')}
            >
              <span>{tr('项目')}</span>
              {wikiBusy ? (
                <RiLoader4Line size={11} className="spin deck-dot--running" aria-label={tr('项目资料编译中')} />
              ) : projects.length > 0 ? (
                <span className="sb-sec-count">{projects.length}</span>
              ) : null}
            </button>
            <div className="sb-sec-tools">
              <Tooltip title={tr('筛选侧栏项目和文稿')} placement="top">
                <button
                  type="button"
                  className={`sb-icon-btn ${searchOpen ? 'is-on' : ''}`}
                  aria-label={tr('筛选侧栏项目和文稿')}
                  aria-pressed={searchOpen}
                  onClick={() => openSearch()}
                >
                  <RiFilter3Line size={13} />
                </button>
              </Tooltip>
              {projects.length > 0 && (
                <Tooltip title={anyProjectCollapsed ? tr('展开全部项目') : tr('折叠全部项目')} placement="top">
                  <button
                    type="button"
                    className="sb-icon-btn"
                    aria-label={anyProjectCollapsed ? tr('展开全部项目') : tr('折叠全部项目')}
                    onClick={toggleAllExpanded}
                  >
                    {anyProjectCollapsed ? <RiExpandVerticalLine size={13} /> : <RiCollapseVerticalLine size={13} />}
                  </button>
                </Tooltip>
              )}
              <Tooltip title={tr('新建项目')} placement="right">
                <button
                  type="button"
                  className="sb-icon-btn"
                  aria-label={tr('新建项目')}
                  onClick={() => openQuickCreate()}
                >
                  <RiFolderAddLine size={14} />
                </button>
              </Tooltip>
            </div>
          </div>

          {creatingProj && (
            <div className="sb-quick-proj">
              <input
                ref={newProjInputRef}
                type="text"
                className="sb-quick-proj__input"
                placeholder={tr('输入项目名称，回车创建…')}
                aria-label={tr('新项目名称')}
                value={newProjName}
                disabled={submittingProj}
                maxLength={60}
                onChange={(e) => setNewProjName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitQuickCreate();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    openQuickCreate(false);
                  }
                }}
              />
              <button
                type="button"
                className="sb-quick-proj__ok"
                disabled={!newProjName.trim() || submittingProj}
                onClick={() => void submitQuickCreate()}
              >
                {tr('创建')}
              </button>
            </div>
          )}

          <div className="sb-projects-tree">
            {visibleProjects.map(({ project, items }) => {
              const isProjActive = page === 'wiki' && activeProjectId === project.id;
              const isExpanded = q ? true : !collapsedIds.has(project.id);
              const hasRunningChild = project.busy || items.some((i) => i.state === 'running');
              const isDragOver = dragOverProjectId === project.id;
              const canAcceptDrop = Boolean(draggingItem && draggingItem.projectId !== project.id);

              const isProjMenuOpen = openProjMenuId === project.id;

              return (
                <div key={project.id} className="sb-proj-group">
                  <div
                    className={`sb-proj-row ${isProjActive ? 'is-active' : ''} ${isDragOver ? 'is-drag-over' : ''} ${canAcceptDrop ? 'is-drop-ready' : ''} ${isProjMenuOpen ? 'is-menu-open' : ''}`}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setOpenProjMenuId(project.id);
                    }}
                    onDragOver={(e) => {
                      if (!canAcceptDrop) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverProjectId !== project.id) setDragOverProjectId(project.id);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        if (dragOverProjectId === project.id) setDragOverProjectId(null);
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const key = draggingKey || e.dataTransfer.getData('text/aside-proposal');
                      const dragged = key ? proposalByKey.get(key) : undefined;
                      clearDragState();
                      if (dragged && dragged.projectId !== project.id) {
                        onMoveProposal(dragged, project.id);
                      }
                    }}
                  >
                    <button
                      type="button"
                      className="sb-proj-main"
                      aria-current={isProjActive ? 'page' : undefined}
                      title={tr('{0}（点击进入项目空间，可将 PPT 拖到此处归类）', project.name)}
                      onClick={() => onOpenProject(project.id)}
                    >
                      <ProjectIcon icon={project.icon} size={14.5} className="sb-proj-icon" />
                      <span className="sb-proj-name">{project.name}</span>
                      {project.pinned && (
                        <RiPushpin2Line size={11} className="sb-proj-pin" aria-label={tr('已置顶')} />
                      )}
                      {hasRunningChild && <span className="sb-proj-live-dot" aria-label={tr('处理中')} />}
                    </button>
                    <Tooltip title={tr('在「{0}」内新建 PPT', project.name)} placement="top">
                      <button
                        type="button"
                        className="sb-icon-btn sb-proj-add"
                        aria-label={tr('在「{0}」内新建 PPT', project.name)}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCreatePptInProject(project.id);
                        }}
                      >
                        <RiAddLine size={13} />
                      </button>
                    </Tooltip>
                    <Dropdown
                      trigger={['click']}
                      placement="bottomRight"
                      open={isProjMenuOpen}
                      onOpenChange={(v) => setOpenProjMenuId(v ? project.id : null)}
                      menu={isProjMenuOpen ? buildProjectMenu(project) : EMPTY_MENU}
                    >
                      <button
                        type="button"
                        className="sb-icon-btn sb-proj-more"
                        aria-label={tr('「{0}」更多操作', project.name)}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <RiMoreFill size={13} />
                      </button>
                    </Dropdown>
                    <button
                      type="button"
                      className={`sb-icon-btn sb-proj-chev ${isExpanded ? 'is-open' : ''}`}
                      aria-label={isExpanded ? tr('折叠「{0}」', project.name) : tr('展开「{0}」', project.name)}
                      aria-expanded={isExpanded}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleProjectCollapsed(project.id);
                      }}
                    >
                      <RiArrowDownSLine size={13.5} />
                    </button>
                  </div>

                  {isExpanded && (
                    <ul className="sidebar__list sb-proj-children">
                      {items.length > 0 ? (
                        items.map((item) => renderProposalRow(item))
                      ) : (
                        <li>
                          <button
                            type="button"
                            className="sb-proj-empty"
                            onClick={() => onCreatePptInProject(project.id)}
                          >
                            {tr('暂无 PPT · 点击新建')}
                          </button>
                        </li>
                      )}
                    </ul>
                  )}
                </div>
              );
            })}

            {projects.length === 0 && !creatingProj && !q && (
              <button
                type="button"
                className="sb-nav-row sb-new-proj-row"
                onClick={() => openQuickCreate(true)}
              >
                <RiAddLine size={14} className="sb-nav-icon" />
                <span className="sidebar__label">{tr('新建首个项目…')}</span>
              </button>
            )}

            {q && visibleProjects.length === 0 && (
              <div className="sb-empty-line">{tr('无匹配的项目')}</div>
            )}
          </div>
        </section>

        {/* Section 2: Uncategorized PPTs (at bottom) */}
        <section
          className={`sb-section sb-uncat-section ${dragOverUncat ? 'is-drag-over' : ''}`}
          onDragOver={(e) => {
            if (!draggingItem || draggingItem.projectId === null) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (!dragOverUncat) setDragOverUncat(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              if (dragOverUncat) setDragOverUncat(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            const key = draggingKey || e.dataTransfer.getData('text/aside-proposal');
            const dragged = key ? proposalByKey.get(key) : undefined;
            clearDragState();
            if (dragged && dragged.projectId !== null) {
              onMoveProposal(dragged, null);
            }
          }}
        >
          <div className="sb-sec-head">
            <button
              type="button"
              className="sb-sec-title-btn"
              aria-expanded={q ? true : !uncatCollapsed}
              title={uncatCollapsed ? tr('展开未归类文稿') : tr('折叠未归类文稿')}
              onClick={toggleUncatCollapsed}
            >
              <span>{tr('未归类文稿')}</span>
              {uncategorizedProposals.length > 0 && (
                <span className="sb-sec-count">{uncategorizedProposals.length}</span>
              )}
              <RiArrowDownSLine
                size={12.5}
                className={`sb-sec-chev ${q || !uncatCollapsed ? 'is-open' : ''}`}
                aria-hidden="true"
              />
            </button>
            <Tooltip title={tr('导入未归类文稿（.pptx / .pdf）')} placement="right">
              <button
                type="button"
                className="sb-icon-btn"
                aria-label={tr('导入未归类文稿')}
                onClick={onOpenFile}
              >
                <RiAddLine size={14} />
              </button>
            </Tooltip>
          </div>

          {(q || !uncatCollapsed || dragOverUncat) && (
            <ul className="sidebar__list sb-uncat-list">
              {(q || uncatExpandedAll ? visibleUncat : visibleUncat.slice(0, UNCAT_PREVIEW_LIMIT)).map((item) =>
                renderProposalRow(item),
              )}
              {!q && visibleUncat.length > UNCAT_PREVIEW_LIMIT && (
                <li className="sb-ppt-li">
                  <button
                    type="button"
                    className="sb-show-more-btn"
                    onClick={() => setUncatExpandedAll((v) => !v)}
                  >
                    {uncatExpandedAll
                      ? tr('收起部分未归类文稿')
                      : tr('展开显示其余 {0} 份', visibleUncat.length - UNCAT_PREVIEW_LIMIT)}
                  </button>
                </li>
              )}
              {visibleUncat.length === 0 && (
                <li className="sb-empty-line">
                  {dragOverUncat
                    ? tr('松手移至未归类文稿')
                    : q
                      ? tr('无匹配的未归类文稿')
                      : tr('暂无未归类文稿')}
                </li>
              )}
            </ul>
          )}
        </section>
      </div>

      {/* Whisper-quiet Compact Footer: Calm Status Pill + Settings / Mini */}
      <footer className="sb-foot">
        {(() => {
          const kToggle = formatShortcutLabel(formatShortcutHint(shortcuts, 'hud.toggle'));
          const isHudLive = status.code === 'hud-live';
          const isConsoleLive = status.code === 'console-live';
          return (
            <div className={`sb-stealth sb-stealth--${status.tone} ${statusOpen ? 'is-open' : ''}`}>
              <Popover
                open={statusOpen}
                onOpenChange={onStatusOpenChange}
                trigger="click"
                destroyOnHidden
                placement="rightBottom"
                content={statusPanel}
                arrow={false}
              >
                <span className="sb-stealth__pop-anchor">
                  <Tooltip title={statusOpen ? null : status.detail} placement="topLeft" open={statusOpen ? false : undefined}>
                    <button
                      type="button"
                      className="sb-stealth__trigger"
                      aria-haspopup="dialog"
                      aria-expanded={statusOpen}
                      aria-label={`${status.title}${status.suffix ? ` · ${status.suffix}` : ''}${tr('，')}${status.detail}`}
                    >
                      {status.tone === 'busy' ? (
                        <RiLoader4Line size={12} className="spin sb-stealth__spin" />
                      ) : (
                        <span className={`sb-stealth__dot sb-stealth__dot--${status.tone}`} aria-hidden="true" />
                      )}
                      <span className="sb-stealth__label">
                        <span>{status.title}</span>
                        {status.suffix && <span className="sb-stealth__suffix"> · {status.suffix}</span>}
                      </span>
                      {!isHudLive && !isConsoleLive && (
                        <RiArrowRightSLine size={14} className="sb-stealth__chev" aria-hidden="true" />
                      )}
                    </button>
                  </Tooltip>
                </span>
              </Popover>
              {isHudLive && (
                <Tooltip
                  title={kToggle ? tr('隐藏顶部浮窗 · {0}', kToggle) : tr('隐藏顶部浮窗')}
                  placement="top"
                >
                  <button
                    type="button"
                    className="sb-stealth__action"
                    aria-label={tr('隐藏顶部浮窗')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleHud(false);
                    }}
                  >
                    <RiCloseLine size={13} />
                  </button>
                </Tooltip>
              )}
              {isConsoleLive && (
                <Tooltip
                  title={kToggle ? tr('收起主窗口，切回演讲工作台（{0} 隐藏）', kToggle) : tr('收起主窗口，切回演讲工作台')}
                  placement="top"
                >
                  <button
                    type="button"
                    className="sb-stealth__action sb-stealth__action--text"
                    aria-label={tr('切回演讲工作台')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCollapseMini();
                    }}
                  >
                    {tr('切回')}
                  </button>
                </Tooltip>
              )}
            </div>
          );
        })()}

        <div className="sb-foot-bar">
          <Tooltip title={hasKey ? tr('设置 · {0}', formatShortcutLabel('⌘,')) : tr('设置 · 尚未配置模型 API Key')} placement="top">
            <button
              type="button"
              className={`sb-foot-link ${settingsOpen ? 'is-on' : ''}`}
              aria-label={tr('设置')}
              aria-pressed={settingsOpen || undefined}
              onClick={onOpenSettings}
            >
              <RiSettings3Line size={14} />
              <span>{tr('设置')}</span>
              {!hasKey && <span className="sidebar__todo" aria-label={tr('尚未配置 API Key')} />}
            </button>
          </Tooltip>

          <Tooltip title={tr('收起为放映小窗，适配外部软件与会议')} placement="top">
            <button
              type="button"
              className={`sb-foot-link sb-foot-link--mini ${inShow ? 'is-showing' : ''}`}
              aria-label={tr('放映小窗')}
              onClick={onCollapseMini}
            >
              <RiPictureInPicture2Line size={14} />
              <span>{tr('小窗')}</span>
            </button>
          </Tooltip>
        </div>
      </footer>
    </nav>
  );
});

function ProposalSourceIcon({ kind }: { kind: SideProposal['sourceKind'] }) {
  if (kind === 'studio') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="sb-src-icon sb-src-icon--studio"
        aria-hidden="true"
      >
        <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
        <path d="M7 10h6M7 14h4" />
        <rect x="15" y="9.5" width="3.5" height="5" rx="0.8" fill="currentColor" stroke="none" opacity="0.35" />
      </svg>
    );
  }
  if (kind === 'pdf') return <RiFilePdf2Line size={13} className="sb-src-icon sb-src-icon--pdf" aria-hidden="true" />;
  return <RiFilePpt2Line size={13} className="sb-src-icon sb-src-icon--ppt" aria-hidden="true" />;
}

function ImportTrayIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3.5v11" />
      <path d="M8 10.5l4 4 4-4" />
      <path d="M4 14.5v2.5a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-2.5" />
    </svg>
  );
}
