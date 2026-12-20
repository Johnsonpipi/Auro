// Resolves internal layout IDs (e.g. "cover", "cards-5") to human-friendly Chinese names.
import type { LayoutMeta, StyleCatalog } from '../../../electron/types';

const FALLBACK_LAYOUT_NAMES: Record<string, string> = {
  auto: '随内容自适应',
  custom: '随内容自适应',
  cover: '封面',
  toc: '目录',
  chapter: '章节页',
  closing: '尾页',
  positioning: '定位叠加图',
  'list-image': '要点与配图',
  'why-how': '动因与三步走',
  'cards-5': '五列卡片',
  'day-timeline': '时间轴与场景卡',
  architecture: '分层架构',
  'cards-4x2': '八宫格能力卡',
  'flow-3col': '流程条与三栏',
  'flow-values': '闭环流程与价值',
  'dual-track': '双栏对照',
  'principles-redlines': '原则与红线清单',
  'roadmap-4': '四阶段路线图',
  table: '数据表格',
  'actions-6': '六项行动卡',
  'profile-6d-archive': '全景画像与档案',
  'cockpit-5level-drill': '五级穿透驾驶舱',
  'timeline-kpi-cards': '时间轴与三卡指标',
  'profile-2x2': '画像与四宫格痛点',
  'label-rows': '标签行映射',
  'layered-arch': '总体分层架构',
  'principles-compare': '论断与双路径对比',
  'entities-graph': '实体网格与三卡',
  'ui-feature-list': '功能清单与截图',
  'spec-card-steps': '规则卡与六步分级',
  'two-col-principles': '双态与三原则',
  'pipeline-3col': '流水线与三栏',
  'grid10-image-steps': '十宫格与五步',
  'value-list-flow': '价值清单与闭环',
  'timeline-milestones': '时间轴与里程碑',
  'kpi-grid': '核心指标与演进',
  'two-column-status': '双栏现状与配图',
  'cards-2x2-highlight': '四宫格痛点卡',
  'cards-3col-icons': '三栏图标卡',
  'image-text-compare': '图文对比与标签',
  'steps-chain': '四步防线与证据链',
  'swimlane-flow': '泳道协同流程',
  'graph-connections': '左图谱右三连接',
  'product-ui-showcase': '产品界面与特性',
  'roadmap-3phase': '三阶段落地路线',
  'why-us-proof': '核心优势与实景',
  'review-table': '三列价值对照表',
  'compiler-risk-matrix': '规则编译与风控矩阵',
  'pipeline-before-after': '治理流水线与对比',
};

export function layoutName(
  layoutId: string | undefined,
  activeCatalog?: StyleCatalog,
  catalogs?: StyleCatalog[],
): string {
  if (!layoutId) return '标准版式';
  if (layoutId === 'auto' || layoutId === 'custom') return '随内容自适应';
  const fromActive = activeCatalog?.layouts.find((l) => l.id === layoutId)?.name;
  if (fromActive) return fromActive;
  if (catalogs) {
    for (const cat of catalogs) {
      const found = cat.layouts.find((l) => l.id === layoutId)?.name;
      if (found) return found;
    }
  }
  return FALLBACK_LAYOUT_NAMES[layoutId] ?? '内容版式';
}

export function layoutSummary(layout: Pick<LayoutMeta, 'usage' | 'capacity'>): string {
  const raw = (layout.usage || layout.capacity || '').trim();
  if (!raw) return '';
  // Strip leading category label ("方案首页：...") when the card header already shows the layout name
  const colonIdx = raw.indexOf('：');
  const body = colonIdx > 0 && colonIdx <= 12 ? raw.slice(colonIdx + 1).trim() : raw;
  // Drop LLM-only CSS hex / pixel implementation suffixes after semicolons
  return body.split('；')[0].trim();
}
