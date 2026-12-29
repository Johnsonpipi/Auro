import type { CSSProperties, PointerEventHandler, ReactNode, Ref } from 'react';
import { hudClock } from '../../electron/pace';
import { formatShortcutHint } from '../../electron/shortcuts';
import type { CardMode, HudAppearance, HudStyle, PaceHud, ShortcutBindings } from '../../electron/types';
import { MODE_LABELS } from './CardView';
import { RiDraggable, RiErrorWarningLine, RiLoader4Line, RiTimerLine } from './icons';
import { formatShortcutLabel } from './platform';
import './hud-panel.css';

export const HUD_STYLES: { value: HudStyle; label: string; hint: string }[] = [
  { value: 'glass', label: '深色', hint: '半透明深底，最不挡画面' },
  { value: 'light', label: '浅色', hint: '白底黑字，配浅色 PPT 更顺眼' },
  { value: 'contrast', label: '高对比', hint: '纯黑底、粗字、黄色重点，离得远也清楚' },
  { value: 'caption', label: '字幕条', hint: '只留文字，像字幕一样不打扰' },
];

interface Props {
  look: Pick<HudAppearance, 'style' | 'fontSize' | 'opacity'>;
  page: { slide: number; total: number } | null;
  mode: CardMode;
  modeLabel?: string;
  stealth: boolean;
  unlocked?: boolean; // ⌥⌘M: the window can be dragged
  clickThrough?: boolean; // true when pointer events pass through the floating window (omit unreachable hover tooltips)
  paused?: boolean; // displays are mirrored, so the cards are held back
  externalScreen?: string | null; // name of the screen it sits on, when that is not the laptop's own
  dragTarget?: string | null; // while dragging: the screen edge it will snap to
  pace?: { hud: PaceHud; showClock: boolean } | null; // the time plan, once the deck has one
  shortcuts?: ShortcutBindings;
  panelRef?: Ref<HTMLDivElement>;
  style?: CSSProperties;
  children: ReactNode;
  onPointerDown?: PointerEventHandler<HTMLDivElement>;
  onPointerMove?: PointerEventHandler<HTMLDivElement>;
  onPointerUp?: PointerEventHandler<HTMLDivElement>;
  onPointerCancel?: PointerEventHandler<HTMLDivElement>;
}

// The floating window itself, shared by the real window and the preview on the settings page.
export function HudPanel({
  look,
  page,
  mode,
  modeLabel,
  stealth,
  unlocked,
  clickThrough,
  paused,
  externalScreen,
  dragTarget,
  pace,
  shortcuts,
  panelRef,
  style,
  children,
  ...pointer
}: Props) {
  const timeCalls = pace ? paceNeedsLook(pace.hud) : false;
  const showTime = pace && (timeCalls || (pace.showClock && look.style !== 'caption'));
  // The caption style keeps only the text; the top line comes back when something needs attention.
  const chrome = look.style !== 'caption' || !stealth || paused || !!externalScreen || timeCalls;
  const interactive = !clickThrough;
  const plan = pace && page && pace.hud.segment === 'talk' && pace.hud.phase !== 'ready' ? Math.min(1, pace.hud.plannedPos / Math.max(1, page.total)) : null;
  const className = ['hud-panel', `hud-panel--${look.style}`, unlocked && 'hud-panel--unlocked', !stealth && 'hud-panel--exposed'].filter(Boolean).join(' ');
  const kGuidance = formatShortcutLabel(formatShortcutHint(shortcuts, 'hud.modeGuidance'));
  const kVerbatim = formatShortcutLabel(formatShortcutHint(shortcuts, 'hud.modeVerbatim'));
  const kRecord = formatShortcutLabel(formatShortcutHint(shortcuts, 'qa.toggle'));
  const kDrag = formatShortcutLabel(formatShortcutHint(shortcuts, 'hud.dragToggle'));
  const dragLockKey = kDrag || '⌥⌘M';
  const dragBarText = dragTarget
    ? `松手停在${dragTarget} · 按 ${dragLockKey} 锁定`
    : `拖动调整位置或换屏 · 按 ${dragLockKey} 锁定`;
  const modesTitle = [
    [kGuidance, kVerbatim].filter(Boolean).length ? `${[kGuidance, kVerbatim].filter(Boolean).join(' / ')} 切换` : '',
    kRecord ? `${kRecord} 会议录音` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div ref={panelRef} className={className} style={{ fontSize: look.fontSize, '--hud-alpha': look.opacity, ...style } as CSSProperties} {...pointer}>
      {unlocked && (
        <div className="hud-drag-bar">
          <RiDraggable size={12} aria-hidden="true" />
          <span>{dragBarText}</span>
        </div>
      )}
      {chrome && (
        <div className="hud-top">
          {page && (
            <span className="hud-top__page">
              <b>{page.slide}</b>
              <span>/ {page.total}</span>
            </span>
          )}
          {showTime && <PaceClock pace={pace.hud} inQa={false} shortcuts={shortcuts} interactive={interactive} />}
          {paused && <span className="hud-top__flag">屏幕镜像中，已暂停显示</span>}
          {externalScreen && <span className="hud-top__flag">在「{externalScreen}」上 · 别让观众看到这块屏</span>}
          <span className="hud-top__spacer" />
          {!stealth && <span className="hud-top__exposed">未隐身 · 会被录屏</span>}
          {look.style !== 'caption' && (
            <span className="hud-top__mode" title={interactive ? modesTitle || undefined : undefined}>
              {modeLabel || MODE_LABELS[mode]}
            </span>
          )}
        </div>
      )}
      <div className="hud-body">
        <div className="hud-body__inner">{children}</div>
      </div>
      {page && (
        <span className="hud-progress" aria-hidden="true">
          <span style={{ width: `${(page.slide / Math.max(1, page.total)) * 100}%` }} />
          {/* Where the plan says the talk should be by now: the bar short of the tick is running late. */}
          {plan !== null && <i className={`hud-progress__plan hud-progress__plan--${pace?.hud.level}`} style={{ left: `${plan * 100}%` }} />}
        </span>
      )}
    </div>
  );
}

