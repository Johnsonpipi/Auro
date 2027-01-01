import { tr } from '../../electron/i18n';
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
      title: tr('镜像保护已暂停'),
      detail: tr('检测到屏幕镜像，为防止观众投影看到提词已自动暂停显示'),
    };
  }
  if (code === 'no-stealth') {
    return {
      tone: 'error',
      code,
      title: tr('未开启防录屏'),
      detail: tr('系统防录屏保护未生效，录屏和共享屏幕可能会拍到提词'),
    };
  }
  if (code === 'console-live') {
    return {
      tone: 'ok',
      code,
      title: tr('演讲工作台运行中'),
      detail: kToggle
        ? tr('双屏演讲工作台正在运行；按 {0} 可随时隐藏或恢复', kToggle)
        : tr('双屏演讲工作台正在运行'),
    };
  }
  if (code === 'hud-live') {
    if (!live.hud.screen.internal) {
      return {
        tone: 'warn',
        code,
        title: tr('顶部浮窗开启中'),
        detail: tr('位于「{0}」，看得到这块屏的人能看到；共享屏幕时请只共享放映窗口', live.hud.screen.name),
      };
    }
    return {
      tone: 'ok',
      code,
      title: tr('顶部浮窗开启中'),
      detail: kToggle
        ? tr('已开启防录屏保护；按 {0} 可随时隐藏，共享屏幕时请只共享放映窗口', kToggle)
        : tr('已开启防录屏保护；共享屏幕时请只共享放映窗口'),
    };
  }
  return {
    tone: 'ok',
    code: 'ready',
    title: tr('提词就绪'),
    suffix: isDual ? tr('双屏工作台') : undefined,
    detail: !autoShowOnPresent
      ? kToggle
        ? tr('已关闭放映时自动开启提词；需要时可在此手动开启或按 {0}，已开启防录屏保护', kToggle)
        : tr('已关闭放映时自动开启提词；需要时可在此手动开启，已开启防录屏保护')
      : isDual
        ? tr('已连接扩展屏，放映时自动开启演讲工作台；已开启防录屏保护')
        : tr('放映时自动开启顶部浮窗；已开启防录屏保护，共享屏幕时请只共享放映窗口'),
  };
}

