import { systemVoices } from '../../../electron/system-voices';
import { tr, uiLocale } from '../../../electron/i18n';
import { App } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TtsProvider, TtsSettingsView, TtsVoiceOption } from '../../../electron/types';
import { api } from '../../api';

export interface TtsPlayableSlide {
  id: string;
  index: number; // 0-based slide index
  title: string;
  script: string;
}

export type ScriptTtsStatus = 'idle' | 'loading' | 'playing' | 'paused';

export const SCRIPT_TTS_SPEEDS = [0.9, 1.0, 1.15, 1.3, 1.5] as const;

const FALLBACK_VOICES: Record<TtsProvider, TtsVoiceOption[]> = {
  gemini: [
    { id: 'Kore', get label() { return tr('Kore（干练女声）'); }, get hint() { return tr('冷静专业'); } },
    { id: 'Orus', get label() { return tr('Orus（沉稳男声）'); }, get hint() { return tr('稳重大气'); } },
    { id: 'Leda', get label() { return tr('Leda（温润女声）'); }, get hint() { return tr('自然柔和'); } },
    { id: 'Puck', get label() { return tr('Puck（轻快男声）'); }, get hint() { return tr('对话感强'); } },
    { id: 'Zephyr', get label() { return tr('Zephyr（明亮女声）'); }, get hint() { return tr('清晰流畅'); } },
  ],
  qwen: [
    { id: 'Cherry', get label() { return tr('Cherry · 芊悦'); }, get hint() { return tr('清晰自然女声'); } },
    { id: 'Ethan', get label() { return tr('Ethan · 晨煦'); }, get hint() { return tr('沉稳阳光男声'); } },
    { id: 'Serena', get label() { return tr('Serena · 苏瑶'); }, get hint() { return tr('温和知性女声'); } },
    { id: 'Chelsie', get label() { return tr('Chelsie · 千雪'); }, get hint() { return tr('轻快灵动女声'); } },
  ],
  openai: [
    { id: 'coral', get label() { return tr('coral（温暖自然）'); }, get hint() { return tr('推荐'); } },
    { id: 'sage', get label() { return tr('sage（冷静知性）'); }, get hint() { return tr('沉稳克制'); } },
    { id: 'alloy', get label() { return tr('alloy（中性平衡）'); }, get hint() { return tr('清晰百搭'); } },
    { id: 'onyx', get label() { return tr('onyx（沉稳男声）'); }, get hint() { return tr('低沉有力'); } },
  ],
  get system() { return systemVoices(api.platform === 'win32'); },
};

function defaultVoiceFor(tts?: TtsSettingsView): string {
  if (!tts) return 'Kore';
  switch (tts.provider) {
    case 'gemini':
      return tts.geminiVoice || 'Kore';
    case 'qwen':
      return tts.qwenVoice || 'Cherry';
    case 'openai':
      return tts.openaiVoice || 'coral';
    case 'system':
      return tts.systemVoice || '';
  }
}

function endpointFingerprintFor(tts?: TtsSettingsView): string {
  if (!tts) return 'gemini:default';
  switch (tts.provider) {
    case 'gemini':
      return `gemini:${tts.geminiModel}`;
    case 'qwen':
      return `qwen:${tts.qwenBaseUrl}|${tts.qwenModel}`;
    case 'openai':
      return `openai:${tts.openaiBaseUrl}|${tts.openaiModel}`;
    case 'system':
      return 'system:say';
  }
}

