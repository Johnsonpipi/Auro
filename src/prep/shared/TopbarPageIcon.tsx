export type TopbarPageIconKind = 'studio' | 'projects' | 'library' | 'templates' | 'assets' | 'live';

interface TopbarPageIconProps {
  kind: TopbarPageIconKind;
  size?: number;
  className?: string;
}

/**
 * Monochrome, borderless page-header glyphs shared across Level-1 topbars
 * (PPT 创作坊 / 项目空间 / 模板库 / 资源库 / 会议助手). Uses currentColor so it adapts
 * cleanly to light (black) and dark (white) surfaces without outer frames.
 */
export function TopbarPageIcon({ kind, size = 18, className }: TopbarPageIconProps) {
  const shared = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    className,
    'aria-hidden': true as const,
  };

  switch (kind) {
    case 'studio':
      return (
        <svg {...shared}>
          <rect x="6" y="3.75" width="12" height="2.25" rx="1.125" fill="currentColor" opacity="0.32" />
          <rect x="4.5" y="7.5" width="15" height="2.25" rx="1.125" fill="currentColor" opacity="0.62" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M5.25 11.25H18.75C19.9926 11.25 21 12.2574 21 13.5V18.75C21 19.9926 19.9926 21 18.75 21H5.25C4.00736 21 3 19.9926 3 18.75V13.5C3 12.2574 4.00736 11.25 5.25 11.25ZM10.5 13.875V18.375L14.75 16.125L10.5 13.875Z"
            fill="currentColor"
          />
        </svg>
      );

    case 'projects':
      return (
        <svg {...shared}>
          <rect x="3" y="3" width="7.5" height="7.5" rx="2.25" fill="currentColor" />
          <rect x="13.5" y="3" width="7.5" height="7.5" rx="2.25" fill="currentColor" opacity="0.38" />
          <rect x="3" y="13.5" width="7.5" height="7.5" rx="2.25" fill="currentColor" opacity="0.72" />
          <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2.25" fill="currentColor" />
        </svg>
      );

    case 'library':
      return (
        <svg {...shared}>
          <rect x="3" y="3.5" width="11.25" height="8" rx="2.25" fill="currentColor" />
          <circle cx="18.25" cy="7.5" r="3.25" fill="currentColor" opacity="0.42" />
          <rect x="3" y="13.5" width="7.25" height="7" rx="2" fill="currentColor" opacity="0.42" />
          <rect x="12.25" y="13.5" width="8.75" height="7" rx="2" fill="currentColor" opacity="0.74" />
        </svg>
      );

    case 'templates':
      return (
        <svg {...shared}>
          <rect x="3" y="3.75" width="18" height="6.75" rx="2.25" fill="currentColor" />
          <rect x="3" y="12.75" width="10.5" height="7.5" rx="2.25" fill="currentColor" opacity="0.68" />
          <rect x="15.75" y="12.75" width="5.25" height="7.5" rx="2.25" fill="currentColor" opacity="0.36" />
        </svg>
      );

    case 'assets':
      return (
        <svg {...shared}>
          <circle cx="8" cy="8.25" r="4.5" fill="currentColor" />
          <rect x="13.5" y="3.75" width="7.5" height="7.5" rx="2.25" fill="currentColor" opacity="0.36" />
          <rect x="3.5" y="14" width="17.5" height="6.5" rx="2.25" fill="currentColor" opacity="0.72" />
        </svg>
      );

    case 'live':
      return (
        <svg {...shared}>
          <rect x="3.375" y="9" width="2.25" height="6" rx="1.125" fill="currentColor" opacity="0.45" />
          <rect x="7.125" y="6" width="2.25" height="12" rx="1.125" fill="currentColor" opacity="0.8" />
          <rect x="10.875" y="3" width="2.25" height="18" rx="1.125" fill="currentColor" />
          <rect x="14.625" y="6.75" width="2.25" height="10.5" rx="1.125" fill="currentColor" opacity="0.72" />
          <rect x="18.375" y="9.75" width="2.25" height="4.5" rx="1.125" fill="currentColor" opacity="0.4" />
        </svg>
      );
  }
}
