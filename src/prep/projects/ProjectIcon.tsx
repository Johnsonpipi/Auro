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
  { id: 'folder', label: '文件夹', Icon: RiFolder3Line },
  { id: 'briefcase', label: '商务项目', Icon: RiBriefcase4Line },
  { id: 'building', label: '政企 / 园区', Icon: RiBuilding2Line },
  { id: 'hospital', label: '医疗健康', Icon: RiHospitalLine },
  { id: 'cpu', label: '技术 / AI', Icon: RiCpuLine },
  { id: 'rocket', label: '发布 / 增长', Icon: RiRocket2Line },
  { id: 'chart', label: '汇报 / 经营', Icon: RiBarChartBoxLine },
  { id: 'shield', label: '安全 / 合规', Icon: RiShieldCheckLine },
  { id: 'global', label: '生态 / 合作', Icon: RiGlobalLine },
  { id: 'book', label: '案例 / 资料', Icon: RiBookMarkedLine },
  { id: 'idea', label: '方案 / 创意', Icon: RiLightbulbFlashLine },
  { id: 'slides', label: '大会 / 演讲', Icon: RiSlideshow3Line },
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
