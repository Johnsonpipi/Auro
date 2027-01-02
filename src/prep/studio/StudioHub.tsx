import { formatShortcutLabel } from '../../shared/platform';
import { tr, uiLocale } from '../../../electron/i18n';
import {
  RiAddLine,
  RiArrowDownSLine,
  RiArrowUpLine,
  RiAttachment2,
  RiCheckLine,
  RiCloseLine,
  RiFolder3Line,
  RiGlobalLine,
  RiImage2Line,
  RiLoader4Line,
  RiPaletteLine,
  RiSearchLine,
  RiStarFill,
  RiStarLine,
} from '@remixicon/react';
import { App as AntApp, Tooltip } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileDropHint } from '../shared/FileDropHint';
import { useStudioFileDrop } from './useStudioFileDrop';
import { useDeckSlash } from './useDeckSlash';
import type {
  AssetSummary,
  DeckPlaybookCatalogItem,
  DeckPlaybookId,
  LlmProfileView,
  LlmSettingsView,
  PptStyleId,
  StudioAgentSettingsView,
  StudioAssetRef,
  StudioHubAttachment,
  StudioProjectSummary,
  StudioStartFromHubParams,
  StyleCatalog,
  WikiSummary,
} from '../../../electron/types';
export type { StudioHubAttachment, StudioStartFromHubParams };
import { api } from '../../api';
import { useOptionalAssetLibraryContext } from '../assets/AssetLibraryContext';
import { assetToHubAttachment, assetToStudioRef, resolveSafeAssetUrl } from '../assets/assetUrl';
import { resolveBrandDefaultsForWiki } from '../assets/useAssetLibrary';
import { LazyAssetPickerModal as AssetPickerModal } from './LazyAssetPickerModal';
import { useLazyAssetMention as useAssetMention } from './useLazyAssetMention';
import './studio-hub.css';
import { ProjectIcon } from '../projects/ProjectIcon';
import { ApiKeyChip, describeMissingEngine } from '../shared/ApiKeyNotice';
import { SegmentedTabs } from '../shared/OverviewControls';
import { TopbarPageIcon } from '../shared/TopbarPageIcon';
import { TopbarMiniButton } from '../TopbarMiniButton';
import {
  deleteSession,
  isBoolean,
  isNullableString,
  PERSIST_KEYS,
  SESSION_KEYS,
  studioHubDraftKey,
  usePersistedState,
  useSessionState,
} from '../statePersist';
import {
  InlineAttachmentEditor,
  type InlineAttachmentEditorHandle,
} from './InlineAttachmentEditor';
import { StudioModelPicker } from './StudioModelPicker';
import { type StudioThemeState } from './studioTheme';

const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB safety limit for base64 clipboard images

export interface StudioProjectCover {
  kicker?: string;
  headline?: string;
  conclusion?: string;
  outlineTitles?: string[];
}

export type StudioProjectSummaryCompat = StudioProjectSummary & {
  deckVersion?: number;
  hasDeckHtml?: boolean;
  cover?: StudioProjectCover;
};

type StudioHubMode = 'deck' | 'template';

interface StudioHubDraft {
  prompt: string;
  playbookId?: DeckPlaybookId;
  attachments: StudioHubAttachment[];
}

const EMPTY_HUB_DRAFT: StudioHubDraft = { prompt: '', attachments: [] };

const HUB_DECK_STARTERS: Array<{ label: string; template: string }> = [
  {
    get label() { return tr('售前方案汇报'); },
    get template() { return tr('面向客户业务负责人准备一份《…》售前汇报，约 15 分钟。'); },
  },
  {
    get label() { return tr('立项与预算评审'); },
    get template() { return tr('面向评审专家梳理一份《…》立项汇报，突出量化收益与落地里程碑。'); },
  },
  {
    get label() { return tr('按文档提炼大纲'); },
    get template() { return tr('根据我上传的文档，提炼一份约 12 页的汇报大纲。'); },
  },
];

const HUB_TEMPLATE_STARTERS: Array<{ label: string; template: string }> = [
  {
    get label() { return tr('从参考 PDF 提取'); },
    get template() { return tr('按我上传的 PDF 视觉风格与栅格体系，提取一套 10~12 页通用汇报模板。'); },
  },
  {
    get label() { return tr('从 HTML / 截图复刻'); },
    get template() { return tr('提取这份参考页面的色彩、字体与版式规范，生成可复用的模板套件。'); },
  },
  {
    get label() { return tr('按品牌色从零设计'); },
    get template() { return tr('设计一套极简黑白瑞士网格风格的科技汇报模板，强调留白与数据层级。'); },
  },
];

const FALLBACK_STYLES: Array<{
  id: PptStyleId;
  name: string;
  accentColor: string;
  pageBg: string;
  palette: string[];
  source?: 'builtin' | 'custom';
}> = [
  {
    id: 'cobalt-white',
    get name() { return tr('钴蓝极白 · 科技白皮书'); },
    accentColor: '#1B1AB4',
    pageBg: '#FFFFFF',
    palette: ['#1B1AB4', '#040A68', '#5262FF'],
    source: 'builtin',
  },
  {
    id: 'obsidian-editorial',
    get name() { return tr('曜石黑 · 瑞士编辑极简'); },
    accentColor: '#0A0A0A',
    pageBg: '#FFFFFF',
    palette: ['#0A0A0A', '#262626', '#595959'],
    source: 'builtin',
  },
  {
    id: 'teal-paper',
    get name() { return tr('青黛纸白 · 智研编辑'); },
    accentColor: '#20808D',
    pageBg: '#FBFBF8',
    palette: ['#20808D', '#13343B', '#38B2AC'],
    source: 'builtin',
  },
  {
    id: 'ink-grid',
    get name() { return tr('墨黑极简 · 瑞士网格'); },
    accentColor: '#141517',
    pageBg: '#FFFFFF',
    palette: ['#141517', '#1E1F21', '#8A8D91'],
    source: 'builtin',
  },
  {
    id: 'violet-pioneer',
    get name() { return tr('电光紫 · 黑白先锋咨询'); },
    accentColor: '#A100FF',
    pageBg: '#FFFFFF',
    palette: ['#A100FF', '#7500C0', '#000000'],
    source: 'builtin',
  },
  {
    id: 'vitality-green',
    get name() { return tr('锐黑生机绿 · 科技趋势报告'); },
    accentColor: '#76BC21',
    pageBg: '#FFFFFF',
    palette: ['#76BC21', '#0D0E10', '#2896C8'],
    source: 'builtin',
  },
  {
    id: 'soft-glow-editorial',
    get name() { return tr('柔光编辑 · 年度趋势洞察'); },
    accentColor: '#19A1B1',
    pageBg: '#F6F3EE',
    palette: ['#19A1B1', '#282A27', '#B084E6'],
    source: 'builtin',
  },
  {
    id: 'cobalt-risograph',
    get name() { return tr('电光蓝 · 暖米纸编辑网格'); },
    accentColor: '#0E3BFA',
    pageBg: '#EFEAE2',
    palette: ['#0E3BFA', '#141210', '#FF7326'],
    source: 'builtin',
  },
];

