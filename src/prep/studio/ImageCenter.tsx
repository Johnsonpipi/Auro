// The media center drawer: every <image-slot> (image or video) with its prompt, source and actions.
import {
  RiArrowRightSLine,
  RiCropLine,
  RiEyeLine,
  RiFilmLine,
  RiSparkling2Line,
  RiUpload2Line,
} from '@remixicon/react';
import { App as AntApp, Button, Input, Switch } from 'antd';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { ImageGenSettingsView, StudioProgress, StudioState } from '../../../electron/types';
import { api } from '../../api';
import { formatVideoDuration, verifyAndCommitStagedVideo } from './videoPoster';

export interface ImageCenterDrawerHandle {
  flushAllPrompts(): Promise<void>;
}

function cleanRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '操作失败');
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export const ImageCenterDrawerBody = forwardRef<
  ImageCenterDrawerHandle,
  {
    projectId: string;
    slots: StudioState['slots'];
    imageGen: ImageGenSettingsView;
    running: boolean;
    progress?: StudioProgress | null;
    isTemplateProject?: boolean;
    onStop?: () => void;
    onOpenSettings(): void;
    onJumpToSlot(slot: StudioState['slots'][number]): void;
    onReframeSlot(slot: StudioState['slots'][number]): void;
  }
>(function ImageCenterDrawerBody(
  {
    projectId,
    slots,
    imageGen,
    running,
    progress,
    isTemplateProject = false,
    onStop,
    onOpenSettings,
    onJumpToSlot,
    onReframeSlot,
  },
  ref,
) {
  const { message } = AntApp.useApp();
  const [busySlotId, setBusySlotId] = useState<string | null>(null);
  const [slotImgRev, setSlotImgRev] = useState<Record<string, number>>({});
  const flushPromptMapRef = useRef<Map<string, () => Promise<void>>>(new Map());
  const prevRunningRef = useRef(running);

  useImperativeHandle(
    ref,
    () => ({
      async flushAllPrompts() {
        const flushes = Array.from(flushPromptMapRef.current.values());
        if (flushes.length > 0) {
          await Promise.all(flushes.map((fn) => fn()));
        }
      },
    }),
    [],
  );

  // When an AI image batch run finishes, bump image revision for all slots so overwritten files bypass memory cache.
  useEffect(() => {
    if (prevRunningRef.current && !running) {
      setSlotImgRev((prev) => {
        const next: Record<string, number> = { ...prev };
        for (const s of slots) {
          if (s.src) next[s.slotId] = (next[s.slotId] ?? 0) + 1;
        }
        return next;
      });
    }
    prevRunningRef.current = running;
  }, [running, slots]);

  const bumpSlotRev = (slotId: string) => {
    setSlotImgRev((prev) => ({ ...prev, [slotId]: (prev[slotId] ?? 0) + 1 }));
  };

  const handleChooseImage = async (slotId: string) => {
    if (running || busySlotId) return;
    setBusySlotId(slotId);
    try {
      await api.studioChooseSlotImage(slotId);
      bumpSlotRev(slotId);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusySlotId(null);
    }
  };

  const handleChooseVideo = async (slotId: string) => {
    if (running || busySlotId || isTemplateProject) return;
    setBusySlotId(slotId);
    try {
      const staged = await api.studioChooseSlotVideo(slotId);
      if (!staged) return;
      const ok = await verifyAndCommitStagedVideo(staged, {
        commit: (sid, pid, rel, poster, dur) => api.studioCommitSlotVideo(sid, pid, rel, poster, dur),
        discard: (pid, rel, fresh) => api.studioDiscardStagedSlotVideo(pid, rel, fresh),
        onError: (msg) => message.warning(msg, 6),
      });
      if (ok) bumpSlotRev(slotId);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusySlotId(null);
    }
  };

  const handleGenerateSlot = async (slotId: string) => {
    if (running || busySlotId || imageGen.provider === 'off') return;
    setBusySlotId(slotId);
    try {
      // Flush any unsaved prompt edit before kicking off AI image generation
      const flush = flushPromptMapRef.current.get(slotId);
      if (flush) await flush();
      await api.studioGenerateImages([slotId], true);
      bumpSlotRev(slotId);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusySlotId(null);
    }
  };

  const channelLabel =
    imageGen.provider === 'codex'
      ? 'Codex CLI'
      : imageGen.provider === 'gemini'
        ? 'Gemini 生图'
        : imageGen.provider === 'openai'
          ? '云端生图'
          : '已关闭（仅本地上传）';

  const channelDetail =
    imageGen.provider === 'codex'
      ? imageGen.codexDetected
        ? imageGen.codexPath
        : '未检测到本机 codex，请检查设置'
      : imageGen.provider === 'gemini'
        ? imageGen.geminiModel
        : imageGen.provider === 'openai'
          ? imageGen.openaiModel
          : '在「设置 → 模型与服务」中开启 AI 生图通道';

  const channelTone: 'ok' | 'warn' | 'off' =
    imageGen.provider === 'off'
      ? 'off'
      : imageGen.provider === 'codex' && !imageGen.codexDetected
        ? 'warn'
        : 'ok';

  const isImaging = running && progress?.stage === 'imaging';
  const imagingDone = progress?.done ?? 0;
  const imagingTotal = progress?.total ?? 0;
  const imagingPct = imagingTotal > 0 ? Math.min(100, Math.round((imagingDone / imagingTotal) * 100)) : 0;
  const imagingLabel = (progress?.label || '正在批量生成插画与裁切')
    .replace(/[（(]\s*\d+\s*\/\s*\d+\s*[）)]/g, '')
    .replace(/…+$/g, '')
    .trim();

  if (slots.length === 0) {
    return (
      <p className="hint">
        当前演示文稿全部采用纯版式卡片与矢量图表，没有配图槽位。若某页需要大图呈现，可在右侧「版式·历史」切换为带配图的版式（如封面、目录、要点与配图等）。
      </p>
    );
  }

  return (
    <div className="studio-slot-list">
      <div className="studio-img-head">
        <div className="studio-img-channel">
          <div className="studio-img-channel__meta" title={channelDetail}>
            <span className="studio-img-channel__k">生图通道</span>
            <span className="studio-img-channel__v">{channelLabel}</span>
            <span
              className={`studio-img-channel__dot studio-img-channel__dot--${channelTone}`}
              aria-hidden="true"
            />
            {channelTone === 'warn' && <span className="studio-img-channel__warn">未检测到</span>}
          </div>
          <button type="button" className="studio-img-channel__switch" onClick={onOpenSettings}>
            <span>切换</span>
            <RiArrowRightSLine size={14} aria-hidden="true" />
          </button>
        </div>

        {isImaging && (
          <div className="studio-img-runbar" role="status" aria-live="polite">
            <div className="studio-img-runbar__top">
              <div className="studio-img-runbar__info">
                <span className="studio-img-runbar__dot" aria-hidden="true" />
                <span className="studio-img-runbar__label">{imagingLabel}</span>
                {imagingTotal > 0 && (
                  <span className="studio-img-runbar__count">
                    {imagingDone}/{imagingTotal}
                  </span>
                )}
              </div>
              {onStop && (
                <button type="button" className="studio-img-runbar__stop" onClick={onStop}>
                  停止
                </button>
              )}
            </div>
            <div className="studio-img-runbar__track" aria-hidden="true">
              <div
                className="studio-img-runbar__fill"
                style={{ width: `${Math.max(10, imagingPct)}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {slots.map((slot) => {
        const rev = slotImgRev[slot.slotId] ?? 0;
        const isVideo = slot.media === 'video';
        const thumbSrc = isVideo ? slot.poster || '' : slot.src;
        const baseUrl =
          thumbSrc && projectId
            ? thumbSrc.startsWith('data:') || thumbSrc.startsWith('studio:')
              ? thumbSrc
              : `studio://project/${encodeURIComponent(projectId)}/deck/${thumbSrc}`
            : '';
        const imgUrl =
          baseUrl && !baseUrl.startsWith('data:')
            ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}v=${rev}`
            : baseUrl;
        const slotBusy = busySlotId === slot.slotId;
        const durText = formatVideoDuration(slot.durationSec);

        return (
          <div key={`${projectId}:${slot.slotId}`} className="studio-slot-card">
            <div className="studio-slot-card__top">
              <div className="studio-slot-thumb">
                {imgUrl ? (
                  <img src={imgUrl} alt={slot.placeholder} />
                ) : isVideo ? (
                  <span>视频已置入</span>
                ) : (
                  <span>待配图</span>
                )}
              </div>
              <div className="studio-slot-info">
                <div className="studio-slot-tags">
                  <button
                    type="button"
                    className="studio-slot-jump-btn"
                    onClick={() => onJumpToSlot(slot)}
                    aria-label={`跳转到第 ${slot.slideIndex + 1} 页`}
                  >
                    P{String(slot.slideIndex + 1).padStart(2, '0')}
                  </button>
                  {isVideo ? (
                    <span className="studio-badge studio-badge--accent">
                      {durText ? `演示视频 · ${durText}` : '演示视频'}
                    </span>
                  ) : slot.userSource ? (
                    <span className="studio-badge studio-badge--warning">
                      需真实截图 / 实拍图
                    </span>
                  ) : (
                    <span className="studio-slot-kind">AI 插画槽位</span>
                  )}
                  {slot.src && (
                    <span className="studio-badge studio-badge--success">
                      已就绪
                    </span>
                  )}
                </div>
                <strong className="studio-slot-title">{slot.placeholder}</strong>
                <span className="hint">{slot.slideLabel}</span>
              </div>
            </div>

            {isVideo && (
              <div className="studio-video-opts-inline">
                <label className="studio-video-opt-toggle">
                  <span>翻页自动播</span>
                  <Switch
                    size="small"
                    checked={slot.autoplay !== false}
                    disabled={running || slotBusy}
                    onChange={(checked) =>
                      void api
                        .studioUpdateSlotVideoOptions(slot.slotId, { autoplay: checked })
                        .catch((err) => message.error(cleanRpcError(err)))
                    }
                  />
                </label>
                <label className="studio-video-opt-toggle">
                  <span>静音</span>
                  <Switch
                    size="small"
                    checked={Boolean(slot.muted)}
                    disabled={running || slotBusy}
                    onChange={(checked) =>
                      void api
                        .studioUpdateSlotVideoOptions(slot.slotId, { muted: checked })
                        .catch((err) => message.error(cleanRpcError(err)))
                    }
                  />
                </label>
                <label className="studio-video-opt-toggle">
                  <span>循环</span>
                  <Switch
                    size="small"
                    checked={Boolean(slot.loop)}
                    disabled={running || slotBusy}
                    onChange={(checked) =>
                      void api
                        .studioUpdateSlotVideoOptions(slot.slotId, { loop: checked })
                        .catch((err) => message.error(cleanRpcError(err)))
                    }
                  />
                </label>
              </div>
            )}

            {!isVideo && !slot.userSource && (
              <div className="studio-field">
                <label>AI 英文生图提示词（失焦自动保存，批量生图时自动附带风格参考图并按槽位比例居中裁切）</label>
                <SlotPromptInput
                  projectId={projectId}
                  slotId={slot.slotId}
                  value={slot.prompt}
                  disabled={running || slotBusy}
                  flushMapRef={flushPromptMapRef}
                  onSave={async (prompt, lockedProjectId) => {
                    try {
                      await api.studioUpdateSlotPrompt(slot.slotId, prompt, lockedProjectId || undefined);
                    } catch (err) {
                      message.error(cleanRpcError(err));
                    }
                  }}
                />
              </div>
            )}

            <div className="studio-slot-actions">
              <Button
                size="small"
                icon={<RiUpload2Line size={13} />}
                loading={slotBusy}
                disabled={running || (busySlotId !== null && !slotBusy)}
                onClick={() => void handleChooseImage(slot.slotId)}
              >
                {isVideo ? '换为本地图' : '上传本地图'}
              </Button>
              {!isTemplateProject && (
                <Button
                  size="small"
                  icon={<RiFilmLine size={13} />}
                  loading={slotBusy}
                  disabled={running || (busySlotId !== null && !slotBusy)}
                  onClick={() => void handleChooseVideo(slot.slotId)}
                >
                  {isVideo ? '替换视频' : '插入视频'}
                </Button>
              )}
              {!isVideo && !slot.userSource && (
                <Button
                  size="small"
                  className="studio-slot-ai-btn"
                  icon={<RiSparkling2Line size={13} />}
                  loading={slotBusy}
                  disabled={running || imageGen.provider === 'off' || (busySlotId !== null && !slotBusy)}
                  onClick={() => void handleGenerateSlot(slot.slotId)}
                >
                  {slot.src ? '重新 AI 生成' : 'AI 生成此图'}
                </Button>
              )}
              {!isVideo && slot.src && (
                <Button size="small" icon={<RiCropLine size={13} />} onClick={() => onReframeSlot(slot)}>
                  画布拖拽裁剪
                </Button>
              )}
              <Button size="small" type="text" className="studio-slot-link-btn" icon={<RiEyeLine size={13} />} onClick={() => onJumpToSlot(slot)}>
                跳到此页
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
});

function SlotPromptInput({
  projectId,
  slotId,
  value,
  disabled,
  flushMapRef,
  onSave,
}: {
  projectId: string;
  slotId: string;
  value: string;
  disabled: boolean;
  flushMapRef: React.MutableRefObject<Map<string, () => Promise<void>>>;
  onSave(v: string, expectedProjectId: string): Promise<void>;
}) {
  const [draft, setDraft] = useState(value);
  const lockedProjectIdRef = useRef(projectId);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const savedValueRef = useRef(value);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  useEffect(() => {
    setDraft(value);
    savedValueRef.current = value;
  }, [value]);

  useEffect(() => {
    const lockedProjectId = lockedProjectIdRef.current;
    const flush = async () => {
      if (draftRef.current !== savedValueRef.current) {
        const next = draftRef.current;
        savedValueRef.current = next;
        await onSaveRef.current(next, lockedProjectId);
      }
    };
    const map = flushMapRef.current;
    map.set(slotId, flush);
    return () => {
      if (map.get(slotId) === flush) {
        map.delete(slotId);
      }
      void flush();
    };
  }, [slotId, flushMapRef]);

  return (
    <Input.TextArea
      rows={2}
      value={draft}
      disabled={disabled}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (draft !== savedValueRef.current) {
          savedValueRef.current = draft;
          void onSave(draft, lockedProjectIdRef.current);
        }
      }}
      placeholder="Editorial illustration / architectural visual prompt..."
    />
  );
}
