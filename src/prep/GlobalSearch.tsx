import { tr, uiLocale } from '../../electron/i18n';
import {
  RiAddCircleLine,
  RiArrowRightLine,
  RiBookOpenLine,
  RiChatQuoteLine,
  RiCloseLine,
  RiFilePdf2Line,
  RiFilePpt2Line,
  RiFileTextLine,
  RiHardDrive2Line,
  RiImage2Line,
  RiImageAiLine,
  RiKeyboardLine,
  RiLayoutGridLine,
  RiLoader4Line,
  RiMicLine,
  RiPaletteLine,
  RiPushpin2Line,
  RiRobot2Line,
  RiSearchLine,
  RiSettings3Line,
  RiSlideshowLine,
  RiSparkling2Line,
  RiTimerLine,
  RiVoiceprintLine,
  RiVolumeUpLine,
} from '@remixicon/react';
import { Command, useCommandState } from 'cmdk';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { highlightSegments, searchScore, searchTerms } from '../../electron/quick-search';
import type { AssetSummary, MeetingListItem, WikiSearchHit, WikiSummary } from '../../electron/types';
import { api } from '../api';
import { formatShortcutLabel } from '../shared/platform';
import { ASSET_KIND_META, formatAssetDimensions, resolveSafeAssetUrl } from './assets/assetUrl';
import { ProjectIcon } from './projects/ProjectIcon';
import type { Page, SideProposal } from './Sidebar';
import type { SettingsTab } from './SettingsPage';
import './global-search.css';

interface Props {
  wikis: WikiSummary[];
  proposals: SideProposal[];
  meetings: MeetingListItem[];
  assets?: AssetSummary[];
  onClose(): void;
  onNavigate(page: Page): void;
  onSettings(tab?: SettingsTab): void;
  onImport(): void;
  onProject(id: string): void;
  onProposal(proposal: SideProposal): void;
  onMeeting(id: string): void;
  onKnowledge(hit: WikiSearchHit): void;
  onAsset?(asset: AssetSummary): void;
}

type SearchScope = 'all' | 'deck' | 'project' | 'asset' | 'meeting' | 'knowledge' | 'action';
type ItemKind = 'deck' | 'project' | 'asset' | 'meeting' | 'knowledge' | 'action' | 'settings';
type IconTone = 'default' | 'ppt' | 'pdf' | 'live';

interface Result {
  id: string;
  title: string;
  kind: ItemKind;
  group: string;
  actionLabel: string;
  icon: ReactNode;
  iconTone?: IconTone;
  run(): void;
  detail?: string;
  badge?: string;
  statusPill?: { label: string; tone: 'live' | 'busy' | 'muted' };
  shortcut?: string;
  pinned?: boolean;
  archived?: boolean;
  snippet?: string;
  keywords?: string;
  updated?: string;
}

const GROUP_PAGE_SIZE = 40;
const SCOPES: ReadonlyArray<{ id: SearchScope; label: string }> = [
  { id: 'all', get label() { return tr('全部'); } },
  { id: 'deck', get label() { return tr('文稿'); } },
  { id: 'project', get label() { return tr('项目'); } },
  { id: 'asset', get label() { return tr('素材'); } },
  { id: 'meeting', get label() { return tr('会议'); } },
  { id: 'knowledge', get label() { return tr('知识库'); } },
  { id: 'action', get label() { return tr('命令'); } },
];

interface SettingsEntrySpec {
  tab: SettingsTab;
  title: string;
  desc: string;
  keywords: string;
  icon: ReactNode;
}

