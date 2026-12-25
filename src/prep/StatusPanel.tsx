import { RiCheckboxCircleFill, RiErrorWarningFill, RiFilePpt2Line, RiPlayFill, RiSparkling2Line } from '@remixicon/react';
import { Button, Switch, Tooltip } from 'antd';
import { deckTitle, isPdfPath } from '../../electron/deck-match';
import { formatShortcutHint } from '../../electron/shortcuts';
import type { Deck, LiveState, PrepProgress, PresentationInfo, SettingsView, ShortcutBindings } from '../../electron/types';
import { formatShortcutLabel } from '../shared/platform';
import type { StatusSummary } from './Sidebar';

const SECONDS_PER_SLIDE = 20;

// What the floating window is doing right now, and whether the audience could see it.
export function hudStatus(hud: LiveState['hud'], shortcuts?: ShortcutBindings): StatusSummary {
  const kToggle = formatShortcutLabel(formatShortcutHint(shortcuts, 'hud.toggle'));
  if (hud.userHidden) return { tone: 'idle', title: '浮窗已关闭', detail: kToggle ? `点开关或按 ${kToggle} 开启` : '点右侧开关开启' };
  if (!hud.stealth) return { tone: 'error', title: '浮窗没有隐身', detail: '录屏和共享屏幕会拍到它' };
  if (hud.mirrorFused) return { tone: 'warn', title: '浮窗已暂停', detail: '屏幕正在镜像，投影上会出现，所以先不显示' };
  if (hud.hidden) return { tone: 'idle', title: '浮窗已关闭', detail: kToggle ? `点开关或按 ${kToggle} 开启` : '点右侧开关开启' };
  if (!hud.screen.internal) return { tone: 'warn', title: `浮窗在「${hud.screen.name}」上`, detail: '看得到这块屏的人能看到；共享屏幕时请只共享放映窗口' };
  return { tone: 'ok', title: '已开启防录屏保护', detail: '共享屏幕时请只共享放映窗口；部分应用整屏共享仍可能拍到浮窗' };
}

// The open deck in one line: still being written, missing pages, or ready.
export function deckStatus(deck: Deck | null, progress: PrepProgress | null, preparing: boolean, open?: PresentationInfo): StatusSummary | null {
  if (preparing && progress) {
    const text =
      progress.stage === 'generating' ? `正在生成 ${progress.done} / ${progress.total}` : progress.stage === 'exporting' ? '正在从 PowerPoint 导出画面…' : progress.stage === 'uploading' ? '正在上传画面…' : '正在准备…';
    return { tone: 'busy', title: '', detail: text };
  }
  if (!deck) return null;
  const failed = deck.slides.filter((s) => s.status === 'error' && !s.cards).length;
  const missing = deck.slides.filter((s) => !s.cards && s.status !== 'error').length;
  if (failed) return { tone: 'error', title: '', detail: `${failed} 页生成失败` };
  if (missing) return { tone: 'warn', title: '', detail: `还差 ${missing} 页没有提词卡` };
  if (isPdfPath(deck.sourcePath)) return { tone: 'ok', title: '', detail: '可直接全屏放映' };
  if (!open) return { tone: 'warn', title: '', detail: '在 PowerPoint 里打开后就能放映' };
  return { tone: 'ok', title: '', detail: '可以放映了' };
}

interface Props {
  hud: LiveState['hud'];
  settings: SettingsView;
  deck: Deck | null;
  progress: PrepProgress | null;
  preparing: boolean;
  stopping: boolean;
  running: boolean;
  open?: PresentationInfo;
  onToggleHud(visible: boolean): void;
  onAdjustHud(): void;
  onStop(): void;
  onJumpTo(index: number): void;
  onOpenInPowerPoint(): void;
  onStartShow(): void;
  onGenerateAll(): void;
}

