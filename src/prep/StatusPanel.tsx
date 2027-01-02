import { tr, uiLocale } from '../../electron/i18n';
import {
  RiCheckboxCircleFill,
  RiComputerLine,
  RiErrorWarningFill,
  RiErrorWarningLine,
  RiSettings3Line,
  RiShieldCheckLine,
} from '@remixicon/react';
import { App as AntApp, Button, Switch } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { deckTitle } from '../../electron/deck-match';
import { formatShortcutHint } from '../../electron/shortcuts';
import type { Deck, LiveState, PrepProgress, PresentationInfo, SettingsView, ShortcutBindings } from '../../electron/types';
import { api } from '../api';
import { formatShortcutLabel } from '../shared/platform';
import { useUiLocale } from '../shared/useUiLocale';
import { confirmMirrorOverrideModal, findDisplayById } from './shared/DisplayLayoutPicker';
import type { StatusSummary } from './Sidebar';

const SECONDS_PER_SLIDE = 20;
const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

export type EffectiveStatusCode = NonNullable<LiveState['statusCode']>;

export function resolveStatusCode(live: LiveState): EffectiveStatusCode {
  if (live.statusCode) return live.statusCode;
  if (live.hud.mirrorFused) return 'mirror-fused';
  if (live.prompterSafety?.overrideActive || live.prompterSafety?.warnOnly) return 'mirror-override';
  if (!live.hud.stealth) return 'no-stealth';
  if (live.presenterOpen) return 'console-live';
  if (live.prompterActive || (!live.hud.userHidden && !live.hud.hidden)) return 'hud-live';
  if (live.displayTopology === 'partial-mirrored' && !live.prompterSafety?.fused) return 'partial-mirrored-safe';
  return 'ready';
}