const SETTINGS_ITEMS: ReadonlyArray<SettingsEntrySpec> = [
  {
    tab: 'appearance',
    get title() { return tr('外观'); },
    get desc() { return tr('应用界面的显示模式、色板与对比度'); },
    keywords: '主题 配色 色板 深色 浅色 暗色 对比度 跟随系统 语言 英文 中文 language locale English theme palette contrast dark light',
    icon: <RiPaletteLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'hud',
    get title() { return tr('提词与放映'); },
    get desc() { return tr('通用提词偏好、单屏顶部浮窗与双屏演讲工作台'); },
    keywords: '浮窗 顶部浮窗 演讲工作台 双屏 提词 放映 自动开启 指导卡 口播稿 分句排版 阶梯气口 透明 hud prompter console',
    icon: <RiSlideshowLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'pace',
    get title() { return tr('讲稿与时间'); },
    get desc() { return tr('口播风格、语速与放映配速计时'); },
    keywords: '语速 配速 计时 说话风格 口播 禁用词 倒计时 pace tone rate',
    icon: <RiTimerLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'keys',
    get title() { return tr('快捷键'); },
    get desc() { return tr('放映与提词的全局键盘快捷方式'); },
    keywords: '键盘 快捷方式 组合键 shortcut hotkey keybinding',
    icon: <RiKeyboardLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'ai',
    get title() { return tr('模型服务'); },
    get desc() { return tr('配置大语言模型、API Key 与知识库编译'); },
    keywords: 'api key llm openai gemini deepseek qwen ollama 密钥 服务商 模型 视觉 多模态',
    icon: <RiSparkling2Line size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'agent',
    get title() { return tr('创作坊引擎'); },
    get desc() { return tr('选择内置 Agent 或本机 CLI 执行引擎'); },
    keywords: 'agent codex claude antigravity agy cli 引擎 创作坊',
    icon: <RiRobot2Line size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'image',
    get title() { return tr('AI 配图'); },
    get desc() { return tr('配置 PPT 插画生图通道与专用密钥'); },
    keywords: '生图 图片 插画 绘图 image',
    icon: <RiImageAiLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'playbooks',
    get title() { return tr('叙事体裁'); },
    get desc() { return tr('管理 PPT 叙事体裁规范与样稿双提开关'); },
    keywords: '体裁 playbook 双提 样稿 规范 解决方案 产品介绍 操作手册 商业计划书 汇报 研报 演讲 技术方案',
    icon: <RiBookOpenLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'asr',
    get title() { return tr('语音转写'); },
    get desc() { return tr('会议语音转文字服务、语言与热词'); },
    keywords: 'asr 字幕 转录 识别 热词 会议',
    icon: <RiVoiceprintLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'tts',
    get title() { return tr('语音试听'); },
    get desc() { return tr('口播稿语音合成音色与默认倍速'); },
    keywords: 'tts 朗读 音色 合成 配音 倍速',
    icon: <RiVolumeUpLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'voice',
    get title() { return tr('录音与麦克风'); },
    get desc() { return tr('默认录制模式与麦克风输入设备'); },
    keywords: '音频 录制 麦克风 话筒 输入 设备 mic voice',
    icon: <RiMicLine size={15.5} aria-hidden="true" />,
  },
  {
    tab: 'data',
    get title() { return tr('数据管理'); },
    get desc() { return tr('本地磁盘占用、缓存清理与数据目录'); },
    keywords: '缓存 存储 磁盘 清理 废纸篓 回收站 导出 storage cache',
    icon: <RiHardDrive2Line size={15.5} aria-hidden="true" />,
  },
];

function StudioSlideIcon() {
  return (
    <svg
      width="15.5"
      height="15.5"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
      <path d="M7 10h6M7 14h4" />
      <rect x="15" y="9.5" width="3.5" height="5" rx="0.8" fill="currentColor" stroke="none" opacity="0.35" />
    </svg>
  );
}

function ImportTrayIcon() {
  return (
    <svg
      width="15.5"
      height="15.5"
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

function validDate(value: unknown): Date | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function meetingDates(meeting: MeetingListItem) {
  const start = validDate(meeting.startedAt);
  const updated = (validDate(meeting.updatedAt) ?? start)?.toISOString();
  if (!start) return { updated, label: '', keywords: '' };
  // Search by the local calendar day even when the row reads “刚刚” or “昨天”.
  const day = start.toLocaleDateString(uiLocale());
  const month = String(start.getMonth() + 1).padStart(2, '0');
  const date = String(start.getDate()).padStart(2, '0');
  const isoDay = `${start.getFullYear()}-${month}-${date}`;
  return {
    updated,
    label: formatRelativeTime(start.getTime()) || day,
    keywords: `${day} ${isoDay} ${isoDay.replaceAll('-', '/')}`,
  };
}

function formatRelativeTime(value?: string | number): string {
  if (value == null || value === '') return '';
  const ts = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ts)) return '';
  const now = Date.now();
  const diffMs = now - ts;
  if (diffMs < 0) return '';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return tr('刚刚');
  if (mins < 60) return tr('{0} 分钟前', mins);
  const hours = Math.floor(mins / 60);
  const d = new Date(ts);
  const today = new Date(now);
  const isSameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  if (isSameDay) return tr('{0} 小时前', hours);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return tr('昨天');
  }
  const days = Math.floor(diffMs / 86_400_000);
  if (days < 7) return tr('{0} 天前', days);
  const m = d.getMonth() + 1;
  const day = d.getDate();
  if (d.getFullYear() === today.getFullYear()) return `${m}/${day}`;
  return `${d.getFullYear()}/${m}/${day}`;
}