function dataUrlToBlobUrl(dataUrl: string): string {
  const match = dataUrl.match(/^data:([^;]+);base64,([\s\S]+)$/);
  if (!match) return dataUrl;
  const mime = match[1] || 'audio/wav';
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

export const RENDERER_TTS_CACHE_MAX = 6;

export interface ScriptTtsPlaybackTime {
  currentTime: number;
  duration: number;
}

/**
 * Bounded LRU Blob URL cache for renderer TTS playback.
 * - `get()` promotes hits to most-recently-used.
 * - `put()` skips `protectedKey` (the actively loaded audio track) when evicting, revoking the
 *   oldest non-active Blob URL instead of ever revoking the currently playing track.
 */
export class TtsBlobLruCache {
  private readonly map = new Map<string, string>();
  private readonly maxEntries: number;
  private readonly revoke: (url: string) => void;

  constructor(
    maxEntries = RENDERER_TTS_CACHE_MAX,
    revoke: (url: string) => void = (url) => {
      if (url.startsWith('blob:')) URL.revokeObjectURL(url);
    },
  ) {
    this.maxEntries = Math.max(1, maxEntries);
    this.revoke = revoke;
  }

  get size(): number {
    return this.map.size;
  }

  get(key: string): string | undefined {
    const existing = this.map.get(key);
    if (existing === undefined) return undefined;
    // Promote LRU recency on hit
    this.map.delete(key);
    this.map.set(key, existing);
    return existing;
  }

  put(key: string, audioUrl: string, protectedKey: string | null = null): void {
    const existing = this.map.get(key);
    if (existing && existing !== audioUrl) {
      this.revoke(existing);
    }
    this.map.delete(key);
    this.map.set(key, audioUrl);
    while (this.map.size > this.maxEntries) {
      let evictKey: string | null = null;
      for (const candidate of this.map.keys()) {
        if (candidate !== protectedKey && candidate !== key) {
          evictKey = candidate;
          break;
        }
      }
      if (!evictKey) break;
      const evictUrl = this.map.get(evictKey);
      if (evictUrl) this.revoke(evictUrl);
      this.map.delete(evictKey);
    }
  }

  clear(): void {
    for (const url of this.map.values()) {
      this.revoke(url);
    }
    this.map.clear();
  }

  keys(): string[] {
    return Array.from(this.map.keys());
  }
}

export function ttsProviderShortName(provider: TtsProvider): string {
  switch (provider) {
    case 'gemini':
      return 'Gemini TTS';
    case 'qwen':
      return tr('阿里云百炼');
    case 'openai':
      return tr('OpenAI 兼容');
    case 'system':
      return tr('系统语音');
  }
}

function cleanTtsError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim() || tr('语音合成失败');
}