// The open deck in one line: still being written, missing pages, or ready.
export function deckStatus(deck: Deck | null, progress: PrepProgress | null, preparing: boolean, _open?: PresentationInfo): StatusSummary | null {
  if (preparing && progress) {
    const text =
      progress.stage === 'generating'
        ? tr('正在生成 {0} / {1}', progress.done, progress.total)
        : progress.stage === 'exporting'
          ? tr('正在从 PowerPoint 导出画面…')
          : progress.stage === 'uploading'
            ? tr('正在上传画面…')
            : tr('正在准备…');
    return { tone: 'busy', title: '', detail: text };
  }
  if (!deck) return null;
  const failed = deck.slides.filter((s) => s.status === 'error' && !s.cards).length;
  const missing = deck.slides.filter((s) => !s.cards && s.status !== 'error').length;
  if (failed) return { tone: 'error', title: '', detail: tr('{0} 页生成失败', failed) };
  if (missing) return { tone: 'warn', title: '', detail: tr('还差 {0} 页没有提词卡', missing) };
  return { tone: 'ok', title: '', detail: tr('{0} 页提词卡已就绪', deck.slides.length) };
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
  const docks = { top: tr('顶部'), bottom: tr('底部'), left: tr('左侧'), right: tr('右侧') };
  const failed = deck?.slides.filter((s) => s.status === 'error' && !s.cards) ?? [];
  const missing = deck?.slides.filter((s) => !s.cards && s.status !== 'error') ?? [];
  const ready = deck?.slides.filter((s) => s.cards).length ?? 0;
  const edited = deck?.slides.filter((s) => s.edited).length ?? 0;

  const topologyLabel =
    live.displayTopology === 'dual-extended'
      ? tr('双屏扩展 · 放映开启演讲工作台')
      : live.displayTopology === 'mirrored' || hud.mirrorFused
        ? tr('屏幕镜像 · 已熔断保护')
        : live.displayTopology === 'probing'
          ? tr('正在检测屏幕拓扑…')
          : tr('单屏 · {0}（{1}）', hud.screen.name, docks[settings.hud.dock]);

  const stealthLabel = !hud.stealth
    ? tr('未开启（录屏与共享屏幕可见）')
    : hud.mirrorFused
      ? tr('镜像保护已触发')
      : !hud.screen.internal
        ? tr('已开启（位于外接屏，请勿面向观众）')
        : tr('已开启（共享时请只共享放映窗口）');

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
          <span>{isConsoleTarget ? tr('显示演讲工作台') : tr('在桌面显示顶部浮窗')}</span>
          {kToggle && <kbd className="status-panel__kbd">{kToggle}</kbd>}
        </div>
        <Switch
          size="small"
          checked={prompterActive}
          disabled={hud.mirrorFused}
          onChange={onToggleHud}
          aria-label={isConsoleTarget ? tr('显示或隐藏演讲工作台') : tr('在桌面显示或隐藏顶部浮窗')}
        />
      </div>

      <dl className="status-panel__facts">
        <dt>{tr('屏幕拓扑')}</dt>
        <dd>{topologyLabel}</dd>
        <dt>{tr('防录屏')}</dt>
        <dd>{stealthLabel}</dd>
        <dt>{tr('放映提词')}</dt>
        <dd>{autoShowOn ? tr('开始放映自动开启') : tr('已关闭自动开启（需手动开启）')}</dd>
        {deck && (
          <>
            <dt>{tr('当前文稿')}</dt>
            <dd>
              <span className="status-panel__deck">{deckTitle(deck.name)}</span>
              {tr('{0} / {1} 页已就绪', ready, deck.slides.length)}{edited ? (' ' + tr('· {0} 页手改', edited)) : ''}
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
                  ? tr('还要大约 {0}。', formatDuration(Math.ceil((progress.total - progress.done) / settings.concurrency) * SECONDS_PER_SLIDE))
                  : tr('马上就好。')}
              </span>
            </>
          ) : (
            <>
              <div className="progress-bar progress-bar--block progress-bar--indeterminate" />
              <span className="status-panel__text">{tr('正在准备演示文稿页面…')}</span>
            </>
          )}
          <Button size="small" onClick={onStop} disabled={stopping}>
            {stopping ? tr('正在停止…') : tr('停止')}
          </Button>
        </div>
      ) : deck ? (
        <div className="status-panel__readiness">
          {failed.length > 0 ? (
            <div className="status-panel__readiness-row">
              <span className="status-panel__line status-panel__line--error">
                <RiErrorWarningFill size={14} />
                {tr('{0} 页提词卡生成失败', failed.length)}
              </span>
              <button type="button" className="link-button" onClick={() => onJumpTo(failed[0].index)}>
                {tr('去 P{0}', failed[0].index)}
              </button>
            </div>
          ) : missing.length > 0 ? (
            <div className="status-panel__readiness-row">
              <span className="status-panel__text">{tr('还有 {0} 页待生成提词卡', missing.length)}</span>
              <button type="button" className="link-button" onClick={() => onJumpTo(missing[0].index)}>
                {tr('去 P{0}', missing[0].index)}
              </button>
            </div>
          ) : (
            <span className="status-panel__line status-panel__line--ok">
              <RiCheckboxCircleFill size={14} />
              {tr('全部 {0} 页提词卡已就绪', deck.slides.length)}
            </span>
          )}
        </div>
      ) : null}

      <div className="status-panel__foot">
        <Button size="small" block icon={<RiSettings3Line size={13} />} onClick={onAdjustHud}>
          {tr('前往提词设置')}
        </Button>
      </div>
    </div>
  );
}

function formatDuration(seconds: number) {
  if (seconds < 60) return tr('{0} 秒', Math.max(10, Math.round(seconds / 10) * 10));
  return tr('{0} 分钟', Math.round(seconds / 60));
}
