import { tr } from '../../../electron/i18n';
// Zero-dependency offscreen video poster & metadata extractor using Chromium's native <video> + <canvas>.

export type VideoPosterResult =
  | {
      ok: true;
      posterDataUrl: string;
      durationSec: number;
      width: number;
      height: number;
    }
  | {
      ok: false;
      reason: 'codec-unsupported' | 'load-failed';
      durationSec?: number;
    };

export interface StagedSlotVideo {
  projectId: string;
  slotId: string;
  src: string;
  copiedFresh: boolean;
}

export async function verifyAndCommitStagedVideo(
  staged: StagedSlotVideo,
  hooks: {
    commit: (
      slotId: string,
      expectedProjectId: string,
      relSrc: string,
      posterDataUrl?: string,
      durationSec?: number,
    ) => Promise<boolean>;
    discard: (projectId: string, relSrc: string, copiedFresh: boolean) => Promise<void>;
    onError: (msg: string) => void;
    extract?: typeof extractVideoPosterAndMeta;
  },
): Promise<boolean> {
  const videoUrl = `studio://project/${encodeURIComponent(staged.projectId)}/deck/${staged.src}?v=${Date.now()}`;
  const extractFn = hooks.extract ?? extractVideoPosterAndMeta;
  const extracted = await extractFn(videoUrl);
  if (!extracted.ok) {
    await hooks.discard(staged.projectId, staged.src, staged.copiedFresh).catch(() => {});
    hooks.onError(
      extracted.reason === 'codec-unsupported'
        ? tr('该视频编码暂不被内置播放器支持（常见于 HEVC/H.265 .mov 或损坏文件），请转为 H.264 .mp4 后再置入')
        : tr('无法读取或解析该视频文件（文件可能损坏或格式不受支持），未替换当前槽位'),
    );
    return false;
  }
  let committed = false;
  try {
    committed = await hooks.commit(
      staged.slotId,
      staged.projectId,
      staged.src,
      extracted.posterDataUrl,
      extracted.durationSec,
    );
  } catch (err) {
    await hooks.discard(staged.projectId, staged.src, staged.copiedFresh).catch(() => {});
    throw err;
  }
  if (!committed) {
    await hooks.discard(staged.projectId, staged.src, staged.copiedFresh).catch(() => {});
  }
  return committed;
}

export function formatVideoDuration(sec?: number): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export async function extractVideoPosterAndMeta(
  videoUrl: string,
  maxWidth = 1280,
): Promise<VideoPosterResult> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';

    let settled = false;
    let onSeeked: (() => void) | null = null;
    let onLoadedData: (() => void) | null = null;

    const onError = () => {
      const code = video.error?.code;
      const isCodecErr =
        code === 3 /* MEDIA_ERR_DECODE */ || code === 4 /* MEDIA_ERR_SRC_NOT_SUPPORTED */;
      finish({ ok: false, reason: isCodecErr ? 'codec-unsupported' : 'load-failed' });
    };

    const onLoadedMetadata = () => {
      const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      if (!video.videoWidth || !video.videoHeight) {
        finish({ ok: false, reason: 'codec-unsupported', durationSec });
        return;
      }
      const seekTarget = durationSec > 0.4 ? Math.min(0.15, durationSec * 0.1) : 0;
      if (seekTarget > 0) {
        onSeeked = () => captureFrame();
        video.addEventListener('seeked', onSeeked, { once: true });
        try {
          video.currentTime = seekTarget;
        } catch {
          captureFrame();
        }
      } else if (video.readyState >= 2 /* HAVE_CURRENT_DATA */) {
        captureFrame();
      } else {
        onLoadedData = () => captureFrame();
        video.addEventListener('loadeddata', onLoadedData, { once: true });
      }
    };

    const finish = (res: VideoPosterResult) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener('error', onError);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      if (onSeeked) {
        video.removeEventListener('seeked', onSeeked);
        onSeeked = null;
      }
      if (onLoadedData) {
        video.removeEventListener('loadeddata', onLoadedData);
        onLoadedData = null;
      }
      video.pause();
      video.removeAttribute('src');
      video.load();
      resolve(res);
    };

    const timer = window.setTimeout(() => {
      finish({ ok: false, reason: 'load-failed' });
    }, 12_000);

    const captureFrame = () => {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      if (!vw || !vh) {
        finish({ ok: false, reason: 'codec-unsupported', durationSec });
        return;
      }
      const scale = Math.min(1, maxWidth / Math.max(vw, vh));
      const cw = Math.max(1, Math.round(vw * scale));
      const ch = Math.max(1, Math.round(vh * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        finish({ ok: false, reason: 'load-failed', durationSec });
        return;
      }
      try {
        ctx.drawImage(video, 0, 0, cw, ch);
        const posterDataUrl = canvas.toDataURL('image/jpeg', 0.86);
        finish({ ok: true, posterDataUrl, durationSec, width: vw, height: vh });
      } catch {
        finish({ ok: false, reason: 'load-failed', durationSec });
      }
    };

    video.addEventListener('error', onError);
    video.addEventListener('loadedmetadata', onLoadedMetadata);

    video.src = videoUrl;
  });
}