function isFocusedTextEditor(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

export interface UseScriptTtsOptions {
  projectId: string;
  slides: TtsPlayableSlide[];
  ttsSettings?: TtsSettingsView;
  inShow?: boolean;
  isEditing?: boolean;
  onFocusSlide?: (slideIndex: number) => void;
  onOpenTtsSettings?: () => void;
}

export interface ScriptTtsController {
  status: ScriptTtsStatus;
  activeSlideId: string | null;
  activeSlideIndex: number | null;
  activeTitle: string;
  subscribePlayback: (listener: () => void) => () => void;
  getPlaybackSnapshot: () => ScriptTtsPlaybackTime;
  speed: number;
  autoNext: boolean;
  provider: TtsProvider;
  voice: string;
  voices: TtsVoiceOption[];
  hasNextSlide: boolean;
  hasPrevSlide: boolean;
  toggleSlide: (slideIndex: number) => void;
  togglePlayPause: () => void;
  playNext: () => void;
  playPrev: () => void;
  stop: () => void;
  seek: (sec: number) => void;
  cycleSpeed: () => void;
  setSpeed: (rate: number) => void;
  setAutoNext: (enabled: boolean) => void;
  changeVoice: (voiceId: string) => void;
}

export function useScriptTts({
  projectId,
  slides,
  ttsSettings,
  inShow = false,
  isEditing = false,
  onFocusSlide,
  onOpenTtsSettings,
}: UseScriptTtsOptions): ScriptTtsController {
  const { message } = App.useApp();
  const provider: TtsProvider = ttsSettings?.provider ?? 'gemini';
  const endpointKey = endpointFingerprintFor(ttsSettings);
  const configuredVoice = defaultVoiceFor(ttsSettings);
  const configuredSpeed = ttsSettings?.speed ?? 1.0;

  const [status, setStatus] = useState<ScriptTtsStatus>('idle');
  const [activeSlideId, setActiveSlideId] = useState<string | null>(null);
  const [activeSlideIndex, setActiveSlideIndex] = useState<number | null>(null);
  const [speed, setSpeedState] = useState<number>(configuredSpeed);
  const [autoNext, setAutoNext] = useState<boolean>(true);
  const [voiceOverride, setVoiceOverride] = useState<string | null>(null);
  const [voices, setVoices] = useState<TtsVoiceOption[]>(FALLBACK_VOICES[provider]);

  const voice = voiceOverride !== null ? voiceOverride : configuredVoice;

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const resumingAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeCacheKeyRef = useRef<string | null>(null);
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const cacheEpochRef = useRef(0);
  const cacheRef = useRef<TtsBlobLruCache>(new TtsBlobLruCache(RENDERER_TTS_CACHE_MAX));
  const inflightRef = useRef<Map<string, Promise<string>>>(new Map());

  // External subscription store for high-frequency playback progress (`ontimeupdate` / `onloadedmetadata`)
  // so only `<ScriptTtsPlayerBar>` re-renders instead of the entire storyboard list.
  const playbackTimeRef = useRef<ScriptTtsPlaybackTime>({ currentTime: 0, duration: 0 });
  const playbackListenersRef = useRef<Set<() => void>>(new Set());

  const subscribePlayback = useCallback((listener: () => void) => {
    playbackListenersRef.current.add(listener);
    return () => {
      playbackListenersRef.current.delete(listener);
    };
  }, []);

  const getPlaybackSnapshot = useCallback((): ScriptTtsPlaybackTime => playbackTimeRef.current, []);

  const updatePlaybackTime = useCallback((nextCurrentTime: number, nextDuration: number) => {
    const prev = playbackTimeRef.current;
    if (prev.currentTime === nextCurrentTime && prev.duration === nextDuration) return;
    playbackTimeRef.current = { currentTime: nextCurrentTime, duration: nextDuration };
    for (const listener of [...playbackListenersRef.current]) {
      try {
        listener();
      } catch {
        /* isolate subscriber errors */
      }
    }
  }, []);

  const slidesRef = useRef(slides);
  slidesRef.current = slides;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const autoNextRef = useRef(autoNext);
  autoNextRef.current = autoNext;
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const endpointKeyRef = useRef(endpointKey);
  endpointKeyRef.current = endpointKey;
  const activeSlideIndexRef = useRef(activeSlideIndex);
  activeSlideIndexRef.current = activeSlideIndex;
  const onFocusSlideRef = useRef(onFocusSlide);
  onFocusSlideRef.current = onFocusSlide;

  // Sync speed & voice when user updates SettingsPage
  useEffect(() => {
    setSpeedState(configuredSpeed);
    if (audioRef.current) {
      audioRef.current.playbackRate = configuredSpeed;
      audioRef.current.defaultPlaybackRate = configuredSpeed;
    }
  }, [configuredSpeed]);

  // Clear local voiceOverride whenever Settings updates the provider or configured default voice
  useEffect(() => {
    setVoiceOverride(null);
  }, [provider, configuredVoice]);

  const ttsKeySource = ttsSettings?.keySource ?? 'none';
  const ttsKeyHint = ttsSettings?.keyHint ?? '';
  const ttsGeminiModel = ttsSettings?.geminiModel ?? '';
  useEffect(() => {
    let cancelled = false;
    setVoices(FALLBACK_VOICES[provider]);
    api
      .ttsListVoices(provider, provider === 'gemini' && ttsGeminiModel ? ttsGeminiModel : undefined)
      .then((list) => {
        if (!cancelled && Array.isArray(list) && list.length > 0) setVoices(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [uiLocale(), provider, ttsKeySource, ttsKeyHint, ttsGeminiModel]);

  const teardownAudio = useCallback(() => {
    resumingAudioRef.current = null;
    const el = audioRef.current;
    if (el) {
      el.onended = null;
      el.ontimeupdate = null;
      el.onloadedmetadata = null;
      el.onerror = null;
      el.pause();
      el.src = '';
      audioRef.current = null;
    }
    activeCacheKeyRef.current = null;
  }, []);

  const clearBlobCache = useCallback(() => {
    cacheEpochRef.current += 1;
    inflightRef.current.clear();
    cacheRef.current.clear();
  }, []);

  const putBlobCache = useCallback((key: string, audioUrl: string) => {
    cacheRef.current.put(key, audioUrl, activeCacheKeyRef.current);
  }, []);

  const stop = useCallback(() => {
    reqSeqRef.current += 1;
    teardownAudio();
    setStatus('idle');
    setActiveSlideId(null);
    setActiveSlideIndex(null);
    updatePlaybackTime(0, 0);
  }, [teardownAudio, updatePlaybackTime]);

  // Stop playback when switching project, entering live presentation show, or unmounting
  useEffect(() => {
    stop();
  }, [projectId, stop]);

  useEffect(() => {
    if (inShow) stop();
  }, [inShow, stop]);

  // Stop playback automatically if the active slide disappears from `slides`, or if its script
  // becomes empty outside an active text edit (e.g. skipped, deleted, or cleared after saving).
  useEffect(() => {
    if (status === 'idle' && activeSlideId === null && activeSlideIndex === null) return;
    const activeSlide =
      activeSlideId !== null
        ? slides.find((s) => s.id === activeSlideId)
        : activeSlideIndex !== null
          ? slides.find((s) => s.index === activeSlideIndex)
          : undefined;
    if (!activeSlide) {
      stop();
      return;
    }
    if (activeSlide.index !== activeSlideIndex) {
      setActiveSlideIndex(activeSlide.index);
    }
    if (!activeSlide.script.trim() && !isEditing && !isFocusedTextEditor()) {
      stop();
    }
  }, [activeSlideId, activeSlideIndex, isEditing, slides, status, stop]);

  // Clear renderer Blob URL cache immediately when user clears TTS cache in Settings -> Data Management
  useEffect(() => {
    const onCleared = () => {
      stop();
      clearBlobCache();
    };
    window.addEventListener('auro:tts-cache-cleared', onCleared);
    return () => window.removeEventListener('auro:tts-cache-cleared', onCleared);
  }, [clearBlobCache, stop]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      teardownAudio();
      clearBlobCache();
    };
  }, [clearBlobCache, teardownAudio]);

  const cacheKeyFor = useCallback(
    (script: string, targetVoice: string, targetEndpoint: string) =>
      `${targetEndpoint}|${targetVoice}|${script.trim()}`,
    [],
  );

  const findNextPlayableIndex = useCallback((fromIndex: number, dir: 1 | -1): number | null => {
    const list = slidesRef.current;
    const pos = list.findIndex((s) => s.index === fromIndex);
    if (pos < 0) return null;
    for (let i = pos + dir; i >= 0 && i < list.length; i += dir) {
      if (list[i].script.trim()) return list[i].index;
    }
    return null;
  }, []);

  const synthesizeOrReuse = useCallback(
    (script: string, targetVoice: string, targetEndpoint: string): Promise<string> => {
      const key = cacheKeyFor(script, targetVoice, targetEndpoint);
      const cached = cacheRef.current.get(key);
      if (cached) return Promise.resolve(cached);
      const epoch = cacheEpochRef.current;
      const inflightKey = `${epoch}|${key}`;
      const existing = inflightRef.current.get(inflightKey);
      if (existing) return existing;

      const req = api
        .ttsSynthesize({ text: script, voice: targetVoice })
        .then((res) => {
          if (!mountedRef.current || cacheEpochRef.current !== epoch) {
            return '';
          }
          const url = dataUrlToBlobUrl(res.audioDataUrl);
          putBlobCache(key, url);
          return url;
        })
        .finally(() => {
          if (inflightRef.current.get(inflightKey) === req) {
            inflightRef.current.delete(inflightKey);
          }
        });
      inflightRef.current.set(inflightKey, req);
      return req;
    },
    [cacheKeyFor, putBlobCache],
  );

  const prefetchSlide = useCallback(
    (slideIndex: number, targetVoice: string, targetEndpoint: string) => {
      const target = slidesRef.current.find((s) => s.index === slideIndex);
      if (!target || !target.script.trim()) return;
      void synthesizeOrReuse(target.script, targetVoice, targetEndpoint).catch(() => {
        // Silent prefetch failure
      });
    },
    [synthesizeOrReuse],
  );

  const playSlideInternal = useCallback(
    async (slideIndex: number, explicitVoice?: string) => {
      const target = slidesRef.current.find((s) => s.index === slideIndex);
      if (!target || !target.script.trim()) {
        message.info(tr('当前页暂无可试听的口播稿'));
        return;
      }

      const seq = ++reqSeqRef.current;
      teardownAudio();
      setActiveSlideId(target.id);
      setActiveSlideIndex(target.index);
      updatePlaybackTime(0, 0);
      setStatus('loading');

      const useVoice = explicitVoice !== undefined ? explicitVoice : voiceRef.current;
      const useEndpoint = endpointKeyRef.current;
      const key = cacheKeyFor(target.script, useVoice, useEndpoint);

      let audioUrl: string;
      try {
        audioUrl = await synthesizeOrReuse(target.script, useVoice, useEndpoint);
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setStatus('idle');
        setActiveSlideId(null);
        setActiveSlideIndex(null);
        const errText = cleanTtsError(err);
        const needsSetup = /Key|配置|401|403|未授权|unauthorized|not configured/i.test(errText);
        if (needsSetup && onOpenTtsSettings) {
          message.error({
            content: tr('{0}（已打开语音试听设置，可配置 API Key 或切换为离线系统语音）', errText),
            duration: 5,
          });
          onOpenTtsSettings();
        } else {
          message.error(errText);
        }
        return;
      }

      if (!mountedRef.current || seq !== reqSeqRef.current || !audioUrl) return;

      const audio = new Audio(audioUrl);
      audio.defaultPlaybackRate = speedRef.current;
      audio.playbackRate = speedRef.current;
      audioRef.current = audio;
      activeCacheKeyRef.current = key;

      audio.onloadedmetadata = () => {
        if (!mountedRef.current || audioRef.current !== audio) return;
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          updatePlaybackTime(playbackTimeRef.current.currentTime, audio.duration);
        }
      };

      audio.ontimeupdate = () => {
        if (!mountedRef.current || audioRef.current !== audio) return;
        const nextDur =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : playbackTimeRef.current.duration;
        updatePlaybackTime(audio.currentTime || 0, nextDur);
      };

      audio.onerror = () => {
        if (!mountedRef.current || audioRef.current !== audio) return;
        setStatus('idle');
        message.error(tr('音频播放失败，请重试或切换音色'));
      };

      audio.onended = () => {
        if (!mountedRef.current || audioRef.current !== audio) return;
        if (autoNextRef.current) {
          const currentIdx = activeSlideIndexRef.current ?? target.index;
          const nextIdx = findNextPlayableIndex(currentIdx, 1);
          if (nextIdx !== null) {
            onFocusSlideRef.current?.(nextIdx);
            void playSlideInternal(nextIdx);
            return;
          }
        }
        setStatus('paused');
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          updatePlaybackTime(audio.duration, audio.duration);
        }
      };

      try {
        await audio.play();
        if (!mountedRef.current || audioRef.current !== audio) {
          audio.pause();
          return;
        }
        if (seq !== reqSeqRef.current) return;
        setStatus('playing');
        // Pre-synthesize the next playable slide silently when autoNext is enabled
        if (autoNextRef.current) {
          const nextIdx = findNextPlayableIndex(target.index, 1);
          if (nextIdx !== null) {
            prefetchSlide(nextIdx, useVoice, useEndpoint);
          }
        }
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current || audioRef.current !== audio) return;
        setStatus('paused');
        message.error(tr('播放受阻：{0}', cleanTtsError(err)));
      }
    },
    [
      cacheKeyFor,
      findNextPlayableIndex,
      message,
      onOpenTtsSettings,
      prefetchSlide,
      synthesizeOrReuse,
      teardownAudio,
      updatePlaybackTime,
    ],
  );

  const isActiveAudioFresh = useCallback(
    (slideIndex: number): boolean => {
      if (!audioRef.current || !activeCacheKeyRef.current) return false;
      const target = slidesRef.current.find((s) => s.index === slideIndex);
      if (!target || !target.script.trim()) return false;
      const expectedKey = cacheKeyFor(target.script, voiceRef.current, endpointKeyRef.current);
      return expectedKey === activeCacheKeyRef.current;
    },
    [cacheKeyFor],
  );

  const resumeActiveAudio = useCallback(
    (audio: HTMLAudioElement) => {
      if (resumingAudioRef.current === audio) return;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
      if (audio.ended || (dur > 0 && audio.currentTime >= dur - 0.1)) {
        audio.currentTime = 0;
        updatePlaybackTime(0, dur);
      }
      resumingAudioRef.current = audio;
      const seq = ++reqSeqRef.current;
      void audio
        .play()
        .then(() => {
          if (resumingAudioRef.current === audio && reqSeqRef.current === seq) {
            resumingAudioRef.current = null;
          }
          if (!mountedRef.current || audioRef.current !== audio) {
            audio.pause();
            return;
          }
          if (reqSeqRef.current !== seq) return;
          setStatus('playing');
        })
        .catch((err) => {
          if (resumingAudioRef.current === audio && reqSeqRef.current === seq) {
            resumingAudioRef.current = null;
          }
          if (!mountedRef.current || reqSeqRef.current !== seq || audioRef.current !== audio) return;
          setStatus('paused');
          message.error(tr('播放受阻：{0}', cleanTtsError(err)));
        });
    },
    [message, updatePlaybackTime],
  );

  const toggleSlide = useCallback(
    (slideIndex: number) => {
      if (activeSlideIndexRef.current === slideIndex) {
        if (status === 'loading') {
          stop();
          return;
        }
        if (status === 'playing') {
          stop();
          return;
        }
        if (status === 'paused' && audioRef.current && isActiveAudioFresh(slideIndex)) {
          resumeActiveAudio(audioRef.current);
          return;
        }
      }
      void playSlideInternal(slideIndex);
    },
    [isActiveAudioFresh, playSlideInternal, resumeActiveAudio, status, stop],
  );

  const togglePlayPause = useCallback(() => {
    if (status === 'loading') {
      stop();
      return;
    }
    const idx = activeSlideIndexRef.current;
    const audio = audioRef.current;
    if (status === 'playing' && audio) {
      resumingAudioRef.current = null;
      reqSeqRef.current += 1;
      audio.pause();
      setStatus('paused');
      return;
    }
    if (idx === null) return;
    // If the user edited this slide's script or changed TTS model/endpoint while paused, re-synthesize fresh audio
    if (!audio || !isActiveAudioFresh(idx)) {
      void playSlideInternal(idx);
      return;
    }
    resumeActiveAudio(audio);
  }, [isActiveAudioFresh, playSlideInternal, resumeActiveAudio, status, stop]);

  const seek = useCallback(
    (sec: number) => {
      const audio = audioRef.current;
      if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
      const clamped = Math.max(0, Math.min(audio.duration, sec));
      audio.currentTime = clamped;
      updatePlaybackTime(clamped, audio.duration);
    },
    [updatePlaybackTime],
  );

  const setSpeed = useCallback((rate: number) => {
    setSpeedState(rate);
    speedRef.current = rate;
    if (audioRef.current) {
      audioRef.current.defaultPlaybackRate = rate;
      audioRef.current.playbackRate = rate;
    }
    void api.updateSettings({ tts: { speed: rate } }).catch(() => {});
  }, []);

  const cycleSpeed = useCallback(() => {
    const idx = SCRIPT_TTS_SPEEDS.findIndex((s) => Math.abs(s - speedRef.current) < 0.03);
    const next = SCRIPT_TTS_SPEEDS[(idx + 1) % SCRIPT_TTS_SPEEDS.length];
    setSpeed(next);
  }, [setSpeed]);

  const changeVoice = useCallback(
    (voiceId: string) => {
      setVoiceOverride(voiceId);
      voiceRef.current = voiceId;
      const patch =
        providerRef.current === 'gemini'
          ? { geminiVoice: voiceId }
          : providerRef.current === 'qwen'
            ? { qwenVoice: voiceId }
            : providerRef.current === 'openai'
              ? { openaiVoice: voiceId }
              : { systemVoice: voiceId };
      void api.updateSettings({ tts: patch }).catch(() => {});
      if (activeSlideIndexRef.current !== null && (status === 'playing' || status === 'paused' || status === 'loading')) {
        void playSlideInternal(activeSlideIndexRef.current, voiceId);
      }
    },
    [playSlideInternal, status],
  );

  const playNext = useCallback(() => {
    if (activeSlideIndexRef.current === null) return;
    const nextIdx = findNextPlayableIndex(activeSlideIndexRef.current, 1);
    if (nextIdx !== null) {
      onFocusSlideRef.current?.(nextIdx);
      void playSlideInternal(nextIdx);
    }
  }, [findNextPlayableIndex, playSlideInternal]);

  const playPrev = useCallback(() => {
    if (activeSlideIndexRef.current === null) return;
    const prevIdx = findNextPlayableIndex(activeSlideIndexRef.current, -1);
    if (prevIdx !== null) {
      onFocusSlideRef.current?.(prevIdx);
      void playSlideInternal(prevIdx);
    }
  }, [findNextPlayableIndex, playSlideInternal]);

  const activeTitle = useMemo(() => {
    if (activeSlideIndex === null) return '';
    return slides.find((s) => s.index === activeSlideIndex)?.title || tr('第 {0} 页', activeSlideIndex + 1);
  }, [uiLocale(), activeSlideIndex, slides]);

  const hasNextSlide = activeSlideIndex !== null && findNextPlayableIndex(activeSlideIndex, 1) !== null;
  const hasPrevSlide = activeSlideIndex !== null && findNextPlayableIndex(activeSlideIndex, -1) !== null;

  return {
    status,
    activeSlideId,
    activeSlideIndex,
    activeTitle,
    subscribePlayback,
    getPlaybackSnapshot,
    speed,
    autoNext,
    provider,
    voice,
    voices,
    hasNextSlide,
    hasPrevSlide,
    toggleSlide,
    togglePlayPause,
    playNext,
    playPrev,
    stop,
    seek,
    cycleSpeed,
    setSpeed,
    setAutoNext,
    changeVoice,
  };
}
