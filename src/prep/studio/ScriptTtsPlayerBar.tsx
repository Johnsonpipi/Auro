import { tr } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiCheckLine,
  RiCloseLine,
  RiLoader4Line,
  RiPauseFill,
  RiPlayFill,
  RiPlayList2Line,
  RiSettings3Line,
  RiSkipBackMiniFill,
  RiSkipForwardMiniFill,
  RiVolumeUpLine,
} from '@remixicon/react';
import { Popover, Tooltip } from 'antd';
import { memo, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { ttsProviderShortName, type ScriptTtsController } from './useScriptTts';

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface ScriptTtsPlayerBarProps {
  tts: ScriptTtsController;
  studioTheme?: {
    appearance: 'light' | 'dark';
    themeId: string;
    contrastStyle: CSSProperties;
  };
  onJumpToActiveSlide?: (slideIndex: number) => void;
  onOpenTtsSettings?: () => void;
}

export const ScriptTtsPlayerBar = memo(function ScriptTtsPlayerBar({
  tts,
  studioTheme,
  onJumpToActiveSlide,
  onOpenTtsSettings,
}: ScriptTtsPlayerBarProps) {
  useUiLocale();
  const [voiceOpen, setVoiceOpen] = useState(false);
  const { currentTime, duration } = useSyncExternalStore(
    tts.subscribePlayback,
    tts.getPlaybackSnapshot,
  );

  if (tts.activeSlideIndex === null || tts.status === 'idle') return null;

  const pageLabel = `P${String(tts.activeSlideIndex + 1).padStart(2, '0')}`;
  const pct = duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;
  const activeVoiceMeta = tts.voices.find((v) => v.id === tts.voice);
  const voiceShortLabel = activeVoiceMeta?.label.split(/[（(·—]/)[0].trim() || tts.voice || tr('默认音色');

  const voicePopover = (
    <div
      className="studio-tts-voice-pop studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme?.appearance}
      data-theme-id={studioTheme?.themeId}
      style={studioTheme?.contrastStyle}
    >
      <div className="studio-tts-voice-pop__head">
        <strong>{tr('切换试听音色')}</strong>
        <span>{ttsProviderShortName(tts.provider)}</span>
      </div>
      <div className="studio-tts-voice-pop__list">
        {tts.voices.map((v) => {
          const selected = v.id === tts.voice;
          return (
            <button
              key={v.id || '__default__'}
              type="button"
              className={`studio-tts-voice-pop__item ${selected ? 'is-selected' : ''}`}
              onClick={() => {
                setVoiceOpen(false);
                tts.changeVoice(v.id);
              }}
            >
              <span className="studio-tts-voice-pop__item-main">
                <span>{v.label}</span>
                {v.hint && <small>{v.hint}</small>}
              </span>
              {selected && <RiCheckLine size={14} />}
            </button>
          );
        })}
      </div>
      {onOpenTtsSettings && (
        <button
          type="button"
          className="studio-tts-voice-pop__footer"
          onClick={() => {
            setVoiceOpen(false);
            onOpenTtsSettings();
          }}
        >
          <RiSettings3Line size={13} />
          <span>{tr('配置 TTS API 与自定义音色…')}</span>
        </button>
      )}
    </div>
  );

  return (
    <div className="studio-tts-bar-wrap" role="region" aria-label={tr('口播稿试听播放器')}>
      <div className="studio-tts-bar">
        <div className="studio-tts-bar__transport">
          <Tooltip title={tr('上一页')}>
            <button
              type="button"
              className="studio-tts-bar__icon-btn"
              disabled={!tts.hasPrevSlide}
              aria-label={tr('试听上一页')}
              onClick={tts.playPrev}
            >
              <RiSkipBackMiniFill size={15} />
            </button>
          </Tooltip>

          <button
            type="button"
            className={`studio-tts-bar__play-btn ${tts.status === 'loading' ? 'is-loading' : ''}`}
            aria-label={tts.status === 'playing' ? tr('暂停试听') : tts.status === 'loading' ? tr('取消合成') : tr('继续试听')}
            onClick={tts.togglePlayPause}
          >
            {tts.status === 'loading' ? (
              <RiLoader4Line size={15} className="spin" />
            ) : tts.status === 'playing' ? (
              <RiPauseFill size={15} />
            ) : (
              <RiPlayFill size={15} />
            )}
          </button>

          <Tooltip title={tr('下一页')}>
            <button
              type="button"
              className="studio-tts-bar__icon-btn"
              disabled={!tts.hasNextSlide}
              aria-label={tr('试听下一页')}
              onClick={tts.playNext}
            >
              <RiSkipForwardMiniFill size={15} />
            </button>
          </Tooltip>
        </div>

        <button
          type="button"
          className="studio-tts-bar__meta"
          title={tr('定位到 {0} · {1}', pageLabel, tts.activeTitle)}
          onClick={() => onJumpToActiveSlide?.(tts.activeSlideIndex!)}
        >
          <span className="studio-tts-bar__page">{pageLabel}</span>
          <span className="studio-tts-bar__title">
            {tts.status === 'loading' ? tr('正在合成 {0}…', tts.activeTitle) : tts.activeTitle}
          </span>
        </button>

        <div className="studio-tts-bar__seek">
          <span className="studio-tts-bar__time">{formatClock(currentTime)}</span>
          <input
            type="range"
            className="studio-tts-bar__range"
            min={0}
            max={duration > 0 ? duration : 1}
            step={0.1}
            value={Math.min(currentTime, duration > 0 ? duration : 1)}
            disabled={duration <= 0}
            aria-label={tr('播放进度')}
            style={{ '--tts-pct': `${pct}%` } as CSSProperties}
            onChange={(e) => tts.seek(Number(e.target.value))}
          />
          <span className="studio-tts-bar__time">{formatClock(duration)}</span>
        </div>

        <div className="studio-tts-bar__controls">
          <Tooltip title={tr('切换试听倍速')}>
            <button type="button" className="studio-tts-bar__chip" onClick={tts.cycleSpeed}>
              {tts.speed.toFixed(tts.speed % 1 === 0 ? 1 : tts.speed * 100 % 10 === 0 ? 1 : 2)}×
            </button>
          </Tooltip>

          <Popover
            open={voiceOpen}
            onOpenChange={setVoiceOpen}
            trigger="click"
            placement="topRight"
            arrow={false}
            content={voicePopover}
          >
            <button
              type="button"
              className={`studio-tts-bar__chip ${voiceOpen ? 'is-active' : ''}`}
              title={tr('切换音色或配置 TTS API')}
            >
              <RiVolumeUpLine size={12} />
              <span>{voiceShortLabel}</span>
            </button>
          </Popover>

          <Tooltip title={tts.autoNext ? tr('已开启连播：播完自动续播下一页并预合成') : tr('开启连播下一页，检验跨页衔接')}>
            <button
              type="button"
              className={`studio-tts-bar__chip ${tts.autoNext ? 'is-active' : ''}`}
              onClick={() => tts.setAutoNext(!tts.autoNext)}
            >
              <RiPlayList2Line size={12} />
              <span>{tr('连播')}</span>
            </button>
          </Tooltip>

          <Tooltip title={tr('停止并关闭试听')}>
            <button
              type="button"
              className="studio-tts-bar__icon-btn"
              aria-label={tr('停止并关闭试听')}
              onClick={tts.stop}
            >
              <RiCloseLine size={15} />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
});