function formatDurationShort(ms?: number): string {
  if (!ms || ms < 60_000) return '';
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return tr('{0} 分钟', totalMin);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? tr('{0} 小时 {1} 分', h, m) : tr('{0} 小时', h);
}

function HighlightText({ text, terms }: { text: string; terms: string[] }) {
  if (!terms.length) return <>{text}</>;
  const segments = highlightSegments(text, terms);
  return (
    <>
      {segments.map((seg, i) =>
        seg.hit ? (
          <mark key={i} className="gs-mark">
            {seg.text}
          </mark>
        ) : (
          seg.text
        ),
      )}
    </>
  );
}

function SearchFooter({
  actionMap,
  pending,
  hasGroups,
  failed,
  query,
  totalVisible,
  totalMatches,
}: {
  actionMap: Map<string, string>;
  pending: boolean;
  hasGroups: boolean;
  failed: boolean;
  query: string;
  totalVisible: number;
  totalMatches: number;
}) {
  const selectedValue = useCommandState((state) => state.value);
  const actionLabel = (selectedValue && actionMap.get(selectedValue)) || tr('打开');
  const openShortcut = useMemo(() => formatShortcutLabel('⌘K'), []);

  return (
    <footer className="gs-foot">
      <span className={`gs-status${failed ? ' is-warn' : ''}`} role="status">
        {pending && hasGroups ? (
          <>
            <RiLoader4Line size={12} className="gs-spin" aria-hidden="true" />
            {tr('正在检索知识库…')}
          </>
        ) : failed ? (
          tr('知识库搜索暂不可用')
        ) : query && totalVisible > 0 ? (
          totalMatches > totalVisible
            ? tr('共 {0} 项，已显示 {1} 项', totalMatches, totalVisible)
            : tr('共 {0} 项结果', totalMatches)
        ) : (
          tr('{0} 随时呼出', openShortcut)
        )}
      </span>
      <div className="gs-hints" aria-hidden="true">
        <span className="gs-hint">
          <kbd className="gs-kbd">↑</kbd>
          <kbd className="gs-kbd">↓</kbd>
          <span>{tr('选择')}</span>
        </span>
        <span className="gs-hint">
          <kbd className="gs-kbd">Tab</kbd>
          <span>{tr('分类')}</span>
        </span>
        <span className="gs-hint">
          <kbd className="gs-kbd">↵</kbd>
          <span>{actionLabel}</span>
        </span>
      </div>
    </footer>
  );
}

function scopeMatchesKind(scope: SearchScope, kind: ItemKind): boolean {
  if (scope === 'all') return true;
  if (scope === 'action') return kind === 'action' || kind === 'settings';
  return scope === kind;
}