const DEFAULT_STYLE_SWATCHES = ['#1B1AB4', '#040A68', '#EAEBF9'];

function cleanRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export function formatRelativeTime(iso: string): string {
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return tr('刚刚');
  const diffMs = Date.now() - ts;
  const minutes = Math.round(diffMs / 60000);
  if (minutes < 1) return tr('刚刚');
  if (minutes < 60) return tr('{0} 分钟前', minutes);
  if (minutes < 24 * 60) return tr('{0} 小时前', Math.round(minutes / 60));

  const now = new Date();
  const target = new Date(ts);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    target.getFullYear() === yesterday.getFullYear() &&
    target.getMonth() === yesterday.getMonth() &&
    target.getDate() === yesterday.getDate()
  ) {
    return tr('昨天');
  }
  if (target.getFullYear() === now.getFullYear()) {
    return tr('{0} 月 {1} 日', target.getMonth() + 1, target.getDate());
  }
  return tr('{0} 年 {1} 月 {2} 日', target.getFullYear(), target.getMonth() + 1, target.getDate());
}

export interface StudioHubProps {
  projects: StudioProjectSummary[];
  playbooks?: DeckPlaybookCatalogItem[];
  catalogs: StyleCatalog[];
  wikis?: WikiSummary[];
  wikisLoaded?: boolean;
  preferredStyle: PptStyleId;
  hasKey: boolean;
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
  inShow?: boolean;
  sidebarCollapsed?: boolean;
  running: boolean;
  runningTitle?: string;
  studioTheme: StudioThemeState;
  onPreferredStyleChange(styleId: PptStyleId): void;
  onCollapseMini?(): void;
  onOpenSettings(): void;
  onOpenTemplates?(): void;
  onStartedFromHub(projectId: string): void;
  onOpenProject(projectId: string): Promise<void> | void;
  onResumeRunning?(): void;
}

