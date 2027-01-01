import { tr } from '../../../electron/i18n';
import {
  RiBarChartBoxLine,
  RiBookMarkedLine,
  RiBriefcase4Line,
  RiBuilding2Line,
  RiCpuLine,
  RiFolder3Line,
  RiGlobalLine,
  RiHospitalLine,
  RiLightbulbFlashLine,
  RiRocket2Line,
  RiShieldCheckLine,
  RiSlideshow3Line,
  type RemixiconComponentType,
} from '@remixicon/react';

export type ProjectIconId =
  | 'folder'
  | 'briefcase'
  | 'building'
  | 'hospital'
  | 'cpu'
  | 'rocket'
  | 'chart'
  | 'shield'
  | 'global'
  | 'book'
  | 'idea'
  | 'slides';

export const DEFAULT_PROJECT_ICON: ProjectIconId = 'folder';

export const PROJECT_ICON_OPTIONS: Array<{
  id: ProjectIconId;
  label: string;
  Icon: RemixiconComponentType;
}> = [
  { id: 'folder', get label() { return tr('文件夹'); }, Icon: RiFolder3Line },
  { id: 'briefcase', get label() { return tr('商务项目'); }, Icon: RiBriefcase4Line },
  { id: 'building', get label() { return tr('政企 / 园区'); }, Icon: RiBuilding2Line },
  { id: 'hospital', get label() { return tr('医疗健康'); }, Icon: RiHospitalLine },
  { id: 'cpu', get label() { return tr('技术 / AI'); }, Icon: RiCpuLine },
  { id: 'rocket', get label() { return tr('发布 / 增长'); }, Icon: RiRocket2Line },
  { id: 'chart', get label() { return tr('汇报 / 经营'); }, Icon: RiBarChartBoxLine },
  { id: 'shield', get label() { return tr('安全 / 合规'); }, Icon: RiShieldCheckLine },
  { id: 'global', get label() { return tr('生态 / 合作'); }, Icon: RiGlobalLine },
  { id: 'book', get label() { return tr('案例 / 资料'); }, Icon: RiBookMarkedLine },
  { id: 'idea', get label() { return tr('方案 / 创意'); }, Icon: RiLightbulbFlashLine },
  { id: 'slides', get label() { return tr('大会 / 演讲'); }, Icon: RiSlideshow3Line },
];

const ICON_MAP = new Map(PROJECT_ICON_OPTIONS.map((item) => [item.id, item.Icon]));

export function ProjectIcon({
  icon,
  size = 15,
  className = '',
}: {
  icon?: string | null;
  size?: number;
  className?: string;
}) {
  const Icon = (icon && ICON_MAP.get(icon as ProjectIconId)) || RiFolder3Line;
  return <Icon size={size} className={`project-icon ${className}`.trim()} aria-hidden="true" />;
}
