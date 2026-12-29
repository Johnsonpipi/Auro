import { RiPictureInPicture2Line } from '@remixicon/react';
import { Tooltip } from 'antd';
import { memo } from 'react';

export interface TopbarMiniButtonProps {
  sidebarCollapsed: boolean;
  inShow?: boolean;
  onCollapseMini?: () => void;
}

export const TopbarMiniButton = memo(function TopbarMiniButton({
  sidebarCollapsed,
  inShow = false,
  onCollapseMini,
}: TopbarMiniButtonProps) {
  if (!sidebarCollapsed || !onCollapseMini) return null;
  return (
    <Tooltip
      title={inShow ? '正在放映 · 收起为放映小窗' : '收起为放映小窗，适配外部软件与会议'}
      placement="bottomRight"
    >
      <button
        type="button"
        className={`topbar-mini-btn ${inShow ? 'is-live' : ''}`}
        onClick={onCollapseMini}
        aria-label="收起为放映小窗"
      >
        <RiPictureInPicture2Line size={16} />
      </button>
    </Tooltip>
  );
});