export function StudioHub({
  catalogs,
  playbooks,
  wikis = [],
  wikisLoaded = false,
  preferredStyle,
  hasKey,
  llmModel,
  llmSettings,
  llmProfiles,
  activeLlmProfileId,
  studioAgent,
  inShow,
  sidebarCollapsed = false,
  running,
  runningTitle,
  studioTheme,
  onPreferredStyleChange,
  onCollapseMini,
  onOpenSettings,
  onOpenTemplates,
  onStartedFromHub,
  onOpenProject,
  onResumeRunning,
}: StudioHubProps) {
  const { message } = AntApp.useApp();

  const [hubMode, setHubMode] = useSessionState<StudioHubMode>(SESSION_KEYS.studioHubMode, 'deck');
  const [selectedWikiId, setSelectedWikiId] = usePersistedState<string | null>(
    PERSIST_KEYS.studioHubWikiId,
    null,
    { validate: isNullableString },
  );
  const [webSearch, setWebSearch] = usePersistedState<boolean>(
    PERSIST_KEYS.studioWebSearch,
    false,
    { validate: isBoolean },
  );
  const hubDraftKey = studioHubDraftKey(selectedWikiId);
  const [hubDraft, setHubDraft] = useSessionState<StudioHubDraft>(
    hubDraftKey,
    EMPTY_HUB_DRAFT,
  );
  const { prompt, attachments } = hubDraft;
  const setPrompt = useCallback(
    (next: string | ((prev: string) => string)) => {
      setHubDraft((cur) => {
        const val = typeof next === 'function' ? next(cur.prompt) : next;
        return val === cur.prompt ? cur : { ...cur, prompt: val };
      });
    },
    [setHubDraft],
  );
  const setAttachments = useCallback(
    (next: StudioHubAttachment[] | ((prev: StudioHubAttachment[]) => StudioHubAttachment[])) => {
      setHubDraft((cur) => {
        const val = typeof next === 'function' ? next(cur.attachments) : next;
        return val === cur.attachments ? cur : { ...cur, attachments: val };
      });
    },
    [setHubDraft],
  );
  const clearHubDraft = useCallback(
    (targetKey?: string) => {
      deleteSession(targetKey ?? hubDraftKey);
    },
    [hubDraftKey],
  );
  const justCreatedWikiIdRef = useRef<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [assetPickerOpen, setAssetPickerOpen] = useState(false);
  const [brandDefaultsEnabled, setBrandDefaultsEnabled] = useState(true);
  const [styleMenuOpen, setStyleMenuOpen] = useState(false);
  const [styleActiveIdx, setStyleActiveIdx] = useState(0);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectActiveIdx, setProjectActiveIdx] = useState(0);
  const [projectQuery, setProjectQuery] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [savingNewProject, setSavingNewProject] = useState(false);

  const editorRef = useRef<InlineAttachmentEditorHandle>(null);
  const styleMenuWrapRef = useRef<HTMLDivElement>(null);
  const styleTriggerRef = useRef<HTMLButtonElement>(null);
  const styleMenuRef = useRef<HTMLDivElement>(null);
  const projectMenuWrapRef = useRef<HTMLDivElement>(null);
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const projectListRef = useRef<HTMLDivElement>(null);
  const projectSearchRef = useRef<HTMLInputElement>(null);
  const newProjectInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const styleOptions = useMemo(() => {
    const base = catalogs.length > 0 ? catalogs : FALLBACK_STYLES;
    return base.map((c) => {
      const rawPalette =
        'palette' in c && Array.isArray(c.palette)
          ? c.palette.filter((hex): hex is string => typeof hex === 'string' && hex.trim().length > 0)
          : [];
      const accent = typeof c.accentColor === 'string' && c.accentColor.trim() ? c.accentColor : '#1A56C2';
      const pageBg = 'pageBg' in c && typeof c.pageBg === 'string' && c.pageBg.trim() ? c.pageBg : '#FFFFFF';
      const palette = rawPalette.length > 0 ? rawPalette.slice(0, 3) : [accent, pageBg];
      return {
        id: c.id,
        name: c.name,
        palette,
        layoutCount: 'layouts' in c && Array.isArray(c.layouts) ? c.layouts.length : 0,
        isCustom: 'source' in c && c.source === 'custom',
      };
    });
  }, [uiLocale(), catalogs]);

  const currentStyle = useMemo(
    () => styleOptions.find((s) => s.id === preferredStyle) ?? styleOptions[0],
    [styleOptions, preferredStyle],
  );
  const currentStyleSwatches =
    currentStyle && currentStyle.palette.length > 0 ? currentStyle.palette : DEFAULT_STYLE_SWATCHES;

  const activeWikis = useMemo(() => wikis.filter((w) => !w.archived), [wikis]);

  const filteredWikis = useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    if (!q) return activeWikis;
    return activeWikis.filter((w) => w.name.toLowerCase().includes(q));
  }, [activeWikis, projectQuery]);

  const selectedWiki = useMemo(
    () => (selectedWikiId ? wikis.find((w) => w.id === selectedWikiId && !w.archived) ?? null : null),
    [wikis, selectedWikiId],
  );

  const assetLib = useOptionalAssetLibraryContext();
  const libraryAssets = assetLib?.assets;
  const brandDefaults = useMemo(
    () => resolveBrandDefaultsForWiki(libraryAssets ?? [], selectedWikiId),
    [libraryAssets, selectedWikiId],
  );
  const hasBrandDefaults = Boolean(brandDefaults.light || brandDefaults.dark);

  // Reset per-session brand default toggle to enabled whenever user switches projects
  useEffect(() => {
    setBrandDefaultsEnabled(true);
  }, [selectedWikiId]);

  const attachedAssetIds = useMemo(
    () => attachments.map((a) => a.assetId).filter((id): id is string => Boolean(id)),
    [attachments],
  );

  // Heal stale/deleted/archived saved wikiId ONLY after authoritative wiki list has hydrated
  useEffect(() => {
    if (!wikisLoaded || !selectedWikiId) return;
    const found = wikis.some((w) => w.id === selectedWikiId && !w.archived);
    if (selectedWikiId === justCreatedWikiIdRef.current) {
      if (found) justCreatedWikiIdRef.current = null;
      return;
    }
    if (!found) {
      setSelectedWikiId(null);
    }
  }, [wikisLoaded, wikis, selectedWikiId, setSelectedWikiId]);

  const effectiveTemplateMode =
    hubMode === 'template' || /^\/(?:template|tpl|模板)(?:$|\s)/i.test(prompt.trim());

  const activeStarters = effectiveTemplateMode ? HUB_TEMPLATE_STARTERS : HUB_DECK_STARTERS;
  const isEmptyComposer = prompt.trim() === '' && attachments.length === 0;
  const canSend = !isEmptyComposer && !submitting && !running;
  const isUltrathink = /\bultrathink\b/i.test(prompt);
  const slash = useDeckSlash({
    editorRef, text: prompt, placement: 'bottom', playbooks: effectiveTemplateMode ? undefined : playbooks,
    selectedId: hubDraft.playbookId, disabled: submitting,
    onSelect(id, body) {
      setHubDraft(cur => ({ ...cur, playbookId: id ?? undefined, prompt: body }));
      setProjectMenuOpen(false);
      setStyleMenuOpen(false);
    },
  });

  const mention = useAssetMention({
    editorRef,
    text: prompt,
    disabled: submitting || Boolean(slash.menu),
    activeWikiId: selectedWikiId,
    wikis,
    placement: 'bottom',
    onSelectAsset(_asset, nextText, attachment) {
      setHubDraft((cur) => {
        const exists = cur.attachments.some((a) => a.assetId === attachment.assetId);
        const nextAttachments = exists
          ? cur.attachments.map((a) => (a.assetId === attachment.assetId ? attachment : a))
          : [...cur.attachments, attachment];
        return { ...cur, prompt: nextText, attachments: nextAttachments };
      });
      setProjectMenuOpen(false);
      setStyleMenuOpen(false);
    },
  });

  // Close style menu on outside click or Escape
  useEffect(() => {
    if (!styleMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (styleMenuWrapRef.current && !styleMenuWrapRef.current.contains(e.target as Node)) {
        setStyleMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        setStyleMenuOpen(false);
        requestAnimationFrame(() => styleTriggerRef.current?.focus());
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [styleMenuOpen]);

  useEffect(() => {
    if (!styleMenuOpen) return;
    const curIdx = styleOptions.findIndex((o) => o.id === preferredStyle);
    setStyleActiveIdx(curIdx >= 0 ? curIdx : 0);
    requestAnimationFrame(() => styleMenuRef.current?.focus());
  }, [styleMenuOpen, styleOptions, preferredStyle]);

  useEffect(() => {
    if (!projectMenuOpen) return;
    if (filteredWikis.length === 0) {
      setProjectActiveIdx(-1);
      return;
    }
    const curIdx = selectedWikiId ? filteredWikis.findIndex((w) => w.id === selectedWikiId) : -1;
    setProjectActiveIdx(curIdx >= 0 ? curIdx : 0);
  }, [projectMenuOpen, filteredWikis, selectedWikiId]);

  // Close project menu on outside click or Escape
  useEffect(() => {
    if (!projectMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (projectMenuWrapRef.current && !projectMenuWrapRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
        setCreatingProject(false);
        setProjectQuery('');
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (creatingProject) {
          setCreatingProject(false);
          requestAnimationFrame(() => projectSearchRef.current?.focus());
        } else {
          setProjectMenuOpen(false);
          setProjectQuery('');
          requestAnimationFrame(() => projectTriggerRef.current?.focus());
        }
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [projectMenuOpen, creatingProject]);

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
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [setAttachments],
  );

  const readImageFileToAttachments = useCallback(
    (file: File) => {
      if (file.size > MAX_PASTED_IMAGE_BYTES) {
        message.warning(tr('图片「{0}」超过 10MB 限制，请压缩后再添加', file.name || tr('粘贴图片')));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (!mountedRef.current || typeof reader.result !== 'string') return;
        const att: StudioHubAttachment = {
          id: `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'image',
          name: file.name || tr('粘贴图片.png'),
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

  const removeAttachments = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    setAttachments((prev) => prev.filter((item) => !drop.has(item.id)));
  }, []);

  const handlePickFiles = async (kind: 'any' | 'doc' | 'image' | 'video') => {
    if (submitting) return;
    try {
      const picked = await api.studioPickHubFiles(kind);
      if (picked && picked.length > 0) {
        appendAttachments(picked);
        requestAnimationFrame(() => editorRef.current?.focus());
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    }
  };

  const handleImportPptx = async (pptxPath?: string) => {
    if (submitting || running) return;
    const submittedDraftKey = hubDraftKey;
    setSubmitting(true);
    try {
      const opts = {
        styleId: preferredStyle,
        playbookId: hubDraft.playbookId,
        ...(selectedWikiId ? { wikiId: selectedWikiId } : {}),
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        autoRunAgent: hasKey,
        ...(webSearch ? { webSearch: true } : {}),
      };
      const res = pptxPath
        ? await api.studioImportPptx(pptxPath, opts)
        : await api.studioChooseImportPptx(opts);
      if (res?.projectId) {
        clearHubDraft(submittedDraftKey);
        if (hasKey) {
          onStartedFromHub(res.projectId);
        } else {
          await onOpenProject(res.projectId);
        }
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    let imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((f): f is File => f !== null);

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
  };

  const { dragCount, dropProps } = useStudioFileDrop({
    scope: hubDraftKey,
    disabled: submitting,
    importPptx: !effectiveTemplateMode && !attachments.length && !running ? handleImportPptx : undefined,
    addAttachments(items) {
      appendAttachments(items);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
  });

  const switchHubMode = useCallback(
    (next: StudioHubMode, opts?: { focusEditor?: boolean }) => {
      const currentMode: StudioHubMode = effectiveTemplateMode ? 'template' : 'deck';
      if (next === currentMode && next === hubMode) return;
      const otherStarters = next === 'template' ? HUB_DECK_STARTERS : HUB_TEMPLATE_STARTERS;
      setHubMode(next);
      setStyleMenuOpen(false);
      setProjectMenuOpen(false);
      setCreatingProject(false);
      if (/^\s*\/(?:template|tpl|模板)(?:$|\s+)/i.test(prompt)) {
        setPrompt(prompt.replace(/^\s*\/(?:template|tpl|模板)\s*/i, ''));
      } else if (otherStarters.some((s) => s.template === prompt)) {
        setPrompt('');
      }
      if (opts?.focusEditor !== false) {
        requestAnimationFrame(() => editorRef.current?.focus());
      }
    },
    [effectiveTemplateMode, hubMode, prompt, setHubMode, setPrompt],
  );

  const handleQuickCreateProject = async () => {
    const trimmed = newProjectName.trim();
    if (!trimmed || savingNewProject) return;
    setSavingNewProject(true);
    try {
      const created = await api.wikiCreate({ name: trimmed });
      void api.wikiOpen(null);
      if (!mountedRef.current) return;
      justCreatedWikiIdRef.current = created.id;
      setSelectedWikiId(created.id);
      setNewProjectName('');
      setCreatingProject(false);
      setProjectQuery('');
      setProjectMenuOpen(false);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      if (mountedRef.current) setSavingNewProject(false);
    }
  };

  const handleSubmit = async () => {
    if (!canSend) return;
    if (slash.selectActive() || mention.selectActive()) return;
    const rawTrimmed = prompt.trim();

    if (!hasKey) {
      message.warning(describeMissingEngine(studioAgent).toastText);
      onOpenSettings();
      return;
    }

    const isTplCommand = effectiveTemplateMode;
    const strippedBody = rawTrimmed.replace(/^\/(?:template|tpl|模板)(?:$|\s+)/i, '').trim();

    // If the user attached a single .pptx via the unified file picker, use the full PPTX redesign pipeline
    // (extracts slide text, speaker notes, and embedded original images) while keeping their prompt.
    if (
      !isTplCommand &&
      attachments.length === 1 &&
      attachments[0].filePath?.toLowerCase().endsWith('.pptx')
    ) {
      await handleImportPptx(attachments[0].filePath);
      return;
    }

    // If user invoked `/template` with no attachments and no description yet, open the PDF/HTML picker directly!
    const submittedDraftKey = hubDraftKey;
    if (isTplCommand && attachments.length === 0 && !strippedBody) {
      setSubmitting(true);
      try {
        const res = await api.studioChooseTemplateSources({ autoRunAgent: true });
        if (res?.projectId) {
          clearHubDraft(submittedDraftKey);
          setHubMode('deck');
          onStartedFromHub(res.projectId);
        }
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const assetRefs: StudioAssetRef[] = [];
    const seenAssetRefIds = new Set<string>();
    for (const att of attachments) {
      if (!att.assetId || seenAssetRefIds.has(att.assetId)) continue;
      seenAssetRefIds.add(att.assetId);
      const liveAsset = assetLib?.assetById.get(att.assetId);
      if (liveAsset) {
        assetRefs.push(assetToStudioRef(liveAsset));
      } else {
        assetRefs.push({
          assetId: att.assetId,
          name: att.name,
          kind: att.assetKind ?? 'product',
          scope: att.assetScope ?? 'global',
          wikiId: att.assetScope === 'project' ? selectedWikiId : null,
        });
      }
    }
    const shouldUseBrandDefaults = !isTplCommand && hasBrandDefaults && brandDefaultsEnabled;

    setSubmitting(true);
    try {
      const res = await api.studioStartFromHub({
        prompt: isTplCommand ? strippedBody : rawTrimmed,
        styleId: preferredStyle,
        ...(!isTplCommand && hubDraft.playbookId ? { playbookId: hubDraft.playbookId } : {}),
        attachments,
        ...(assetRefs.length > 0 ? { assetRefs } : {}),
        ...(shouldUseBrandDefaults ? { useBrandDefaults: true } : {}),
        ...(isTplCommand ? { kind: 'template' as const } : {}),
        ...(!isTplCommand && selectedWikiId ? { wikiId: selectedWikiId } : {}),
        ...(webSearch ? { webSearch: true } : {}),
      });
      if (res?.projectId) {
        clearHubDraft(submittedDraftKey);
        setHubMode('deck');
        onStartedFromHub(res.projectId);
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStarterClick = (template: string) => {
    setPrompt(template);
    requestAnimationFrame(() => {
      editorRef.current?.focus({ selectToken: template.includes('…') ? '…' : undefined });
    });
  };

  return (
    <div
      className="studio-hub studio-theme-scope"
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={studioTheme.contrastStyle}
      {...dropProps}
    >
      {/* ── Borderless 56px Topbar: Brand Left · Conditional Status Right ─── */}
      <header className="topbar studio-hub__topbar drag">
        <div className="studio-hub__crumb">
          <span className="studio-hub__crumb-badge" aria-hidden="true">
            <TopbarPageIcon kind="studio" />
          </span>
          <span className="studio-hub__crumb-root">{tr('PPT 创作坊')}</span>
        </div>

        <div className="studio-hub__top-actions no-drag">
          {running && onResumeRunning && (
            <button
              type="button"
              className="studio-hub__running-pill"
              onClick={onResumeRunning}
              title={tr('正在生成「{0}」 · 返回画布查看进度', runningTitle || tr('当前方案'))}
            >
              <RiLoader4Line size={14} className="spin" aria-hidden="true" />
              <span className="studio-hub__running-pill__label">
                {tr('正在生成「{0}」', runningTitle || tr('当前方案'))}
              </span>
            </button>
          )}
          {!hasKey && <ApiKeyChip onClick={onOpenSettings} />}
          <TopbarMiniButton
            sidebarCollapsed={sidebarCollapsed}
            inShow={inShow}
            onCollapseMini={onCollapseMini}
          />
        </div>
      </header>

      <div className="studio-hub__scroll">
        <div className="studio-hub__col">
          {/* ── Centered Minimal Hero Canvas ─────────────────────────────── */}
          <section className="studio-hub__hero studio-hub__hero--solo">
            <div className="studio-hub-mode-row">
              <SegmentedTabs<StudioHubMode>
                label={tr('创作模式')}
                value={effectiveTemplateMode ? 'template' : 'deck'}
                disabled={submitting}
                items={[
                  { value: 'deck', label: tr('制作 PPT') },
                  { value: 'template', label: tr('制作模板') },
                ]}
                onChange={(next, source) => switchHubMode(next, { focusEditor: source === 'click' })}
              />
            </div>

            <h1>
              {effectiveTemplateMode
                ? tr('提取或设计一套新模板')
                : `${tr('今天想做什么演示')}${uiLocale() === 'en' ? '?' : '？'}`}
            </h1>

            {/* ── Unified Tactile Composer Card ─────────────────────────── */}
            <div className="studio-hub-composer-wrap">
              <div
                className={`studio-hub-composer ${dragCount ? 'is-dragging' : ''} ${
                  effectiveTemplateMode ? 'is-template-mode' : ''
                } ${isUltrathink ? 'ultrathink-frame' : ''}`}
              >
                <FileDropHint
                  count={dragCount}
                  label={tr('松开添加参考资料')}
                  detail={!effectiveTemplateMode && !attachments.length && !running && dragCount === 1
                    ? tr('单独拖入 PPTX 可直接导入翻新') : tr('支持文档、图片和视频')}
                />
                {slash.menu}
                {mention.menu}
                <div
                  className="studio-hub-input-row"
                  onClick={(e) => {
                    if (e.target === e.currentTarget) editorRef.current?.focus();
                  }}
                >
                  <InlineAttachmentEditor
                    ref={editorRef}
                    className="studio-hub-input"
                    value={prompt}
                    attachments={attachments}
                    prefixToken={effectiveTemplateMode ? null : slash.prefixToken}
                    onRemovePrefixToken={slash.onRemovePrefixToken}
                    disabled={submitting}
                    ariaLabel={effectiveTemplateMode ? tr('输入模板风格要求或参考说明') : tr('输入汇报主题与要求')}
                    onChange={(val, meta) => {
                      mention.onChange(val, meta);
                      if (slash.onChange(val, meta)) return;
                      if (!meta?.isComposing && hubMode !== 'template') {
                        const snap = val.match(/^\s*\/(?:template|tpl|模板)\s+([\s\S]*)$/i);
                        if (snap) {
                          setHubMode('template');
                          setStyleMenuOpen(false);
                          setProjectMenuOpen(false);
                          setPrompt(snap[1] || '');
                          requestAnimationFrame(() => editorRef.current?.focus());
                          return;
                        }
                      }
                      setPrompt(val);
                    }}
                    onRemoveAttachments={removeAttachments}
                    onPaste={handlePaste}
                    onKeyDown={(e) => {
                      if (slash.onKeyDown(e)) return;
                      if (mention.onKeyDown(e)) return;
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        void handleSubmit();
                      }
                    }}
                    placeholder={
                      effectiveTemplateMode
                        ? tr('拖入参考 PDF / HTML / 设计稿，或描述想要的色彩、字体与版式风格…')
                        : slash.prefixToken
                          ? tr('描述主题、听众与时长，可键入 @ 提及素材或拖入参考资料…')
                          : tr('输入 / 选择体裁、@ 提及素材，或直接描述汇报主题、听众与时长…')
                    }
                  />
                </div>

                <div className="studio-hub-foot">
                  <div className="studio-hub-foot__left">
                    <Tooltip
                      title={
                        effectiveTemplateMode
                          ? tr('添加设计参考文件（PDF / HTML / 图片 / MD / DOCX）')
                          : tr('添加文件（文档 / 图片 / 视频 / 旧 PPTX，支持拖入或 {0} 粘贴图片）', formatShortcutLabel('⌘V'))
                      }
                    >
                      <button
                        type="button"
                        className="studio-hub-icon-btn"
                        disabled={submitting}
                        aria-label={tr('添加文件')}
                        onClick={() => void handlePickFiles('any')}
                      >
                        <RiAttachment2 size={15} />
                      </button>
                    </Tooltip>

                    <Tooltip title={tr('从资源库选择素材（也可在输入框键入 @ 快捷提及）')}>
                      <button
                        type="button"
                        className={`studio-hub-icon-btn ${attachedAssetIds.length > 0 ? 'is-has-assets' : ''}`}
                        disabled={submitting}
                        aria-label={tr('从资源库选择素材')}
                        onClick={() => {
                          setProjectMenuOpen(false);
                          setStyleMenuOpen(false);
                          setAssetPickerOpen(true);
                        }}
                      >
                        <RiImage2Line size={15} />
                      </button>
                    </Tooltip>

                    {effectiveTemplateMode ? (
                      onOpenTemplates ? (
                        <button
                          type="button"
                          className="studio-hub-tpl-link"
                          disabled={submitting}
                          onClick={onOpenTemplates}
                          title={tr('打开模板库查看或管理已有模板')}
                        >
                          {tr('完成后自动入库模板库')}
                        </button>
                      ) : (
                        <span className="studio-hub-tpl-hint">{tr('完成后自动入库模板库')}</span>
                      )
                    ) : (
                      <>
                        {/* Borderless Soft Project Selector + Searchable Upward Popover */}
                        <div ref={projectMenuWrapRef} className="studio-hub-proj-wrap">
                          <div
                            className={`studio-hub-proj-pill ${selectedWiki ? 'is-selected' : ''} ${
                              projectMenuOpen ? 'is-open' : ''
                            }`}
                          >
                            <button
                              ref={projectTriggerRef}
                              type="button"
                              className="studio-hub-proj-pill__btn"
                              disabled={submitting}
                              aria-haspopup="listbox"
                              aria-expanded={projectMenuOpen}
                              title={
                                selectedWiki
                                  ? tr('已关联项目「{0}」（{1} 份资料 · {2} 条真题）', selectedWiki.name, selectedWiki.rawCount, selectedWiki.qaCount)
                                  : tr('选择所属项目空间（自动读取项目资料、口径与真题）')
                              }
                              onClick={() => {
                                setStyleMenuOpen(false);
                                setProjectMenuOpen((prev) => {
                                  const next = !prev;
                                  if (next) {
                                    requestAnimationFrame(() => projectSearchRef.current?.focus());
                                  } else {
                                    setCreatingProject(false);
                                    setProjectQuery('');
                                  }
                                  return next;
                                });
                              }}
                            >
                              <span className="studio-hub-proj-pill__ico" aria-hidden="true">
                                {selectedWiki ? (
                                  <ProjectIcon icon={selectedWiki.icon} size={13} />
                                ) : (
                                  <RiFolder3Line size={13} />
                                )}
                              </span>
                              <span className="studio-hub-proj-pill__label">
                                {selectedWiki ? selectedWiki.name : tr('选择项目')}
                              </span>
                            </button>

                            {selectedWiki && (
                              <button
                                type="button"
                                className="studio-hub-proj-pill__clear"
                                disabled={submitting}
                                aria-label={tr('取消关联项目 {0}', selectedWiki.name)}
                                title={tr('取消关联项目')}
                                onClick={() => {
                                  setSelectedWikiId(null);
                                  setProjectMenuOpen(false);
                                  setCreatingProject(false);
                                  setProjectQuery('');
                                  requestAnimationFrame(() => projectTriggerRef.current?.focus());
                                }}
                              >
                                <RiCloseLine size={12} />
                              </button>
                            )}
                          </div>

                          {projectMenuOpen && (
                            <div className="studio-hub-proj-menu" role="dialog" aria-label={tr('选择项目空间')}>
                              <div className="studio-hub-proj-search">
                                <RiSearchLine size={14} className="studio-hub-proj-search__ico" aria-hidden="true" />
                                <input
                                  ref={projectSearchRef}
                                  type="text"
                                  className="studio-hub-proj-search__input"
                                  value={projectQuery}
                                  onChange={(e) => setProjectQuery(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                    if (e.key === 'Escape') {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setProjectMenuOpen(false);
                                      setProjectQuery('');
                                      setCreatingProject(false);
                                      requestAnimationFrame(() => projectTriggerRef.current?.focus());
                                      return;
                                    }
                                    if (filteredWikis.length === 0) return;
                                    if (e.key === 'ArrowDown') {
                                      e.preventDefault();
                                      const nextIdx =
                                        projectActiveIdx < 0 ? 0 : (projectActiveIdx + 1) % filteredWikis.length;
                                      setProjectActiveIdx(nextIdx);
                                      projectListRef.current
                                        ?.querySelector<HTMLElement>(`[data-proj-idx="${nextIdx}"]`)
                                        ?.scrollIntoView({ block: 'nearest' });
                                    } else if (e.key === 'ArrowUp') {
                                      e.preventDefault();
                                      const nextIdx =
                                        projectActiveIdx <= 0
                                          ? filteredWikis.length - 1
                                          : (projectActiveIdx - 1 + filteredWikis.length) % filteredWikis.length;
                                      setProjectActiveIdx(nextIdx);
                                      projectListRef.current
                                        ?.querySelector<HTMLElement>(`[data-proj-idx="${nextIdx}"]`)
                                        ?.scrollIntoView({ block: 'nearest' });
                                    } else if (e.key === 'Enter') {
                                      e.preventDefault();
                                      const idx =
                                        projectActiveIdx >= 0 && projectActiveIdx < filteredWikis.length
                                          ? projectActiveIdx
                                          : 0;
                                      const picked = filteredWikis[idx];
                                      if (picked) {
                                        setSelectedWikiId(picked.id);
                                        setProjectMenuOpen(false);
                                        setProjectQuery('');
                                        setCreatingProject(false);
                                        requestAnimationFrame(() => projectTriggerRef.current?.focus());
                                      }
                                    }
                                  }}
                                  placeholder={tr('搜索项目')}
                                  aria-label={tr('搜索项目')}
                                  aria-controls="studio-hub-proj-listbox"
                                  aria-activedescendant={
                                    projectActiveIdx >= 0 && filteredWikis[projectActiveIdx]
                                      ? `studio-hub-proj-opt-${projectActiveIdx}`
                                      : undefined
                                  }
                                />
                                {projectQuery && (
                                  <button
                                    type="button"
                                    className="studio-hub-proj-search__clear"
                                    aria-label={tr('清空搜索')}
                                    onClick={() => {
                                      setProjectQuery('');
                                      projectSearchRef.current?.focus();
                                    }}
                                  >
                                    <RiCloseLine size={12} />
                                  </button>
                                )}
                              </div>

                              <div
                                ref={projectListRef}
                                id="studio-hub-proj-listbox"
                                className="studio-hub-proj-list"
                                role="listbox"
                                aria-label={tr('项目列表')}
                              >
                                {filteredWikis.length === 0 ? (
                                  <div className="studio-hub-proj-empty">
                                    {activeWikis.length === 0 ? tr('暂无项目空间，点下方新建一个') : tr('未找到匹配的项目')}
                                  </div>
                                ) : (
                                  filteredWikis.map((w, idx) => {
                                    const isSelected = w.id === selectedWikiId;
                                    const isKbActive = idx === projectActiveIdx;
                                    const meta =
                                      w.rawCount > 0 || w.qaCount > 0
                                        ? tr('{0} 资料{1}', w.rawCount, w.qaCount > 0 ? (' ' + tr('· {0} 题', w.qaCount)) : '')
                                        : '';
                                    return (
                                      <button
                                        key={w.id}
                                        id={`studio-hub-proj-opt-${idx}`}
                                        data-proj-idx={idx}
                                        type="button"
                                        role="option"
                                        aria-selected={isSelected}
                                        className={`studio-hub-proj-item ${isSelected ? 'is-selected' : ''} ${
                                          isKbActive ? 'is-active' : ''
                                        }`}
                                        onMouseEnter={() => setProjectActiveIdx(idx)}
                                        onClick={() => {
                                          setSelectedWikiId(w.id);
                                          setProjectMenuOpen(false);
                                          setProjectQuery('');
                                          setCreatingProject(false);
                                        }}
                                      >
                                        <span className="studio-hub-proj-item__ico" aria-hidden="true">
                                          <ProjectIcon icon={w.icon} size={14} />
                                        </span>
                                        <span className="studio-hub-proj-item__name">{w.name}</span>
                                        {meta && <span className="studio-hub-proj-item__meta">{meta}</span>}
                                        {isSelected && <RiCheckLine size={14} className="studio-hub-proj-item__check" />}
                                      </button>
                                    );
                                  })
                                )}
                              </div>

                              <div className="studio-hub-proj-foot">
                                {creatingProject ? (
                                  <div className="studio-hub-proj-create-row">
                                    <input
                                      ref={newProjectInputRef}
                                      type="text"
                                      className="studio-hub-proj-create-input"
                                      value={newProjectName}
                                      disabled={savingNewProject}
                                      placeholder={tr('输入新项目名，Enter 创建…')}
                                      maxLength={40}
                                      onChange={(e) => setNewProjectName(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                                          e.preventDefault();
                                          void handleQuickCreateProject();
                                        }
                                      }}
                                    />
                                    <button
                                      type="button"
                                      className="studio-hub-proj-create-ok"
                                      disabled={!newProjectName.trim() || savingNewProject}
                                      onClick={() => void handleQuickCreateProject()}
                                    >
                                      {savingNewProject ? <RiLoader4Line size={12} className="spin" /> : tr('创建')}
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    className="studio-hub-proj-item studio-hub-proj-item--create"
                                    onClick={() => {
                                      setCreatingProject(true);
                                      setNewProjectName(projectQuery.trim());
                                      requestAnimationFrame(() => newProjectInputRef.current?.focus());
                                    }}
                                  >
                                    <span className="studio-hub-proj-item__ico" aria-hidden="true">
                                      <RiAddLine size={15} />
                                    </span>
                                    <span className="studio-hub-proj-item__name">{tr('新建项目')}</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>

                        {/* Default Brand Logo Micro-Pill */}
                        {hasBrandDefaults && (() => {
                          const previewLogo = brandDefaults.light ?? brandDefaults.dark;
                          const previewLogoUrl = previewLogo
                            ? resolveSafeAssetUrl(previewLogo.thumbUrl || previewLogo.rawUrl)
                            : '';
                          const isDarkOnlyLogo = Boolean(!brandDefaults.light && brandDefaults.dark);
                          const logoNames = [
                            brandDefaults.light ? tr('浅底：{0}', brandDefaults.light.name) : '',
                            brandDefaults.dark ? tr('深底：{0}', brandDefaults.dark.name) : '',
                          ]
                            .filter(Boolean)
                            .join(' · ');
                          const pillTooltip = tr('{0}自动带入默认品牌 Logo（{1}）。点击{2}本次自动带入', brandDefaultsEnabled ? tr('已启用') : tr('已关闭'), logoNames, brandDefaultsEnabled ? tr('关闭') : tr('重新开启'));
                          return (
                            <Tooltip title={pillTooltip}>
                              <button
                                type="button"
                                className={`studio-hub-brand-pill ${brandDefaultsEnabled ? 'is-active' : ''}`}
                                disabled={submitting}
                                aria-pressed={brandDefaultsEnabled}
                                onClick={() => setBrandDefaultsEnabled((prev) => !prev)}
                              >
                                {brandDefaultsEnabled && previewLogoUrl ? (
                                  <span
                                    className={`studio-hub-brand-pill__thumb ${
                                      isDarkOnlyLogo ? 'is-dark-stage' : 'is-light-stage'
                                    }`}
                                    aria-hidden="true"
                                  >
                                    <img src={previewLogoUrl} alt="" draggable={false} />
                                  </span>
                                ) : brandDefaultsEnabled ? (
                                  <RiStarFill size={12} className="studio-hub-brand-pill__ico" aria-hidden="true" />
                                ) : (
                                  <RiStarLine size={12} className="studio-hub-brand-pill__ico" aria-hidden="true" />
                                )}
                                <span className="studio-hub-brand-pill__label">{tr('默认 Logo')}</span>
                              </button>
                            </Tooltip>
                          );
                        })()}

                        {/* Clean Style Selector (3-stripe swatch + truncated name + chevron) + Upward Popover */}
                        <div ref={styleMenuWrapRef} className="studio-hub-menu-wrap">
                          <button
                            ref={styleTriggerRef}
                            type="button"
                            className={`studio-hub-style-btn ${styleMenuOpen ? 'is-open' : ''}`}
                            disabled={submitting}
                            aria-haspopup="listbox"
                            aria-expanded={styleMenuOpen}
                            title={tr('视觉风格：{0}', currentStyle?.name ?? tr('钴蓝极白 · 科技白皮书'))}
                            onClick={() => {
                              setProjectMenuOpen(false);
                              setStyleMenuOpen((v) => !v);
                            }}
                            onKeyDown={(e) => {
                              if (!styleMenuOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                                e.preventDefault();
                                setProjectMenuOpen(false);
                                setStyleMenuOpen(true);
                              }
                            }}
                          >
                            <span
                              className="studio-hub-style-swatches studio-hub-style-swatches--trigger"
                              aria-hidden="true"
                            >
                              {currentStyleSwatches.map((hex, i) => (
                                <i key={`${hex}-${i}`} style={{ background: hex }} />
                              ))}
                            </span>
                            <span className="studio-hub-style-btn__label">
                              {currentStyle?.name ?? tr('钴蓝极白 · 科技白皮书')}
                            </span>
                            <RiArrowDownSLine size={13} className="studio-hub-caret" aria-hidden="true" />
                          </button>

                          {styleMenuOpen && (
                            <div
                              ref={styleMenuRef}
                              tabIndex={-1}
                              className="studio-hub-style-menu"
                              role="listbox"
                              aria-label={tr('视觉风格')}
                              aria-activedescendant={
                                styleActiveIdx >= 0 && styleOptions[styleActiveIdx]
                                  ? `studio-hub-style-opt-${styleActiveIdx}`
                                  : undefined
                              }
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setStyleMenuOpen(false);
                                  requestAnimationFrame(() => styleTriggerRef.current?.focus());
                                  return;
                                }
                                if (styleOptions.length === 0) return;
                                if (e.key === 'ArrowDown') {
                                  e.preventDefault();
                                  const nextIdx = (styleActiveIdx + 1) % styleOptions.length;
                                  setStyleActiveIdx(nextIdx);
                                  styleMenuRef.current
                                    ?.querySelector<HTMLElement>(`[data-style-idx="${nextIdx}"]`)
                                    ?.scrollIntoView({ block: 'nearest' });
                                } else if (e.key === 'ArrowUp') {
                                  e.preventDefault();
                                  const nextIdx = (styleActiveIdx - 1 + styleOptions.length) % styleOptions.length;
                                  setStyleActiveIdx(nextIdx);
                                  styleMenuRef.current
                                    ?.querySelector<HTMLElement>(`[data-style-idx="${nextIdx}"]`)
                                    ?.scrollIntoView({ block: 'nearest' });
                                } else if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  const idx =
                                    styleActiveIdx >= 0 && styleActiveIdx < styleOptions.length ? styleActiveIdx : 0;
                                  const picked = styleOptions[idx];
                                  if (picked) {
                                    onPreferredStyleChange(picked.id);
                                    setStyleMenuOpen(false);
                                    requestAnimationFrame(() => styleTriggerRef.current?.focus());
                                  }
                                }
                              }}
                            >
                              {styleOptions.map((opt, idx) => {
                                const selected = opt.id === preferredStyle;
                                const isKbActive = idx === styleActiveIdx;
                                return (
                                  <button
                                    key={opt.id}
                                    id={`studio-hub-style-opt-${idx}`}
                                    data-style-idx={idx}
                                    type="button"
                                    role="option"
                                    aria-selected={selected}
                                    className={`studio-hub-style-item ${selected ? 'is-selected' : ''} ${
                                      isKbActive ? 'is-active' : ''
                                    }`}
                                    onMouseEnter={() => setStyleActiveIdx(idx)}
                                    onClick={() => {
                                      onPreferredStyleChange(opt.id);
                                      setStyleMenuOpen(false);
                                    }}
                                  >
                                    <span className="studio-hub-style-swatches" aria-hidden="true">
                                      {opt.palette.map((hex, i) => (
                                        <i key={`${hex}-${i}`} style={{ background: hex }} />
                                      ))}
                                    </span>
                                    <span className="studio-hub-style-item__label">
                                      {opt.name}
                                      {opt.isCustom && (
                                        <em style={{ fontStyle: 'normal', fontSize: 10.5, opacity: 0.65, marginLeft: 6 }}>
                                          {tr('自定义')}
                                        </em>
                                      )}
                                    </span>
                                    {opt.layoutCount > 0 && (
                                      <span className="studio-hub-style-item__meta">{tr('{0} 版式', opt.layoutCount)}</span>
                                    )}
                                    {selected && <RiCheckLine size={13} className="studio-hub-style-item__check" />}
                                  </button>
                                );
                              })}
                              {onOpenTemplates && (
                                <>
                                  <div className="studio-hub-menu-divider" />
                                  <button
                                    type="button"
                                    className="studio-hub-style-item"
                                    onClick={() => {
                                      setStyleMenuOpen(false);
                                      onOpenTemplates();
                                    }}
                                  >
                                    <RiPaletteLine size={13} style={{ opacity: 0.72 }} />
                                    <span className="studio-hub-style-item__label">{tr('管理模板库 / 导入新模板…')}</span>
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      </>
                    )}

                    <Tooltip
                      title={
                        webSearch
                          ? tr('已开启联网搜索（允许 CLI 或支持的 API 联网核查最新数据与行业资料；点击关闭）')
                          : tr('开启后允许 CLI 或支持的 API 使用自带联网搜索补充最新公开事实')
                      }
                    >
                      <button
                        type="button"
                        className={`studio-hub-web-pill ${webSearch ? 'is-active' : ''}`}
                        aria-pressed={webSearch}
                        disabled={submitting || running}
                        onClick={() => setWebSearch((v) => !v)}
                      >
                        <RiGlobalLine size={13.5} aria-hidden="true" />
                        <span>{tr('联网')}</span>
                      </button>
                    </Tooltip>
                  </div>

                  <div className="studio-hub-foot__right">
                    <StudioModelPicker
                      studioAgent={studioAgent}
                      llmSettings={llmSettings}
                      llmModel={llmModel}
                      llmProfiles={llmProfiles}
                      activeLlmProfileId={activeLlmProfileId}
                      hasKey={hasKey}
                      confirmCacheInvalidation={false}
                      disabled={submitting || running}
                      isUltrathink={isUltrathink}
                      placement="topRight"
                      variant="hub"
                      onOpenSettings={onOpenSettings}
                    />

                    <button
                      type="button"
                      className="studio-hub-send"
                      disabled={!canSend}
                      onClick={() => void handleSubmit()}
                      aria-label={tr('发送指令')}
                      title={canSend ? tr('开始生成（Enter 发送，Shift+Enter 换行）') : tr('请输入主题或拖入资料')}
                    >
                      {submitting ? (
                        <RiLoader4Line size={15} className="spin" />
                      ) : (
                        <RiArrowUpLine size={15} />
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* ── Whisper-Light Quick Starters Below Composer ────────────── */}
            <div
              className={`studio-hub-starters ${!isEmptyComposer ? 'is-dimmed' : ''}`}
              aria-label={tr('快速起稿场景')}
            >
              {activeStarters.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  className="studio-hub-starter"
                  disabled={submitting}
                  onClick={() => handleStarterClick(s.template)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </section>
        </div>
      </div>

      <AssetPickerModal
        open={assetPickerOpen}
        mode="multi"
        title={tr('从资源库选择素材')}
        subtitle={tr('选中的素材将以 @ 芯片添加到本次对话指令中')}
        wikis={wikis}
        activeWikiId={selectedWikiId}
        initialSelectedIds={attachedAssetIds}
        onSelect={handleSelectAssetsFromPicker}
        onClose={() => setAssetPickerOpen(false)}
      />
    </div>
  );
}
