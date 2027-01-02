// The media center drawer: fused two-tab drawer (`本稿槽位` | `资源库`) with instant zero-LLM asset slot placement.
import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowRightSLine,
  RiAtLine,
  RiCropLine,
  RiEyeLine,
  RiFilmLine,
  RiImage2Line,
  RiSparkling2Line,
  RiUpload2Line,
} from '@remixicon/react';
import { App as AntApp, Button, Input, Switch } from 'antd';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type {
  AssetKind,
  AssetSummary,
  ImageGenSettingsView,
  StudioProgress,
  StudioState,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { AssetBrowser } from '../assets/AssetBrowser';
import { useOptionalAssetLibraryContext } from '../assets/AssetLibraryContext';
import { AssetPickerModal } from '../assets/AssetPickerModal';
import { AssetSelect, type AssetSelectOption } from '../assets/AssetSelect';
import { AssetUploadModal, type StagedUploadItem } from '../assets/AssetUploadModal';
import { SegmentedTabs } from '../shared/OverviewControls';
import { formatVideoDuration, verifyAndCommitStagedVideo } from './videoPoster';

const EMPTY_ASSETS: readonly AssetSummary[] = [];
const EMPTY_STAGED_ITEMS: StagedUploadItem[] = [];

type ImageCenterTab = 'slots' | 'library';

export function resolveSlotDefaultKind(
  slot: { placeholder?: string; slideLabel?: string; userSource?: boolean },
  assets: readonly AssetSummary[],
): AssetKind | 'all' {
  const hint = `${slot.placeholder ?? ''} ${slot.slideLabel ?? ''}`.toLowerCase();
  let candidate: AssetKind | 'all' = 'all';
  if (/logo|徽标|标志|品牌标识|台标/.test(hint)) candidate = 'logo';
  else if (/icon|图标/.test(hint)) candidate = 'icon';
  else if (/照片|实拍|场景|团队|现场|人物/.test(hint)) candidate = 'photo';
  else if (slot.userSource) candidate = 'product';
  if (candidate === 'all') return 'all';
  const hasMatch = assets.some((a) => a.kind === candidate);
  return hasMatch ? candidate : 'all';
}

export interface ImageCenterDrawerHandle {
  flushAllPrompts(): Promise<void>;
}

function cleanRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

const SAFE_IMAGE_CENTER_DATA_RE =
  /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);base64,[a-z0-9+/]+={0,2}$/i;
