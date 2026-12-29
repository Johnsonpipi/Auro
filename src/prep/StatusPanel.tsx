import { RiCheckboxCircleFill, RiErrorWarningFill, RiSettings3Line } from '@remixicon/react';
import { Button, Switch } from 'antd';
import { deckTitle } from '../../electron/deck-match';
import { formatShortcutHint } from '../../electron/shortcuts';
import type { Deck, LiveState, PrepProgress, PresentationInfo, SettingsView, ShortcutBindings } from '../../electron/types';
import { formatShortcutLabel } from '../shared/platform';
import type { StatusSummary } from './Sidebar';

const SECONDS_PER_SLIDE = 20;

export type EffectiveStatusCode = NonNullable<LiveState['statusCode']>;

export function resolveStatusCode(live: LiveState): EffectiveStatusCode {
  if (live.statusCode) return live.statusCode;
  if (live.hud.mirrorFused) return 'mirror-fused';
  if (!live.hud.stealth) return 'no-stealth';
  if (live.presenterOpen) return 'console-live';
  if (live.prompterActive || (!live.hud.userHidden && !live.hud.hidden)) return 'hud-live';
  return 'ready';
}

// Calm, truthful prompter & display-topology status driven by main-process resolved state.
export function hudStatus(
  live: LiveState,
  shortcuts?: ShortcutBindings,
  autoShowOnPresent = true,
): StatusSummary {
  const code = resolveStatusCode(live);
  const kToggle = formatShortcutLabel(formatShortcutHint(shortcuts, 'hud.toggle'));
  const isDual = live.displayTopology === 'dual-extended';

  if (code === 'mirror-fused') {
    return {
      tone: 'warn',
      code,
      title: '镜像保护已暂停',
      detail: '检测到屏幕镜像，为防止观众投影看到提词已自动暂停显示',
    };
  }
  if (code === 'no-stealth') {
    return {
      tone: 'error',
      code,
      title: '未开启防录屏',
      detail: '系统防录屏保护未生效，录屏和共享屏幕可能会拍到提词',
    };
  }
  if (code === 'console-live') {
    return {
      tone: 'ok',
      code,
      title: '演讲工作台运行中',
      detail: kToggle
        ? `双屏演讲工作台正在运行；按 ${kToggle} 可随时隐藏或恢复`
        : '双屏演讲工作台正在运行',
    };
  }
  if (code === 'hud-live') {
    if (!live.hud.screen.internal) {
      return {
        tone: 'warn',
        code,
        title: '顶部浮窗开启中',
        detail: `位于「${live.hud.screen.name}」，看得到这块屏的人能看到；共享屏幕时请只共享放映窗口`,
      };
    }
    return {
      tone: 'ok',
      code,
      title: '顶部浮窗开启中',
      detail: kToggle
        ? `已开启防录屏保护；按 ${kToggle} 可随时隐藏，共享屏幕时请只共享放映窗口`
        : '已开启防录屏保护；共享屏幕时请只共享放映窗口',
    };
  }
  return {
    tone: 'ok',
    code: 'ready',
    title: '提词就绪',
    suffix: isDual ? '双屏工作台' : undefined,
    detail: !autoShowOnPresent
      ? kToggle
        ? `已关闭放映时自动开启提词；需要时可在此手动开启或按 ${kToggle}，已开启防录屏保护`
        : '已关闭放映时自动开启提词；需要时可在此手动开启，已开启防录屏保护'
      : isDual
        ? '已连接扩展屏，放映时自动开启演讲工作台；已开启防录屏保护'
        : '放映时自动开启顶部浮窗；已开启防录屏保护，共享屏幕时请只共享放映窗口',
  };
}

// The open deck in one line: still being written, missing pages, or ready.
export function deckStatus(deck: Deck | null, progress: PrepProgress | null, preparing: boolean, _open?: PresentationInfo): StatusSummary | null {
  if (preparing && progress) {
    const text =
      progress.stage === 'generating'
        ? `正在生成 ${progress.done} / ${progress.total}`
        : progress.stage === 'exporting'
          ? '正在从 PowerPoint 导出画面…'
          : progress.stage === 'uploading'
            ? '正在上传画面…'
            : '正在准备…';
    return { tone: 'busy', title: '', detail: text };
  }
  if (!deck) return null;
  const failed = deck.slides.filter((s) => s.status === 'error' && !s.cards).length;
  const missing = deck.slides.filter((s) => !s.cards && s.status !== 'error').length;
  if (failed) return { tone: 'error', title: '', detail: `${failed} 页生成失败` };
  if (missing) return { tone: 'warn', title: '', detail: `还差 ${missing} 页没有提词卡` };
  return { tone: 'ok', title: '', detail: `${deck.slides.length} 页提词卡已就绪` };
}

interface Props {
  live: LiveState;
  settings: SettingsView;
  deck: Deck | null;
  progress: PrepProgress | null;
  preparing: boolean;
  stopping: boolean;
  onToggleHud(visible: boolean): void;
  onAdjustHud(): void;
  onStop(): void;
  onJumpTo(index: number): void;
}

