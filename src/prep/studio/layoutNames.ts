// Resolves internal layout IDs (e.g. "cover", "cards-5") to human-friendly Chinese names.
import { tr } from '../../../electron/i18n';
import type { LayoutMeta, StyleCatalog } from '../../../electron/types';

const FALLBACK_LAYOUT_NAMES: Record<string, string> = {
  get auto() { return tr('随内容自适应'); },
  get custom() { return tr('随内容自适应'); },
  get cover() { return tr('封面'); },
  get toc() { return tr('目录'); },
  get chapter() { return tr('章节页'); },
  get closing() { return tr('尾页'); },
  get positioning() { return tr('定位叠加图'); },
  get 'list-image'() { return tr('要点与配图'); },
  get 'why-how'() { return tr('动因与三步走'); },
  get 'cards-5'() { return tr('五列卡片'); },
  get 'day-timeline'() { return tr('时间轴与场景卡'); },
  get architecture() { return tr('分层架构'); },
  get 'cards-4x2'() { return tr('八宫格能力卡'); },
  get 'flow-3col'() { return tr('流程条与三栏'); },
  get 'flow-values'() { return tr('闭环流程与价值'); },
  get 'dual-track'() { return tr('双栏对照'); },
  get 'principles-redlines'() { return tr('原则与红线清单'); },
  get 'roadmap-4'() { return tr('四阶段路线图'); },
  get table() { return tr('数据表格'); },
  get 'actions-6'() { return tr('六项行动卡'); },
  get 'profile-6d-archive'() { return tr('全景画像与档案'); },
  get 'cockpit-5level-drill'() { return tr('五级穿透驾驶舱'); },
  get 'timeline-kpi-cards'() { return tr('时间轴与三卡指标'); },
  get 'profile-2x2'() { return tr('画像与四宫格痛点'); },
  get 'label-rows'() { return tr('标签行映射'); },
  get 'layered-arch'() { return tr('总体分层架构'); },
  get 'principles-compare'() { return tr('论断与双路径对比'); },
  get 'entities-graph'() { return tr('实体网格与三卡'); },
  get 'ui-feature-list'() { return tr('功能清单与截图'); },
  get 'spec-card-steps'() { return tr('规则卡与六步分级'); },
  get 'two-col-principles'() { return tr('双态与三原则'); },
  get 'pipeline-3col'() { return tr('流水线与三栏'); },
  get 'grid10-image-steps'() { return tr('十宫格与五步'); },
  get 'value-list-flow'() { return tr('价值清单与闭环'); },
  get 'timeline-milestones'() { return tr('时间轴与里程碑'); },
  get 'kpi-grid'() { return tr('核心指标与演进'); },
  get 'two-column-status'() { return tr('双栏现状与配图'); },
  get 'cards-2x2-highlight'() { return tr('四宫格痛点卡'); },
  get 'cards-3col-icons'() { return tr('三栏图标卡'); },
  get 'image-text-compare'() { return tr('图文对比与标签'); },
  get 'steps-chain'() { return tr('四步防线与证据链'); },
  get 'swimlane-flow'() { return tr('泳道协同流程'); },
  get 'graph-connections'() { return tr('左图谱右三连接'); },
  get 'product-ui-showcase'() { return tr('产品界面与特性'); },
  get 'roadmap-3phase'() { return tr('三阶段落地路线'); },
  get 'why-us-proof'() { return tr('核心优势与实景'); },
  get 'review-table'() { return tr('三列价值对照表'); },
  get 'compiler-risk-matrix'() { return tr('规则编译与风控矩阵'); },
  get 'pipeline-before-after'() { return tr('治理流水线与对比'); },
};

export function layoutName(
  layoutId: string | undefined,
  activeCatalog?: StyleCatalog,
  catalogs?: StyleCatalog[],
): string {
  if (!layoutId) return tr('标准版式');
  if (layoutId === 'auto' || layoutId === 'custom') return tr('随内容自适应');
  const fromActive = activeCatalog?.layouts.find((l) => l.id === layoutId)?.name;
  if (fromActive) return fromActive;
  if (catalogs) {
    for (const cat of catalogs) {
      const found = cat.layouts.find((l) => l.id === layoutId)?.name;
      if (found) return found;
    }
  }
  return FALLBACK_LAYOUT_NAMES[layoutId] ?? tr('内容版式');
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