function resolveDisplayName(live: LiveState, displayId: number | null | undefined): string | null {
  return findDisplayById(live.topology?.displays, displayId)?.name ?? null;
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
  const isMulti = isDual || live.displayTopology === 'multi-extended';
  const isPartialMirroredSafe =
    live.displayTopology === 'partial-mirrored' && !live.hud.mirrorFused && !live.prompterSafety?.fused;
  const safePrompterName =
    resolveDisplayName(live, live.resolvedPrompterDisplayId ?? live.prompterSafety?.targetDisplayId) ??
    live.hud.screen.name;

  if (code === 'mirror-fused') {
    const suggestedName = resolveDisplayName(live, live.prompterSafety?.suggestedSafeDisplayId);
    const detail = suggestedName
      ? t(
          `当前提词屏处于镜像状态已拦截；可一键移至独立安全屏「${suggestedName}」`,
          `Prompter paused on mirrored display. Move to safe screen "${suggestedName}" in one click.`,
        )
      : live.prompterSafety?.reason === 'strict-policy-blocked'
        ? t(
            '严格全熔断策略生效：检测到镜像屏幕，已自动暂停提词',
            'Strict All policy active: mirroring detected, prompter paused.',
          )
        : live.prompterSafety?.reason === 'probe-unknown-blocked'
          ? t(
              '无法确认屏幕镜像状态，为防止观众投影看到提词已暂停显示',
              'Mirroring status could not be verified; prompter paused for privacy.',
            )
          : tr('检测到屏幕镜像，为防止观众投影看到提词已自动暂停显示');
    return {
      tone: 'warn',
      code: 'mirror-fused',
      title: tr('镜像保护已暂停'),
      detail,
    };
  }
  if (code === 'mirror-override') {
    const isSessionOverride = live.prompterSafety?.overrideActive !== false;
    return {
      tone: 'warn',
      title: isSessionOverride
        ? t('镜像屏临时放行中', 'Mirror override active')
        : t('镜像屏警示提醒', 'Mirroring warning'),
      suffix: t('注意投影隐私', 'Check projector'),
      detail: isSessionOverride
        ? t(
            '镜像屏临时放行中 · 注意投影隐私（仅当前会话有效，插拔显示器后自动撤销）',
            'Mirror override active · Check projector privacy (session only; auto-revokes on display change).',
          )
        : t(
            '当前为「仅警告不隐藏」策略，提词屏处于镜像状态，请注意观众投影隐私',
            'Warn Only policy is active on a mirrored display — check projector privacy.',
          ),
    };
  }
  if (code === 'no-stealth') {
    return {
      tone: 'error',
      code: 'no-stealth',
      title: tr('未开启防录屏'),
      detail: tr('系统防录屏保护未生效，录屏和共享屏幕可能会拍到提词'),
    };
  }
  if (code === 'partial-mirrored-safe') {
    return {
      tone: 'ok',
      code: 'ready',
      title: tr('部分镜像 · 已安全隔离'),
      detail: t(
        `镜像组放映 · 提词已安全锁定在「${safePrompterName}」`,
        `Mirrored stage · Prompter safely locked on "${safePrompterName}"`,
      ),
    };
  }
  if (code === 'console-live') {
    if (isPartialMirroredSafe) {
      return {
        tone: 'ok',
        code: 'console-live',
        title: tr('演讲工作台运行中'),
        suffix: t('镜像组安全隔离', 'Safe isolated'),
        detail: t(
          `镜像组放映 · 提词已安全锁定在「${safePrompterName}」`,
          `Mirrored stage · Prompter safely locked on "${safePrompterName}"`,
        ),
      };
    }
    return {
      tone: 'ok',
      code: 'console-live',
      title: tr('演讲工作台运行中'),
      detail: kToggle
        ? tr('双屏演讲工作台正在运行；按 {0} 可随时隐藏或恢复', kToggle)
        : tr('双屏演讲工作台正在运行'),
    };
  }
  if (code === 'hud-live') {
    if (isPartialMirroredSafe) {
      return {
        tone: 'ok',
        code: 'hud-live',
        title: tr('顶部浮窗开启中'),
        detail: t(
          `镜像组放映 · 提词已安全锁定在「${safePrompterName}」`,
          `Mirrored stage · Prompter safely locked on "${safePrompterName}"`,
        ),
      };
    }
    if (!live.hud.screen.internal) {
      return {
        tone: 'warn',
        code: 'hud-live',
        title: tr('顶部浮窗开启中'),
        detail: tr('位于「{0}」，看得到这块屏的人能看到；共享屏幕时请只共享放映窗口', live.hud.screen.name),
      };
    }
    return {
      tone: 'ok',
      code: 'hud-live',
      title: tr('顶部浮窗开启中'),
      detail: kToggle
        ? tr('已开启防录屏保护；按 {0} 可随时隐藏，共享屏幕时请只共享放映窗口', kToggle)
        : tr('已开启防录屏保护；共享屏幕时请只共享放映窗口'),
    };
  }
  if (isPartialMirroredSafe) {
    return {
      tone: 'ok',
      code: 'ready',
      title: tr('部分镜像 · 已安全隔离'),
      detail: t(
        `镜像组放映 · 提词已安全锁定在「${safePrompterName}」`,
        `Mirrored stage · Prompter safely locked on "${safePrompterName}"`,
      ),
    };
  }
  if (live.effectivePrompterMode === 'none') {
    return {
      tone: 'ok',
      code: 'ready',
      title: tr('不开启提词'),
      detail: t(
        '当前显示器组合已设为不显示提词，可在「放映 ▾」或设置中随时调整',
        'Prompter is turned off for this display setup. Change it anytime in Present or Settings.',
      ),
    };
  }
  return {
    tone: 'ok',
    code: 'ready',
    title: tr('提词就绪'),
    suffix: isMulti
      ? live.displayTopology === 'multi-extended'
        ? t('多屏工作台', 'Multi-display')
        : tr('双屏工作台')
      : undefined,
    detail: !autoShowOnPresent
      ? kToggle
        ? tr('已关闭放映时自动开启提词；需要时可在此手动开启或按 {0}，已开启防录屏保护', kToggle)
        : tr('已关闭放映时自动开启提词；需要时可在此手动开启，已开启防录屏保护')
      : isMulti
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

function cleanRpcError(err: unknown): string {
  return String(err instanceof Error ? err.message : err ?? tr('操作失败')).replace(
    /^Error invoking remote method '[^']+': (\w*Error: )?/,
    '',
  );
}

// Opened from the sidebar status pill: single manual HUD switch, topology/stealth facts,
// actionable mirror recovery/override controls, settings shortcut, and concise deck readiness.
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
  useUiLocale();
  const { message, modal } = AntApp.useApp();
  const [busyAction, setBusyAction] = useState(false);
  const [switchingExtend, setSwitchingExtend] = useState(false);
  const [restoringMirror, setRestoringMirror] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { hud } = live;
  const autoShowOn = settings.prompter?.autoShowOnPresent !== false;
  const code = resolveStatusCode(live);
  const h = hudStatus(live, settings.shortcuts, autoShowOn);
  const kToggle = formatShortcutLabel(formatShortcutHint(settings.shortcuts, 'hud.toggle'));
  const prompterActive = live.prompterActive ?? (!hud.userHidden && !hud.mirrorFused);
  const isConsoleTarget =
    live.activePrompterSurface === 'console' ||
    Boolean(
      live.stageActive &&
        live.effectivePrompterMode === 'console' &&
        live.sessionDualSurface !== 'hud',
    );
  const docks = { top: tr('顶部'), bottom: tr('底部'), left: tr('左侧'), right: tr('右侧') };
  const failed = deck?.slides.filter((s) => s.status === 'error' && !s.cards) ?? [];
  const missing = deck?.slides.filter((s) => !s.cards && s.status !== 'error') ?? [];
  const ready = deck?.slides.filter((s) => s.cards).length ?? 0;
  const edited = deck?.slides.filter((s) => s.edited).length ?? 0;

  const safety = live.prompterSafety;
  const displays = live.topology?.displays ?? [];
  const safePrompterName =
    resolveDisplayName(live, live.resolvedPrompterDisplayId ?? safety?.targetDisplayId) ??
    hud.screen.name;
  const suggestedSafeEntry = findDisplayById(displays, safety?.suggestedSafeDisplayId);
  const overrideTargetId =
    safety?.targetDisplayId ??
    live.resolvedPrompterDisplayId ??
    displays.find((d) => d.isMirrored)?.id ??
    displays[0]?.id ??
    null;
  const overrideTargetEntry = findDisplayById(displays, overrideTargetId);

  const topologyLabel =
    live.displayTopology === 'partial-mirrored' && !hud.mirrorFused
      ? t(
          `镜像组放映 · 提词锁定在「${safePrompterName}」`,
          `Mirrored stage · Prompter on "${safePrompterName}"`,
        )
      : live.displayTopology === 'multi-extended'
        ? t(
            `多屏扩展（${displays.length || 3} 屏）· 独立放映与提词`,
            `Multi-extended (${displays.length || 3} displays) · Decoupled Stage & Prompter`,
          )
        : live.displayTopology === 'dual-extended'
          ? tr('双屏扩展 · 放映开启演讲工作台')
          : code === 'mirror-override'
            ? t('镜像屏临时放行中 · 注意投影隐私', 'Mirror override active · Check projector')
            : live.displayTopology === 'mirrored' || hud.mirrorFused
              ? tr('屏幕镜像 · 已熔断保护')
              : live.displayTopology === 'probing'
                ? tr('正在检测屏幕拓扑…')
                : tr('单屏 · {0}（{1}）', hud.screen.name, docks[settings.hud.dock]);

  const stealthLabel = !hud.stealth
    ? tr('未开启（录屏与共享屏幕可见）')
    : code === 'mirror-override'
      ? t('临时放行中（镜像屏观众可能可见）', 'Override active (mirrored display visible)')
      : hud.mirrorFused
        ? tr('镜像保护已触发')
        : live.displayTopology === 'partial-mirrored'
          ? t('已开启（独立安全屏隔离）', 'Enabled (isolated safe display)')
          : !hud.screen.internal
            ? tr('已开启（位于外接屏，请勿面向观众）')
            : tr('已开启（共享时请只共享放映窗口）');

  const isPresenting = Boolean(live.stageActive || live.ppt.kind === 'show');
  const busy = busyAction || switchingExtend || restoringMirror;

  const handleMoveToSafe = async () => {
    if (!suggestedSafeEntry || busy) return;
    setBusyAction(true);
    try {
      await api.setDisplayConfig({ prompterDisplayId: suggestedSafeEntry.display.id });
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      if (mountedRef.current) setBusyAction(false);
    }
  };

  const handleConfirmOverride = () => {
    if (overrideTargetId == null || busy) return;
    confirmMirrorOverrideModal(modal, overrideTargetEntry?.name ?? null, async () => {
      if (mountedRef.current) setBusyAction(true);
      try {
        await api.setMirrorOverride(overrideTargetId);
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        if (mountedRef.current) setBusyAction(false);
      }
    });
  };

  const handleRestoreProtection = async () => {
    if (busy) return;
    setBusyAction(true);
    try {
      await api.setMirrorOverride(null);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      if (mountedRef.current) setBusyAction(false);
    }
  };

  const handleEnterTempExtend = async () => {
    if (busy) return;
    setSwitchingExtend(true);
    try {
      await api.enterTempExtendMode();
    } catch (err) {
      if (mountedRef.current) {
        message.error(tr('切换扩展模式失败：{0}', cleanRpcError(err)));
      }
    } finally {
      if (mountedRef.current) setSwitchingExtend(false);
    }
  };

  const handleRestoreTempMirror = async () => {
    if (busy) return;
    setRestoringMirror(true);
    try {
      await api.restoreTempMirrorMode();
    } catch (err) {
      if (mountedRef.current) {
        message.error(tr('恢复屏幕镜像失败：{0}', cleanRpcError(err)));
      }
    } finally {
      if (mountedRef.current) setRestoringMirror(false);
    }
  };

  const isMirrorFused = code === 'mirror-fused' || Boolean(hud.mirrorFused || safety?.fused);
  const canAutoExtend = Boolean(isMirrorFused && live.canAutoExtendMirror && !live.tempUnmirrorActive);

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

      {/* Calm temporary-extended status + 1-click restore mirroring */}
      {live.tempUnmirrorActive && (
        <div className="status-panel__recovery status-panel__recovery--calm" role="status">
          <div className="status-panel__recovery-pill">
            <RiComputerLine size={14} aria-hidden="true" />
            <span>
              {isPresenting
                ? tr('已临时切扩展 · 结束放映自动还原镜像')
                : t(
                    '已临时切扩展 · 可随时手动恢复镜像',
                    'Temporarily extended · restore mirroring anytime',
                  )}
            </span>
          </div>
          <div className="status-panel__recovery-actions">
            <Button
              size="small"
              loading={restoringMirror}
              disabled={busyAction || switchingExtend}
              onClick={() => void handleRestoreTempMirror()}
            >
              {tr('立即恢复镜像')}
            </Button>
          </div>
        </div>
      )}

      {/* Actionable mirror-fused recovery & Approved Decision #2 escape hatch */}
      {isMirrorFused && (canAutoExtend || suggestedSafeEntry || overrideTargetId != null) && (
        <div className="status-panel__recovery">
          <div className="status-panel__recovery-actions">
            {canAutoExtend && (
              <Button
                size="small"
                type="primary"
                loading={switchingExtend}
                disabled={busyAction || restoringMirror}
                onClick={() => void handleEnterTempExtend()}
              >
                {switchingExtend
                  ? tr('正在临时切换为扩展模式…')
                  : tr('临时切扩展并开启提词')}
              </Button>
            )}
            {suggestedSafeEntry && (
              <Button
                size="small"
                type="primary"
                loading={busyAction}
                disabled={switchingExtend || restoringMirror}
                icon={<RiShieldCheckLine size={13} />}
                onClick={() => void handleMoveToSafe()}
              >
                {t(
                  `移至安全屏「${suggestedSafeEntry.name}」`,
                  `Move to safe screen "${suggestedSafeEntry.name}"`,
                )}
              </Button>
            )}
            {overrideTargetId != null && (
              <Button
                size="small"
                disabled={busyAction || switchingExtend || restoringMirror}
                onClick={handleConfirmOverride}
              >
                {t('我已确认安全，临时显示', 'Confirm safe, show temporarily')}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Active session override amber banner + 1-click restore protection */}
      {code === 'mirror-override' && (
        <div className="status-panel__recovery">
          <div className="status-panel__recovery-pill">
            <RiErrorWarningLine size={14} aria-hidden="true" />
            <span>
              {safety?.overrideActive !== false
                ? t('镜像屏临时放行中 · 注意投影隐私', 'Mirror override active · Check projector')
                : t('镜像屏警示提醒 · 仅警告策略', 'Mirroring warning · Warn Only policy')}
            </span>
          </div>
          {safety?.overrideActive !== false && (
            <div className="status-panel__recovery-actions">
              <Button
                size="small"
                loading={busyAction}
                disabled={switchingExtend || restoringMirror}
                icon={<RiShieldCheckLine size={13} />}
                onClick={() => void handleRestoreProtection()}
              >
                {t('恢复保护', 'Restore protection')}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="status-panel__manual-row">
        <div className="status-panel__manual-label">
          <span>{isConsoleTarget ? tr('显示演讲工作台') : tr('在桌面显示顶部浮窗')}</span>
          {kToggle && <kbd className="status-panel__kbd">{kToggle}</kbd>}
        </div>
        <Switch
          size="small"
          checked={prompterActive}
          disabled={hud.mirrorFused || switchingExtend || restoringMirror}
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