// Opened from the sidebar status pill: single manual HUD switch, topology/stealth facts,
// settings shortcut, and concise deck readiness (no duplicate Present buttons).
export function StatusPanel({
  live,
  settings,
  deck,
  progress,
  preparing,
  stopping,
  onToggleHud,
  onAdjustHud,
  onStop,
  onJumpTo,
}: Props) {
  const { hud } = live;
  const autoShowOn = settings.prompter?.autoShowOnPresent !== false;
  const h = hudStatus(live, settings.shortcuts, autoShowOn);
  const kToggle = formatShortcutLabel(formatShortcutHint(settings.shortcuts, 'hud.toggle'));
  const prompterActive = live.prompterActive ?? (!hud.userHidden && !hud.mirrorFused);
  const isConsoleTarget =
    live.activePrompterSurface === 'console' ||
    Boolean(live.stageActive && live.displayTopology === 'dual-extended' && live.sessionDualSurface !== 'hud');
  const docks = { top: '顶部', bottom: '底部', left: '左侧', right: '右侧' };
  const failed = deck?.slides.filter((s) => s.status === 'error' && !s.cards) ?? [];
  const missing = deck?.slides.filter((s) => !s.cards && s.status !== 'error') ?? [];
  const ready = deck?.slides.filter((s) => s.cards).length ?? 0;
  const edited = deck?.slides.filter((s) => s.edited).length ?? 0;

  const topologyLabel =
    live.displayTopology === 'dual-extended'
      ? '双屏扩展 · 放映开启演讲工作台'
      : live.displayTopology === 'mirrored' || hud.mirrorFused
        ? '屏幕镜像 · 已熔断保护'
        : live.displayTopology === 'probing'
          ? '正在检测屏幕拓扑…'
          : `单屏 · ${hud.screen.name}（${docks[settings.hud.dock]}）`;

  const stealthLabel = !hud.stealth
    ? '未开启（录屏与共享屏幕可见）'
    : hud.mirrorFused
      ? '镜像保护已触发'
      : !hud.screen.internal
        ? '已开启（位于外接屏，请勿面向观众）'
        : '已开启（共享时请只共享放映窗口）';

  return (
    <div className="status-panel">
      <div className={`status-panel__title status-panel__title--${h.tone}`}>
        <i />
        <span>
          {h.title}
          {h.suffix ? ` · ${h.suffix}` : ''}
        </span>
      </div>
      <p className="status-panel__text">{h.detail}</p>

      <div className="status-panel__manual-row">
        <div className="status-panel__manual-label">
          <span>{isConsoleTarget ? '显示演讲工作台' : '在桌面显示顶部浮窗'}</span>
          {kToggle && <kbd className="status-panel__kbd">{kToggle}</kbd>}
        </div>
        <Switch
          size="small"
          checked={prompterActive}
          disabled={hud.mirrorFused}
          onChange={onToggleHud}
          aria-label={isConsoleTarget ? '显示或隐藏演讲工作台' : '在桌面显示或隐藏顶部浮窗'}
        />
      </div>

      <dl className="status-panel__facts">
        <dt>屏幕拓扑</dt>
        <dd>{topologyLabel}</dd>
        <dt>防录屏</dt>
        <dd>{stealthLabel}</dd>
        <dt>放映提词</dt>
        <dd>{autoShowOn ? '开始放映自动开启' : '已关闭自动开启（需手动开启）'}</dd>
        {deck && (
          <>
            <dt>当前文稿</dt>
            <dd>
              <span className="status-panel__deck">{deckTitle(deck.name)}</span>
              {ready} / {deck.slides.length} 页已就绪{edited ? ` · ${edited} 页手改` : ''}
            </dd>
          </>
        )}
      </dl>

      {preparing && progress ? (
        <div className="status-panel__block">
          {progress.stage === 'generating' ? (
            <>
              <div className="progress-bar progress-bar--block">
                <span style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }} />
              </div>
              <span className="status-panel__text">
                {progress.done < progress.total
                  ? `还要大约 ${formatDuration(Math.ceil((progress.total - progress.done) / settings.concurrency) * SECONDS_PER_SLIDE)}。`
                  : '马上就好。'}
              </span>
            </>
          ) : (
            <>
              <div className="progress-bar progress-bar--block progress-bar--indeterminate" />
              <span className="status-panel__text">正在准备演示文稿页面…</span>
            </>
          )}
          <Button size="small" onClick={onStop} disabled={stopping}>
            {stopping ? '正在停止…' : '停止'}
          </Button>
        </div>
      ) : deck ? (
        <div className="status-panel__readiness">
          {failed.length > 0 ? (
            <div className="status-panel__readiness-row">
              <span className="status-panel__line status-panel__line--error">
                <RiErrorWarningFill size={14} />
                {failed.length} 页提词卡生成失败
              </span>
              <button type="button" className="link-button" onClick={() => onJumpTo(failed[0].index)}>
                去 P{failed[0].index}
              </button>
            </div>
          ) : missing.length > 0 ? (
            <div className="status-panel__readiness-row">
              <span className="status-panel__text">还有 {missing.length} 页待生成提词卡</span>
              <button type="button" className="link-button" onClick={() => onJumpTo(missing[0].index)}>
                去 P{missing[0].index}
              </button>
            </div>
          ) : (
            <span className="status-panel__line status-panel__line--ok">
              <RiCheckboxCircleFill size={14} />
              全部 {deck.slides.length} 页提词卡已就绪
            </span>
          )}
        </div>
      ) : null}

      <div className="status-panel__foot">
        <Button size="small" block icon={<RiSettings3Line size={13} />} onClick={onAdjustHud}>
          前往提词设置
        </Button>
      </div>
    </div>
  );
}

function formatDuration(seconds: number) {
  if (seconds < 60) return `${Math.max(10, Math.round(seconds / 10) * 10)} 秒`;
  return `${Math.round(seconds / 60)} 分钟`;
}