const HAS_URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function safeDecodePercentRepeated(raw: string): string {
  let cur = raw;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = cur.replace(/%[0-9a-f]{2}/gi, (hex) =>
      String.fromCharCode(parseInt(hex.slice(1), 16)),
    );
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * Whitelist-validates an <image-slot> thumbnail src/poster before rendering inside the privileged
 * main window. Only allows:
 *  1. Safe raster base64 data URIs (`data:image/(png|jpe?g|webp|gif|avif|bmp);base64,...`)
 *  2. Valid `https://` URLs (rendered directly, never concatenated onto `studio://`)
 *  3. Project-internal relative paths that contain no `..` traversal, backslashes, schemes, or leading slashes
 * Arbitrary `studio:` URLs (which could bypass cross-project isolation from the main window) are strictly rejected.
 */
export function resolveSafeImageCenterThumbSrc(projectId: string, rawSrc: string): string {
  if (typeof rawSrc !== 'string') return '';
  const trimmed = rawSrc.trim();
  if (!trimmed) return '';

  // 1. Safe raster data:image/*;base64,...
  if (/^data:/i.test(trimmed)) {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return '';
    const compact = trimmed.replace(/\s+/g, '');
    return SAFE_IMAGE_CENTER_DATA_RE.test(compact) ? compact : '';
  }

  // Reject any ASCII control characters in non-data URLs / relative paths
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '';

  // 2. Valid https:// URL
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' && parsed.hostname) {
        return parsed.href;
      }
    } catch {
      return '';
    }
    return '';
  }

  // 3. Strictly reject any other scheme (including studio:, http:, file:, javascript:, vbscript:, blob:),
  //    protocol-relative `//`, leading `/` or `\`, or any backslash.
  const compactNoWs = trimmed.replace(/\s+/g, '');
  if (
    HAS_URL_SCHEME_RE.test(compactNoWs) ||
    compactNoWs.startsWith('/') ||
    compactNoWs.startsWith('\\') ||
    trimmed.includes('\\')
  ) {
    return '';
  }

  // Require valid projectId for project-internal relative paths
  if (
    typeof projectId !== 'string' ||
    !projectId.trim() ||
    projectId === '.' ||
    projectId === '..' ||
    /[/\\]/.test(projectId)
  ) {
    return '';
  }

  // Reject fragments (not valid deck asset paths and would break `?v=` cache busting)
  if (trimmed.includes('#')) return '';
  const qIdx = trimmed.indexOf('?');
  const rawPathPart = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  const queryPart = qIdx >= 0 ? trimmed.slice(qIdx) : '';
  if (!rawPathPart) return '';

  // Decode percent sequences repeatedly (resists %2e%2e, %252e%252e, %2f, %5c, %3a, and %ZZ tricks)
  const decodedPath = safeDecodePercentRepeated(rawPathPart);
  if (
    /[\u0000-\u001f\u007f]/.test(decodedPath) ||
    decodedPath.includes('\\') ||
    decodedPath.startsWith('/') ||
    HAS_URL_SCHEME_RE.test(decodedPath.replace(/\s+/g, ''))
  ) {
    return '';
  }

  for (const seg of decodedPath.split('/')) {
    if (seg.replace(/[\u0000-\u0020\u007f]+/g, '') === '..') return '';
  }

  const normalizedSegments: string[] = [];
  for (const seg of rawPathPart.split('/')) {
    if (!seg || seg === '.') continue;
    const decodedSeg = safeDecodePercentRepeated(seg);
    const cleanDecoded = decodedSeg.replace(/[\u0000-\u0020\u007f]+/g, '');
    if (decodedSeg.includes('/') || decodedSeg.includes('\\') || cleanDecoded === '..') {
      return '';
    }
    if (cleanDecoded === '.') continue;
    normalizedSegments.push(seg);
  }
  if (normalizedSegments.length === 0) return '';

  const safeRelPath = normalizedSegments.join('/');
  return `studio://project/${encodeURIComponent(projectId)}/deck/${safeRelPath}${queryPart}`;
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
    wikis?: WikiSummary[];
    activeWikiId?: string | null;
    selectedSlotId?: string | null;
    pickerZIndex?: number;
    onStop?: () => void;
    onOpenSettings(): void;
    onJumpToSlot(slot: StudioState['slots'][number]): void;
    onReframeSlot(slot: StudioState['slots'][number]): void;
    onMentionAssetInComposer?(asset: AssetSummary): void;
    onAssetDragStateChange?(dragging: boolean): void;
  }