export function GlobalSearch({
  wikis,
  proposals,
  meetings,
  assets = [],
  onClose,
  onNavigate,
  onSettings,
  onImport,
  onProject,
  onProposal,
  onMeeting,
  onKnowledge,
  onAsset,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [input, setInputValue] = useState('');
  const [limits, setLimits] = useState<Record<string, number>>({});
  const setInput = (next: string) => {
    setInputValue(next);
    setLimits({});
  };
  const [scope, setScope] = useState<SearchScope>('all');
  const query = input.trim();
  const terms = useMemo(() => searchTerms(query), [query]);
  const [knowledge, setKnowledge] = useState<{ query: string; hits: WikiSearchHit[]; failed?: boolean }>();
  const projects = useMemo(() => new Map(wikis.map((w) => [w.id, w])), [wikis]);
  const settingsShortcut = useMemo(() => formatShortcutLabel('⌘,'), []);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    inputRef.current?.focus();
    return () => element.close();
  }, []);

  useEffect(() => {
    if (!query || !wikis.length) {
      setKnowledge(undefined);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      api.wikiSearchKnowledge(query).then(
        (hits) => {
          if (active) setKnowledge({ query, hits });
        },
        () => {
          if (active) setKnowledge({ query, hits: [], failed: true });
        },
      );
    }, 140);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, wikis.length]);

  const actions = useMemo<Result[]>(
    () => [
      {
        id: 'new',
        title: tr('新建 PPT'),
        kind: 'action',
        group: tr('快捷操作'),
        actionLabel: tr('新建 PPT'),
        keywords: '创作坊 制作 演示文稿 new create studio',
        icon: <RiAddCircleLine size={15.5} aria-hidden="true" />,
        run: () => onNavigate('studio'),
      },
      {
        id: 'import',
        title: tr('导入演示文稿'),
        kind: 'action',
        group: tr('快捷操作'),
        actionLabel: tr('选择文件'),
        keywords: '打开 本地 文件 PPTX PDF import open',
        icon: <ImportTrayIcon />,
        run: onImport,
      },
      {
        id: 'projects',
        title: tr('项目空间'),
        kind: 'action',
        group: tr('快捷操作'),
        actionLabel: tr('前往项目空间'),
        keywords: '知识库 文稿库 wiki projects',
        icon: <RiLayoutGridLine size={15.5} aria-hidden="true" />,
        run: () => onNavigate('wiki'),
      },
      {
        id: 'templates',
        title: tr('设计资产 · 模板'),
        kind: 'action',
        group: tr('快捷操作'),
        actionLabel: tr('前往设计资产（模板）'),
        keywords: '设计资产 模板库 版式 风格 design assets template style',
        icon: <RiPaletteLine size={15.5} aria-hidden="true" />,
        run: () => onNavigate('templates'),
      },
      {
        id: 'assets',
        title: tr('设计资产 · 素材'),
        kind: 'action',
        group: tr('快捷操作'),
        actionLabel: tr('前往设计资产（素材）'),
        keywords: '设计资产 资源库 素材 图片 图标 logo 品牌 design assets library',
        icon: <RiImage2Line size={15.5} aria-hidden="true" />,
        run: () => onNavigate('assets'),
      },
      {
        id: 'live',
        title: tr('会议助手'),
        kind: 'action',
        group: tr('快捷操作'),
        actionLabel: tr('前往会议助手'),
        keywords: '录音 会议记录 纪要 转写 live meeting',
        icon: <RiVoiceprintLine size={15.5} aria-hidden="true" />,
        run: () => onNavigate('live'),
      },
      {
        id: 'settings',
        title: tr('设置'),
        kind: 'action',
        group: tr('快捷操作'),
        actionLabel: tr('打开设置'),
        keywords: '偏好设置 选项 settings preferences',
        shortcut: settingsShortcut,
        icon: <RiSettings3Line size={15.5} aria-hidden="true" />,
        run: () => onSettings(),
      },
    ],
    [uiLocale(), onNavigate, onImport, onSettings, settingsShortcut],
  );

  const settingsEntries = useMemo<Result[]>(
    () =>
      SETTINGS_ITEMS.map((spec) => ({
        id: 'settings:' + spec.tab,
        title: spec.title,
        kind: 'settings',
        group: tr('偏好设置'),
        actionLabel: tr('打开设置'),
        badge: tr('设置'),
        snippet: spec.desc,
        keywords: `${spec.desc} ${spec.keywords}`,
        icon: spec.icon,
        run: () => onSettings(spec.tab),
      })),
    [uiLocale(), onSettings],
  );

  const entries = useMemo<Result[]>(() => {
    const rows: Result[] = [];
    for (const wiki of wikis) {
      const stats: string[] = [];
      if (wiki.pageCount > 0) stats.push(tr('{0} 页知识', wiki.pageCount));
      if (wiki.qaCount > 0) stats.push(tr('{0} 问答', wiki.qaCount));
      const rel = formatRelativeTime(wiki.updatedAt);
      rows.push({
        id: 'wiki:' + wiki.id,
        title: wiki.name,
        kind: 'project',
        group: tr('项目空间'),
        actionLabel: tr('进入项目'),
        badge: tr('项目'),
        icon: <ProjectIcon icon={wiki.icon} size={15.5} />,
        detail: [stats.join(' · '), rel].filter(Boolean).join(' · ') || undefined,
        snippet: wiki.description?.trim() || undefined,
        keywords: wiki.description,
        updated: wiki.updatedAt,
        pinned: wiki.pinned,
        archived: wiki.archived,
        statusPill: wiki.archived ? { label: tr('已归档'), tone: 'muted' } : undefined,
        run: () => onProject(wiki.id),
      });
    }
    for (const item of proposals) {
      const project = item.projectId ? projects.get(item.projectId) : undefined;
      const isPdf = item.sourceKind === 'pdf';
      const isStudio = item.sourceKind === 'studio';
      const rel = formatRelativeTime(item.updatedAt);
      const slideLabel = item.slideCount > 0 ? tr('{0} 页', item.slideCount) : '';
      const statusPill =
        item.state === 'running'
          ? { label: tr('处理中'), tone: 'busy' as const }
          : project?.archived
            ? { label: tr('已归档'), tone: 'muted' as const }
            : undefined;
      rows.push({
        id: item.key,
        title: item.title,
        kind: 'deck',
        group: tr('演示文稿'),
        actionLabel: tr('打开文稿'),
        badge: isPdf ? 'PDF' : 'PPT',
        icon: isStudio ? (
          <StudioSlideIcon />
        ) : isPdf ? (
          <RiFilePdf2Line size={15.5} aria-hidden="true" />
        ) : (
          <RiFilePpt2Line size={15.5} aria-hidden="true" />
        ),
        iconTone: isPdf ? 'pdf' : isStudio ? 'default' : 'ppt',
        detail: [project?.name, slideLabel, !project?.name ? rel : ''].filter(Boolean).join(' · ') || rel || undefined,
        updated: item.updatedAt,
        archived: project?.archived,
        statusPill,
        keywords: [project?.name, isPdf ? 'pdf 演示文稿' : 'ppt pptx 演示文稿 幻灯片'].filter(Boolean).join(' '),
        run: () => onProposal(item),
      });
    }
    for (const meeting of meetings) {
      const project = meeting.projectId ? projects.get(meeting.projectId) : undefined;
      const dates = meetingDates(meeting);
      const dur = formatDurationShort(meeting.durationMs);
      const isRecording = meeting.status === 'recording';
      rows.push({
        id: 'meeting:' + meeting.id,
        title: meeting.title,
        kind: 'meeting',
        group: tr('会议记录'),
        actionLabel: tr('查看会议'),
        badge: tr('会议'),
        icon: <RiVoiceprintLine size={15.5} aria-hidden="true" />,
        iconTone: isRecording ? 'live' : 'default',
        detail: [project?.name, dates.label, dur].filter(Boolean).join(' · ') || undefined,
        keywords: [project?.name, meeting.deckName, dates.keywords, '会议 纪要 录音'].filter(Boolean).join(' '),
        updated: dates.updated,
        archived: project?.archived,
        statusPill: isRecording
          ? { label: tr('录音中'), tone: 'live' }
          : project?.archived
            ? { label: tr('已归档'), tone: 'muted' }
            : undefined,
        run: () => onMeeting(meeting.id),
      });
    }
    for (const asset of assets) {
      const project = asset.wikiId ? projects.get(asset.wikiId) : undefined;
      const safeThumb = resolveSafeAssetUrl(asset.thumbUrl || asset.rawUrl);
      const kindMeta = ASSET_KIND_META[asset.kind];
      const dims = formatAssetDimensions(asset.width, asset.height);
      const scopeLabel = asset.scope === 'project' ? (project?.name ?? tr('项目专属')) : tr('全局');
      rows.push({
        id: 'asset:' + asset.id,
        title: asset.name,
        kind: 'asset',
        group: tr('资源库素材'),
        actionLabel: tr('查看素材'),
        badge: kindMeta.shortLabel,
        icon: safeThumb ? (
          <img src={safeThumb} alt="" className="gs-ico-thumb" loading="lazy" decoding="async" />
        ) : (
          <RiImage2Line size={15.5} aria-hidden="true" />
        ),
        detail: [scopeLabel, dims || asset.ext.toUpperCase()].filter(Boolean).join(' · '),
        snippet: asset.description?.trim() || (uiLocale() === 'en' && asset.aiDescriptionEn?.trim()) || asset.aiDescription?.trim() || (asset.tags.length ? asset.tags.map((t) => `#${t}`).join(' ') : undefined),
        keywords: [
          asset.originalFileName,
          asset.description,
          asset.aiDescription,
          asset.aiDescriptionEn,
          asset.tags.join(' '),
          kindMeta.label,
          kindMeta.shortLabel,
          asset.ext,
          scopeLabel,
          asset.isBrandDefault ? '默认 logo brand' : '',
          '素材 资源库 asset',
        ]
          .filter(Boolean)
          .join(' '),
        updated: asset.updatedAt,
        archived: project?.archived,
        run: () => {
          if (onAsset) onAsset(asset);
          else onNavigate('assets');
        },
      });
    }
    return rows.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''));
  }, [uiLocale(), wikis, projects, meetings, proposals, assets, onProject, onProposal, onMeeting, onAsset, onNavigate]);

  const knowledgeResults = useMemo<Result[]>(() => {
    if (!query || knowledge?.query !== query || !knowledge.hits.length) return [];
    return knowledge.hits.map((hit) => {
      const { citation: c, wikiId } = hit;
      const project = projects.get(wikiId);
      const isQa = c.kind === 'qa';
      const isRaw = c.kind === 'raw';
      return {
        id: ['knowledge', wikiId, c.kind, c.slug ?? c.qaId ?? c.sourceId].join(':'),
        title: c.label,
        kind: 'knowledge',
        group: tr('知识库'),
        actionLabel: tr('跳转知识库'),
        badge: isQa ? tr('问答') : isRaw ? tr('资料') : tr('知识页'),
        detail: project?.name,
        archived: project?.archived,
        statusPill: project?.archived ? { label: tr('已归档'), tone: 'muted' } : undefined,
        icon: isQa ? (
          <RiChatQuoteLine size={15.5} aria-hidden="true" />
        ) : isRaw ? (
          <RiFileTextLine size={15.5} aria-hidden="true" />
        ) : (
          <RiBookOpenLine size={15.5} aria-hidden="true" />
        ),
        snippet: c.snippet,
        run: () => onKnowledge(hit),
      };
    });
  }, [uiLocale(), query, knowledge, projects, onKnowledge]);

  // Compute all matches when searching so scope pills display accurate live counts.
  const searchMatches = useMemo(() => {
    if (!query) return null;
    const scored = [...entries, ...actions, ...settingsEntries]
      .map((row) => ({
        row,
        score: searchScore(terms, row.title, [row.detail, row.group, row.badge, row.keywords].join(' ')),
      }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const archDiff = Number(Boolean(a.row.archived)) - Number(Boolean(b.row.archived));
        if (archDiff !== 0) return archDiff;
        return (b.row.updated ?? '').localeCompare(a.row.updated ?? '');
      });

    const counts: Record<SearchScope, number> = {
      all: 0,
      deck: 0,
      project: 0,
      asset: 0,
      meeting: 0,
      knowledge: knowledgeResults.length,
      action: 0,
    };
    for (const { row } of scored) {
      if (row.kind === 'deck') counts.deck += 1;
      else if (row.kind === 'project') counts.project += 1;
      else if (row.kind === 'asset') counts.asset += 1;
      else if (row.kind === 'meeting') counts.meeting += 1;
      else if (row.kind === 'action' || row.kind === 'settings') counts.action += 1;
    }
    counts.all = counts.deck + counts.project + counts.asset + counts.meeting + counts.knowledge + counts.action;
    return { scored, counts };
  }, [query, terms, entries, actions, settingsEntries, knowledgeResults]);

  const groups = useMemo(() => {
    const map = new Map<string, Result[]>();
    if (!query) {
      if (scope === 'all') {
        const recent = entries.filter((row) => !row.archived).slice(0, 4);
        if (recent.length) map.set(tr('最近更新'), recent);
        map.set(tr('快捷操作'), actions);
      } else if (scope === 'deck') {
        const decks = entries.filter((row) => row.kind === 'deck');
        if (decks.length) map.set(tr('演示文稿'), decks);
      } else if (scope === 'project') {
        const projs = entries
          .filter((row) => row.kind === 'project')
          .sort((a, b) => {
            const archDiff = Number(Boolean(a.archived)) - Number(Boolean(b.archived));
            if (archDiff !== 0) return archDiff;
            const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
            if (pinDiff !== 0) return pinDiff;
            return (b.updated ?? '').localeCompare(a.updated ?? '');
          });
        if (projs.length) map.set(tr('项目空间'), projs);
      } else if (scope === 'asset') {
        const assetRows = entries.filter((row) => row.kind === 'asset');
        if (assetRows.length) map.set(tr('资源库素材'), assetRows);
      } else if (scope === 'meeting') {
        const mtgs = entries.filter((row) => row.kind === 'meeting');
        if (mtgs.length) map.set(tr('会议记录'), mtgs);
      } else if (scope === 'action') {
        map.set(tr('快捷操作'), actions);
        map.set(tr('偏好设置'), settingsEntries);
      }
      return map;
    }

    for (const { row } of searchMatches?.scored ?? []) {
      if (!scopeMatchesKind(scope, row.kind)) continue;
      const items = map.get(row.group) ?? [];
      items.push(row);
      map.set(row.group, items);
    }
    if ((scope === 'all' || scope === 'knowledge') && knowledgeResults.length) {
      map.set(tr('知识库'), knowledgeResults);
    }
    return map;
  }, [uiLocale(), query, scope, entries, actions, settingsEntries, searchMatches, knowledgeResults]);

  const { actionMap, totalVisible, pages } = useMemo(() => {
    const map = new Map<string, string>();
    let count = 0;
    const pages = [...groups].map(([heading, rows]) => {
      const limit = query ? limits[heading] ?? GROUP_PAGE_SIZE : rows.length;
      const page = rows.slice(0, limit + 1);
      count += Math.min(limit, rows.length);
      page.forEach((row, i) => map.set(row.id, i === limit ? tr('显示更多') : row.actionLabel));
      return { heading, page, limit, total: rows.length };
    });
    return { actionMap: map, totalVisible: count, pages };
  }, [uiLocale(), groups, limits, query]);

  const pending = Boolean(query && wikis.length > 0 && knowledge?.query !== query);
  const knowledgeFailed = Boolean(query && knowledge?.query === query && knowledge.failed);
  const activeScopeLabel = SCOPES.find((s) => s.id === scope)?.label ?? tr('全部');
  const otherScopeTotal = searchMatches ? searchMatches.counts.all : 0;

  const cycleScope = (dir: 1 | -1) => {
    setScope((cur) => {
      const idx = SCOPES.findIndex((s) => s.id === cur);
      return SCOPES[(idx + dir + SCOPES.length) % SCOPES.length].id;
    });
  };

  return (
    <dialog
      className="global-search"
      ref={dialog}
      aria-label={tr('全局搜索')}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (
          event.key === 'Escape' ||
          ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k')
        ) {
          event.preventDefault();
          if (!event.repeat) onClose();
          return;
        }
        if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault();
          cycleScope(event.shiftKey ? -1 : 1);
        }
      }}
    >
      <Command label={tr('全局搜索')} shouldFilter={false} vimBindings={false} loop>
        <div className="gs-bar">
          <span className={`gs-bar-ico${query ? ' is-active' : ''}`} aria-hidden="true">
            <RiSearchLine size={17} />
          </span>
          <Command.Input
            ref={inputRef}
            value={input}
            onValueChange={setInput}
            placeholder={
              scope === 'knowledge'
                ? tr('搜索项目知识页、问答库与原始资料…')
                : scope === 'asset'
                  ? tr('搜索素材名称、标签、备注或所属项目…')
                  : tr('搜索项目、演示文稿、素材、会议、知识库或命令…')
            }
            maxLength={160}
          />
          {input && (
            <button
              type="button"
              className="gs-clear"
              aria-label={tr('清空搜索')}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setInput('');
                inputRef.current?.focus();
              }}
            >
              <RiCloseLine size={14} />
            </button>
          )}
          <button type="button" className="gs-esc" onClick={onClose} aria-label={tr('关闭搜索')}>
            Esc
          </button>
        </div>

        <div className="gs-scopes" role="toolbar" aria-label={tr('搜索分类筛选')}>
          {SCOPES.map((item) => {
            const active = scope === item.id;
            const count = searchMatches ? searchMatches.counts[item.id] : null;
            const hasHits = Boolean(query && count !== null && count > 0);
            return (
              <button
                key={item.id}
                type="button"
                className={`gs-scope${active ? ' is-active' : ''}${hasHits ? ' has-hits' : ''}`}
                aria-pressed={active}
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setScope(item.id);
                  inputRef.current?.focus();
                }}
              >
                <span>{item.label}</span>
                {count !== null && count > 0 && <span className="gs-scope-count">{count}</span>}
              </button>
            );
          })}
        </div>

        <Command.List label={tr('搜索结果')}>
          {pages.map(({ heading, page, limit, total }) => {
            const showRowBadge =
              heading === tr('最近更新') || heading === tr('演示文稿') || heading === tr('知识库') || heading === tr('资源库素材');
            return (
              <Command.Group
                key={heading}
                heading={
                  <span className="gs-group-head">
                    <span>{heading}</span>
                    {query && <span className="gs-group-count">{total}</span>}
                  </span>
                }
              >
                {page.map((row, index) => {
                  // Reuse the first hidden item's identity so Enter keeps the
                  // keyboard selection on that result as the group expands.
                  if (index === limit) {
                    return (
                      <Command.Item
                        key={row.id}
                        value={row.id}
                        className="gs-more"
                        onSelect={() => setLimits(prev => ({ ...prev, [heading]: limit + GROUP_PAGE_SIZE }))}
                      >
                        {tr('显示更多 · 还有 {0} 项', total - limit)}
                      </Command.Item>
                    );
                  }
                  const showSnippet =
                    Boolean(row.snippet) &&
                    (row.kind === 'knowledge' || row.kind === 'settings' || Boolean(query));
                  return (
                    <Command.Item
                      key={row.id}
                      value={row.id}
                      className={showSnippet ? 'is-rich' : undefined}
                      onSelect={() => {
                        onClose();
                        row.run();
                      }}
                    >
                      <span
                        className={`gs-ico${row.iconTone && row.iconTone !== 'default' ? ` gs-ico--${row.iconTone}` : ''}`}
                      >
                        {row.icon}
                      </span>
                      <span className="gs-copy">
                        <span className="gs-title-row">
                          <span className="gs-title">
                            <HighlightText text={row.title} terms={terms} />
                          </span>
                          {row.pinned && (
                            <RiPushpin2Line size={11} className="gs-pin" aria-label={tr('已置顶')} />
                          )}
                        </span>
                        {showSnippet && row.snippet && (
                          <small className="gs-snippet">
                            <HighlightText text={row.snippet} terms={terms} />
                          </small>
                        )}
                      </span>

                      <span className="gs-tail">
                        {row.statusPill && (
                          <span className={`gs-pill gs-pill--${row.statusPill.tone}`}>
                            {row.statusPill.tone === 'live' && <i aria-hidden="true" />}
                            {row.statusPill.label}
                          </span>
                        )}
                        {row.detail && (
                          <small className="gs-context">
                            <HighlightText text={row.detail} terms={terms} />
                          </small>
                        )}
                        {showRowBadge && row.badge && (
                          <span className="gs-tag">{row.badge}</span>
                        )}
                        {row.shortcut && <kbd className="gs-kbd">{row.shortcut}</kbd>}
                        {row.kind === 'action' && !row.shortcut && (
                          <RiArrowRightLine size={14} className="gs-arrow" aria-hidden="true" />
                        )}
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            );
          })}

          {!groups.size && pending && (
            <div className="gs-loading" role="status" aria-label={tr('正在搜索…')}>
              <div className="gs-skeleton-row">
                <span className="gs-skel gs-skel--ico" />
                <span className="gs-skel-copy">
                  <span className="gs-skel gs-skel--title" />
                  <span className="gs-skel gs-skel--sub" />
                </span>
              </div>
              <div className="gs-skeleton-row">
                <span className="gs-skel gs-skel--ico" />
                <span className="gs-skel-copy">
                  <span className="gs-skel gs-skel--title is-short" />
                  <span className="gs-skel gs-skel--sub is-short" />
                </span>
              </div>
              <span className="gs-sr-only">{tr('正在搜索…')}</span>
            </div>
          )}

          {!groups.size && !pending && (
            <div className="gs-empty" role="status">
              <span className="gs-empty-ico" aria-hidden="true">
                {scope === 'knowledge' && !query ? <RiBookOpenLine size={18} /> : <RiSearchLine size={18} />}
              </span>
              <p className="gs-empty-title">
                {!query && scope === 'knowledge'
                  ? tr('输入关键词检索项目知识库')
                  : !query
                    ? tr('暂无{0}', activeScopeLabel)
                    : scope !== 'all'
                      ? tr('在「{0}」中没有找到匹配项', activeScopeLabel)
                      : tr('没有找到与「{0}」匹配的内容', query)}
              </p>
              <p className="gs-empty-sub">
                {!query && scope === 'knowledge'
                  ? tr('支持检索各项目空间的知识页、问答库与原始资料摘要')
                  : !query
                    ? tr('你可以切换其他分类，或直接输入关键词搜索')
                    : scope !== 'all' && otherScopeTotal > 0
                      ? tr('其他分类中有 {0} 项匹配结果', otherScopeTotal)
                      : tr('试试更短的关键词，或搜索项目名、演示文稿、会议与设置项')}
              </p>
              {query && scope !== 'all' && otherScopeTotal > 0 && (
                <button
                  type="button"
                  className="gs-empty-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setScope('all');
                    inputRef.current?.focus();
                  }}
                >
                  {tr('在「全部」中查看（{0}）', otherScopeTotal)}
                </button>
              )}
              {query && (scope === 'all' || otherScopeTotal === 0) && (
                <button
                  type="button"
                  className="gs-empty-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setInput('');
                    inputRef.current?.focus();
                  }}
                >
                  {tr('清空关键词')}
                </button>
              )}
            </div>
          )}
        </Command.List>

        <SearchFooter
          actionMap={actionMap}
          pending={pending}
          hasGroups={groups.size > 0}
          failed={knowledgeFailed}
          query={query}
          totalVisible={totalVisible}
          totalMatches={searchMatches?.counts[scope] ?? totalVisible}
        />
      </Command>
    </dialog>
  );
}