// Opened from the bottom of the sidebar: the details behind the one-line status, and what to do about them.
export function StatusPanel({ hud, settings, deck, progress, preparing, stopping, running, open, onToggleHud, onAdjustHud, onStop, onJumpTo, onOpenInPowerPoint, onStartShow, onGenerateAll }: Props) {
  const h = hudStatus(hud, settings.shortcuts);
  const kToggle = formatShortcutLabel(formatShortcutHint(settings.shortcuts, 'hud.toggle'));
  const toggleParen = kToggle ? `（${kToggle}）` : '';
  const hudVisible = !hud.userHidden && !hud.mirrorFused;
  const docks = { top: '顶部', bottom: '底部', left: '左侧', right: '右侧' };
  const failed = deck?.slides.filter((s) => s.status === 'error' && !s.cards) ?? [];
  const missing = deck?.slides.filter((s) => !s.cards && s.status !== 'error') ?? [];
  const ready = deck?.slides.filter((s) => s.cards).length ?? 0;
  const edited = deck?.slides.filter((s) => s.edited).length ?? 0;
  const pdf = deck ? isPdfPath(deck.sourcePath) : false;

  return (
    <div className="status-panel">
      <div className={`status-panel__title status-panel__title--${h.tone}`}>
        <i />
        <span>{h.title}</span>
        <Tooltip
          title={
            hud.mirrorFused
              ? '屏幕镜像中已自动暂停'
              : hudVisible
                ? kToggle
                  ? `关闭浮窗 · ${kToggle}`
                  : '关闭浮窗'
                : kToggle
                  ? `开启浮窗 · ${kToggle}`
                  : '开启浮窗'
          }
        >
          <span className="status-panel__switch">
            <Switch size="small" checked={hudVisible} disabled={hud.mirrorFused} onChange={onToggleHud} aria-label={hudVisible ? '关闭浮窗' : '开启浮窗'} />
          </span>
        </Tooltip>
      </div>
      <p className="status-panel__text">{h.detail}</p>

      <dl className="status-panel__facts">
        <dt>浮窗位置</dt>
        <dd>
          {hud.screen.name} · {docks[settings.hud.dock]}
          <button type="button" className="link-button" onClick={onAdjustHud}>
            调整
          </button>
        </dd>
        {deck && (
          <>
            <dt>提词卡</dt>
            <dd>
              <span className="status-panel__deck">{deckTitle(deck.name)}</span>
              {ready} / {deck.slides.length} 页已写好{edited ? `，${edited} 页手改过` : ''}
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
                {progress.done < progress.total ? `还要大约 ${formatDuration(Math.ceil((progress.total - progress.done) / settings.concurrency) * SECONDS_PER_SLIDE)}。` : '马上就好。'}
                写好的页可以先看，生成完不会跳走。
              </span>
            </>
          ) : (
            <>
              <div className="progress-bar progress-bar--block progress-bar--indeterminate" />
              <span className="status-panel__text">{pdf ? '正在读取 PDF 页面，读完就开始逐页生成。' : '正在读取和导出页面，读完就开始逐页生成。'}</span>
            </>
          )}
          <Button onClick={onStop} disabled={stopping}>
            {stopping ? '正在停止…' : '停止'}
          </Button>
        </div>
      ) : deck ? (
        <div className="status-panel__block">
          {failed.length > 0 ? (
            <>
              <span className="status-panel__line status-panel__line--error">
                <RiErrorWarningFill size={15} />
                {failed.length} 页生成失败
              </span>
              <Button onClick={() => onJumpTo(failed[0].index)}>去 P{failed[0].index} 看看</Button>
            </>
          ) : missing.length > 0 ? (
            <>
              <span className="status-panel__text">还有 {missing.length} 页没有提词卡，放映到这些页时浮窗会是空的。</span>
              <Button onClick={() => onJumpTo(missing[0].index)}>去 P{missing[0].index} 看看</Button>
            </>
          ) : pdf ? (
            <>
              <span className="status-panel__line status-panel__line--ok">
                <RiCheckboxCircleFill size={15} />
                {hud.userHidden
                  ? `可以直接在应用内全屏放映；需要提词时先打开上方浮窗开关${toggleParen}。`
                  : '可以直接在应用内全屏放映，浮窗会隐身悬浮在画面上方跟着翻页。'}
              </span>
              <Button type="primary" icon={<RiPlayFill size={15} />} onClick={onStartShow} disabled={running}>
                放映
              </Button>
            </>
          ) : !open ? (
            <>
              <span className="status-panel__text">
                {hud.userHidden
                  ? `点「放映」会在 PowerPoint 里打开并从第 1 页放映；需要提词时记得打开上方浮窗开关${toggleParen}。`
                  : '浮窗跟着 PowerPoint 翻页。点「放映」会先在 PowerPoint 里打开这份演示文稿，再从第 1 页开始放映。'}
              </span>
              <div className="status-panel__buttons">
                <Button type="primary" icon={<RiPlayFill size={15} />} onClick={onStartShow} disabled={running}>
                  放映
                </Button>
                <Button icon={<RiFilePpt2Line size={15} />} onClick={onOpenInPowerPoint}>
                  只打开
                </Button>
              </div>
            </>
          ) : (
            <>
              <span className="status-panel__line status-panel__line--ok">
                <RiCheckboxCircleFill size={15} />
                {hud.userHidden ? `可以放映了；需要提词时先打开上方浮窗开关${toggleParen}。` : '可以放映了，浮窗会跟着 PowerPoint 翻页。'}
              </span>
              <Button type="primary" icon={<RiPlayFill size={15} />} onClick={onStartShow} disabled={running}>
                放映
              </Button>
            </>
          )}
          <button type="button" className="status-panel__ghost" onClick={onGenerateAll} disabled={running}>
            <RiSparkling2Line size={14} />
            重新生成全部
          </button>
        </div>
      ) : null}
    </div>
  );
}

function formatDuration(seconds: number) {
  if (seconds < 60) return `${Math.max(10, Math.round(seconds / 10) * 10)} 秒`;
  return `${Math.round(seconds / 60)} 分钟`;
}