>(function ImageCenterDrawerBody(
  {
    projectId,
    slots,
    imageGen,
    running,
    progress,
    isTemplateProject = false,
    wikis = [],
    activeWikiId = null,
    selectedSlotId = null,
    pickerZIndex,
    onStop,
    onOpenSettings,
    onJumpToSlot,
    onReframeSlot,
    onMentionAssetInComposer,
    onAssetDragStateChange,
  },
  ref,
) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const assetLib = useOptionalAssetLibraryContext();
  const libraryAssets = assetLib?.assets ?? EMPTY_ASSETS;
  const [activeTab, setActiveTab] = useState<ImageCenterTab>('slots');
  const [drawerSlotId, setDrawerSlotId] = useState<string | null>(() => selectedSlotId);
  const [pickerSlot, setPickerSlot] = useState<StudioState['slots'][number] | null>(null);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [uploadDefaultKind, setUploadDefaultKind] = useState<AssetKind | 'auto'>('auto');
  const [busySlotId, setBusySlotId] = useState<string | null>(null);
  const [slotImgRev, setSlotImgRev] = useState<Record<string, number>>({});
  const flushPromptMapRef = useRef<Map<string, () => Promise<void>>>(new Map());
  const prevRunningRef = useRef(running);

  useEffect(() => {
    if (selectedSlotId) setDrawerSlotId(selectedSlotId);
  }, [selectedSlotId]);

  const effectiveTargetSlot = useMemo(
    () => (drawerSlotId ? slots.find((s) => s.slotId === drawerSlotId) ?? null : null),
    [slots, drawerSlotId],
  );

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

  const bumpSlotRev = useCallback((slotId: string) => {
    setSlotImgRev((prev) => ({ ...prev, [slotId]: (prev[slotId] ?? 0) + 1 }));
  }, []);

  const handleApplyAssetToSlot = useCallback(
    async (slotId: string, asset: AssetSummary) => {
      if (running || busySlotId) return;
      setBusySlotId(slotId);
      try {
        await api.studioApplyAssetToSlot(slotId, asset.id, projectId || undefined);
        bumpSlotRev(slotId);
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusySlotId(null);
      }
    },
    [running, busySlotId, projectId, bumpSlotRev, message],
  );

  const handleLibraryCardPick = useCallback(
    (asset: AssetSummary) => {
      if (effectiveTargetSlot && !running) {
        void handleApplyAssetToSlot(effectiveTargetSlot.slotId, asset);
        return;
      }
      if (onMentionAssetInComposer) {
        onMentionAssetInComposer(asset);
      }
    },
    [effectiveTargetSlot, running, handleApplyAssetToSlot, onMentionAssetInComposer],
  );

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
        ? tr('Gemini 生图')
        : imageGen.provider === 'openai'
          ? tr('云端生图')
          : tr('已关闭（仅本地上传）');

  const channelDetail =
    imageGen.provider === 'codex'
      ? imageGen.codexDetected
        ? imageGen.codexPath
        : tr('未检测到本机 codex，请检查设置')
      : imageGen.provider === 'gemini'
        ? imageGen.geminiModel
        : imageGen.provider === 'openai'
          ? imageGen.openaiModel
          : tr('在「设置 → 模型与服务」中开启 AI 生图通道');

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
  const imagingLabel = (progress?.label || tr('正在批量生成插画与裁切'))
    .replace(/[（(]\s*\d+\s*\/\s*\d+\s*[）)]/g, '')
    .replace(/…+$/g, '')
    .trim();

  const drawerTabItems = useMemo(
    () => [
      { value: 'slots' as const, label: tr('本稿槽位'), count: slots.length },
      { value: 'library' as const, label: tr('资源库'), count: libraryAssets.length },
    ],
    [uiLocale(), slots.length, libraryAssets.length],
  );

  const slotSelectOptions = useMemo<AssetSelectOption<string>[]>(
    () => [
      { value: '', label: tr('不填入槽位（点击卡片带入对话 @）') },
      ...slots.map((s) => ({
        value: s.slotId,
        label: `P${String(s.slideIndex + 1).padStart(2, '0')} · ${s.placeholder}`,
        group: tr('本稿配图槽位'),
      })),
    ],
    [uiLocale(), slots],
  );

  return (
    <div className="studio-img-drawer-body">
      <div className="studio-img-drawer-tabs">
        <SegmentedTabs<ImageCenterTab>
          label={tr('配图中心视图')}
          items={drawerTabItems}
          value={activeTab}
          onChange={(next) => setActiveTab(next)}
        />
      </div>

      {activeTab === 'library' ? (
        <div className="studio-img-lib-pane">
          <div className="studio-img-lib-bar">
            {slots.length > 0 ? (
              <>
                <div className="studio-img-lib-bar__row">
                  <label className="studio-img-lib-bar__label" htmlFor="studio-img-lib-target-slot">
                    {tr('目标槽位')}
                  </label>
                  <AssetSelect
                    id="studio-img-lib-target-slot"
                    size="sm"
                    className="studio-img-lib-bar__select"
                    ariaLabel={tr('目标槽位')}
                    value={effectiveTargetSlot?.slotId ?? ''}
                    options={slotSelectOptions}
                    disabled={running || busySlotId !== null}
                    onChange={(val) => setDrawerSlotId(val || null)}
                  />
                </div>
                <p className="studio-img-lib-bar__hint">
                  {effectiveTargetSlot
                    ? running
                      ? tr('当前正在生成中，暂不支持槽位替换；可点击卡片 @ 按钮带入对话。')
                      : tr('单击卡片填入 P{0} 槽位，或直接拖到画布配图槽位替换。', String(effectiveTargetSlot.slideIndex + 1).padStart(2, '0'))
                    : tr('单击卡片带入对话 (@)，选上方目标槽位一键落位，或直接拖到画布配图槽位。')}
                </p>
              </>
            ) : (
              <p className="studio-img-lib-bar__hint">
                <RiAtLine size={12} aria-hidden="true" />
                <span>{tr('单击素材卡片或 @ 按钮即可将其带入当前对话作为参考素材。')}</span>
              </p>
            )}
          </div>

          <AssetBrowser
            mode="pick-single"
            compact
            wikis={wikis}
            activeWikiId={activeWikiId}
            searchShortcut={false}
            persistState={false}
            showBrandStrip={false}
            modalZIndex={pickerZIndex}
            draggableCards={!running}
            onCardDragStart={() => onAssetDragStateChange?.(true)}
            onCardDragEnd={() => onAssetDragStateChange?.(false)}
            onPick={handleLibraryCardPick}
            onMentionInChat={onMentionAssetInComposer}
            onUploadClick={(defaultKind) => {
              setUploadDefaultKind(defaultKind ?? 'auto');
              setUploadModalOpen(true);
            }}
          />
        </div>
      ) : slots.length === 0 ? (
        <div className="studio-img-empty">
          <p className="hint">
            {tr('当前演示文稿全部采用纯版式卡片与矢量图表，没有配图槽位。若某页需要大图呈现，可在右侧「版式·历史」切换为带配图的版式（如封面、目录、要点与配图等），或切至上方「资源库」直接将素材带入对话。')}
          </p>
        </div>
      ) : (
        <div className="studio-slot-list">
          <div className="studio-img-head">
            <div className="studio-img-channel">
              <div className="studio-img-channel__meta" title={channelDetail}>
                <span className="studio-img-channel__k">{tr('生图通道')}</span>
                <span className="studio-img-channel__v">{channelLabel}</span>
                <span
                  className={`studio-img-channel__dot studio-img-channel__dot--${channelTone}`}
                  aria-hidden="true"
                />
                {channelTone === 'warn' && <span className="studio-img-channel__warn">{tr('未检测到')}</span>}
              </div>
              <button type="button" className="studio-img-channel__switch" onClick={onOpenSettings}>
                <span>{tr('切换')}</span>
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
                      {tr('停止')}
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
            const baseUrl = resolveSafeImageCenterThumbSrc(projectId, thumbSrc);
            const imgUrl =
              baseUrl && baseUrl.startsWith('studio://')
                ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}v=${rev}`
                : baseUrl;
            const slotBusy = busySlotId === slot.slotId;
            const isTargetSlot = effectiveTargetSlot?.slotId === slot.slotId;
            const durText = formatVideoDuration(slot.durationSec);

            return (
              <div
                key={`${projectId}:${slot.slotId}`}
                className={`studio-slot-card ${isTargetSlot ? 'is-target-slot' : ''}`}
                onClick={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('button, input, textarea, select, label, .ant-switch')) return;
                  setDrawerSlotId(slot.slotId);
                }}
              >
                <div className="studio-slot-card__top">
                  <div className="studio-slot-thumb">
                    {imgUrl ? (
                      <img src={imgUrl} alt={slot.placeholder} />
                    ) : isVideo ? (
                      <span>{tr('视频已置入')}</span>
                    ) : (
                      <span>{tr('待配图')}</span>
                    )}
                  </div>
                  <div className="studio-slot-info">
                    <div className="studio-slot-tags">
                      <button
                        type="button"
                        className="studio-slot-jump-btn"
                        onClick={() => onJumpToSlot(slot)}
                        aria-label={tr('跳转到第 {0} 页', slot.slideIndex + 1)}
                      >
                        P{String(slot.slideIndex + 1).padStart(2, '0')}
                      </button>
                      {isVideo ? (
                        <span className="studio-badge studio-badge--accent">
                          {durText ? tr('演示视频 · {0}', durText) : tr('演示视频')}
                        </span>
                      ) : slot.userSource ? (
                        <span className="studio-badge studio-badge--warning">
                          {tr('需真实截图 / 实拍图')}
                        </span>
                      ) : (
                        <span className="studio-slot-kind">{tr('AI 插画槽位')}</span>
                      )}
                      {slot.src && (
                        <span className="studio-badge studio-badge--success">
                          {tr('已就绪')}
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
                      <span>{tr('翻页自动播')}</span>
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
                      <span>{tr('静音')}</span>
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
                      <span>{tr('循环')}</span>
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
                    <label>{tr('AI 英文生图提示词（失焦自动保存，批量生图时自动附带风格参考图并按槽位比例居中裁切）')}</label>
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
                    icon={<RiImage2Line size={13} />}
                    loading={slotBusy}
                    disabled={running || (busySlotId !== null && !slotBusy)}
                    onClick={() => {
                      setDrawerSlotId(slot.slotId);
                      setPickerSlot(slot);
                    }}
                  >
                    {tr('从资源库选')}
                  </Button>
                  <Button
                    size="small"
                    icon={<RiUpload2Line size={13} />}
                    loading={slotBusy}
                    disabled={running || (busySlotId !== null && !slotBusy)}
                    onClick={() => void handleChooseImage(slot.slotId)}
                  >
                    {isVideo ? tr('换为本地图') : tr('上传本地图')}
                  </Button>
                  {!isTemplateProject && (
                    <Button
                      size="small"
                      icon={<RiFilmLine size={13} />}
                      loading={slotBusy}
                      disabled={running || (busySlotId !== null && !slotBusy)}
                      onClick={() => void handleChooseVideo(slot.slotId)}
                    >
                      {isVideo ? tr('替换视频') : tr('插入视频')}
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
                      {slot.src ? tr('重新 AI 生成') : tr('AI 生成此图')}
                    </Button>
                  )}
                  {!isVideo && slot.src && (
                    <Button size="small" icon={<RiCropLine size={13} />} onClick={() => onReframeSlot(slot)}>
                      {tr('画布拖拽裁剪')}
                    </Button>
                  )}
                  <Button size="small" type="text" className="studio-slot-link-btn" icon={<RiEyeLine size={13} />} onClick={() => onJumpToSlot(slot)}>
                    {tr('跳到此页')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AssetPickerModal
        open={Boolean(pickerSlot)}
        mode="single"
        title={tr('从资源库选用配图')}
        subtitle={
          pickerSlot
            ? tr('目标槽位：P{0} · {1}', String(pickerSlot.slideIndex + 1).padStart(2, '0'), pickerSlot.placeholder)
            : undefined
        }
        wikis={wikis}
        activeWikiId={activeWikiId}
        defaultKind={pickerSlot ? resolveSlotDefaultKind(pickerSlot, libraryAssets) : 'all'}
        zIndex={pickerZIndex}
        onSelect={(picked) => {
          const targetSlot = pickerSlot;
          setPickerSlot(null);
          if (targetSlot && picked[0]) {
            void handleApplyAssetToSlot(targetSlot.slotId, picked[0]);
          }
        }}
        onClose={() => setPickerSlot(null)}
      />

      <AssetUploadModal
        open={uploadModalOpen}
        initialItems={EMPTY_STAGED_ITEMS}
        wikis={wikis}
        defaultScope={activeWikiId ? 'project' : 'global'}
        defaultWikiId={activeWikiId}
        defaultKind={uploadDefaultKind}
        zIndex={pickerZIndex !== undefined ? pickerZIndex + 2 : undefined}
        onClose={() => {
          setUploadModalOpen(false);
          setUploadDefaultKind('auto');
        }}
      />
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
