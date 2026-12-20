interface Props {
  size?: number;
  filled?: boolean;
  side?: 'left' | 'right';
}

// macOS-style rounded sidebar glyph (matches Remix Icon's 1.8px stroke weight on a 24x24 grid).
export function SidebarIcon({ size = 18, filled = false, side = 'left' }: Props) {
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
      style={side === 'right' ? { transform: 'scaleX(-1)' } : undefined}
      aria-hidden="true"
    >
      {filled && <path d="M7 4h2.5v16H7a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4Z" fill="currentColor" stroke="none" />}
      <rect x="3" y="4" width="18" height="16" rx="4" />
      <line x1="9.5" y1="4.5" x2="9.5" y2="19.5" />
    </svg>
  );
}