// Off plan, the last two minutes, over time, or held: worth a glance even when the clock is otherwise hidden.
export function paceNeedsLook(p: Pick<PaceHud, 'phase' | 'segment' | 'remainingSec' | 'level'>) {
  if (p.phase === 'ready') return false;
  return p.phase === 'paused' || p.remainingSec <= 120 || (p.segment === 'talk' && p.level !== 'ok');
}

// The time left, in whole minutes until the last two. The dot says early, late or "time to cut".
function PaceClock({ pace, inQa, shortcuts, interactive = true }: { pace: PaceHud; inQa: boolean; shortcuts?: ShortcutBindings; interactive?: boolean }) {
  const ready = pace.phase === 'ready';
  const over = pace.remainingSec < 0;
  const text = ready ? `${Math.round(pace.totalSec / 60)} 分钟` : hudClock(pace.remainingSec);
  const className = ['hud-top__pace', `hud-top__pace--${over ? 'over' : pace.level}`, ready && 'is-ready', pace.phase === 'paused' && 'is-paused'].filter(Boolean).join(' ');
  const kToggle = formatShortcutLabel(formatShortcutHint(shortcuts, 'pace.toggle'));
  const title = ready
    ? kToggle
      ? `${kToggle} 开始计时；进入放映会自动开始`
      : '进入放映会自动开始计时'
    : kToggle
      ? `${kToggle} 暂停 / 继续`
      : undefined;
  return (
    <span className={className} title={interactive ? title : undefined}>
      {pace.phase === 'paused' && <em>暂停</em>}
      {pace.segment === 'qa' && !inQa && <em>答辩</em>}
      {text}
    </span>
  );
}

// What the window says when there is no card to show.
export function HudHint({ tone, title, detail }: { tone: 'wait' | 'busy' | 'error'; title: ReactNode; detail?: ReactNode }) {
  const icon = tone === 'busy' ? <RiLoader4Line className="hud-hint__spin" /> : tone === 'error' ? <RiErrorWarningLine /> : <RiTimerLine />;
  return (
    <div className={`hud-hint hud-hint--${tone}`}>
      <span className="hud-hint__icon">{icon}</span>
      <div>
        <p className="hud-hint__title">{title}</p>
        {detail && <p className="hud-hint__detail">{detail}</p>}
      </div>
    </div>
  );
}
