import { tr } from '../../../electron/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgyEffortLevel,
  CodexEffortLevel,
  LlmProfileView,
  LlmProvider,
  LlmThinkingEffort,
  ModelOption,
  StudioAgentEngine,
  StudioAgentSettingsView,
} from '../../../electron/types';
import { api } from '../../api';

export interface LlmEffortOption {
  value: LlmThinkingEffort;
  label: string;
  shortLabel: string;
}

export const LLM_EFFORT_OPTIONS: readonly LlmEffortOption[] = [
  { value: '', get label() { return tr('默认（跟随模型）'); }, get shortLabel() { return tr('默认'); } },
  { value: 'low', get label() { return tr('Low（轻量）'); }, shortLabel: 'Low' },
  { value: 'medium', get label() { return tr('Medium（均衡）'); }, shortLabel: 'Medium' },
  { value: 'high', get label() { return tr('High（深度）'); }, shortLabel: 'High' },
] as const;

export function llmEffortShortLabel(effort?: LlmThinkingEffort | null): string {
  const hit = LLM_EFFORT_OPTIONS.find((o) => o.value === (effort ?? ''));
  return hit ? hit.shortLabel : tr('默认');
}

export interface AgyEffortOption {
  value: AgyEffortLevel;
  label: string;
  shortLabel: string;
}

export const AGY_EFFORT_OPTIONS: readonly AgyEffortOption[] = [
  { value: '', get label() { return tr('默认（跟随模型）'); }, get shortLabel() { return tr('默认'); } },
  { value: 'low', get label() { return tr('Low（轻量）'); }, shortLabel: 'Low' },
  { value: 'medium', get label() { return tr('Medium（均衡）'); }, shortLabel: 'Medium' },
  { value: 'high', get label() { return tr('High（深度）'); }, shortLabel: 'High' },
  { value: 'xhigh', get label() { return tr('Extra（极深）'); }, shortLabel: 'Extra' },
  { value: 'max', get label() { return tr('Max（最大）'); }, shortLabel: 'Max' },
] as const;

export function agyEffortShortLabel(effort?: AgyEffortLevel | null): string {
  const hit = AGY_EFFORT_OPTIONS.find((o) => o.value === (effort ?? ''));
  return hit ? hit.shortLabel : tr('默认');
}

export interface CodexEffortOption {
  value: CodexEffortLevel;
  label: string;
  shortLabel: string;
}

export const CODEX_EFFORT_OPTIONS: readonly CodexEffortOption[] = [
  { value: '', get label() { return tr('默认（跟随模型）'); }, get shortLabel() { return tr('默认'); } },
  { value: 'none', get label() { return tr('None（关闭）'); }, shortLabel: 'None' },
  { value: 'minimal', get label() { return tr('Minimal（极简）'); }, shortLabel: 'Minimal' },
  { value: 'low', get label() { return tr('Low（轻量）'); }, shortLabel: 'Low' },
  { value: 'medium', get label() { return tr('Medium（均衡）'); }, shortLabel: 'Medium' },
  { value: 'high', get label() { return tr('High（深度）'); }, shortLabel: 'High' },
  { value: 'xhigh', get label() { return tr('Extra（极深）'); }, shortLabel: 'Extra' },
  { value: 'max', get label() { return tr('Max（最大）'); }, shortLabel: 'Max' },
  { value: 'ultra', get label() { return tr('Ultra（极致）'); }, shortLabel: 'Ultra' },
] as const;

export function codexEffortShortLabel(effort?: CodexEffortLevel | null): string {
  const hit = CODEX_EFFORT_OPTIONS.find((o) => o.value === (effort ?? ''));
  return hit ? hit.shortLabel : tr('默认');
}

export interface ResolvedCodexEffortMeta {
  supported: boolean;
  options: CodexEffortOption[];
  defaultEffort?: string;
  isValid: (effort: CodexEffortLevel) => boolean;
}

/**
 * Derive exact reasoning effort choices supported by a Codex CLI model from `~/.codex/models_cache.json`.
 */
export function resolveCodexEffortOptions(
  liveModels: readonly ModelOption[],
  activeModelId?: string | null,
): ResolvedCodexEffortMeta {
  const targetId = (activeModelId ?? '').trim();
  const matched = targetId
    ? liveModels.find((m) => m.id === targetId)
    : liveModels[0];

  if (matched && Array.isArray(matched.efforts) && matched.efforts.length === 0) {
    return {
      supported: false,
      options: [],
      isValid: (e) => e === '',
    };
  }

  const allowedLevels =
    matched && Array.isArray(matched.efforts) && matched.efforts.length > 0
      ? matched.efforts
      : ['low', 'medium', 'high', 'xhigh'];

  const defShort = matched?.defaultEffort ? codexEffortShortLabel(matched.defaultEffort as CodexEffortLevel) : '';
  const defaultOption: CodexEffortOption = {
    value: '',
    label: defShort && defShort !== tr('默认') ? tr('默认（{0}）', defShort) : tr('默认（跟随模型）'),
    shortLabel: defShort && defShort !== tr('默认') ? tr('默认 · {0}', defShort) : tr('默认'),
  };

  const levelOptions: CodexEffortOption[] = allowedLevels
    .map((lvl) => CODEX_EFFORT_OPTIONS.find((o) => o.value === lvl))
    .filter((o): o is CodexEffortOption => Boolean(o));

  const allowedSet = new Set<string>(['', ...levelOptions.map((o) => o.value)]);

  return {
    supported: true,
    options: [defaultOption, ...levelOptions],
    defaultEffort: matched?.defaultEffort,
    isValid: (e) => allowedSet.has(e),
  };
}

export interface ResolvedAgyEffortMeta {
  /** False when the live model explicitly reports zero manual effort levels (e.g. Orchestrator). */
  supported: boolean;
  /** Exact effort choices for this model, always starting with `''` (默认) when supported. */
  options: AgyEffortOption[];
  /** Live default effort for this model, if known. */
  defaultEffort?: string;
  /** True when the saved `currentEffort` is valid for this model. */
  isValid: (effort: AgyEffortLevel) => boolean;
}

/**
 * Derive the exact thinking effort choices supported by the currently active Antigravity model
 * from the live synced model metadata (`agy acp` + `agy models`).
 */
export function resolveAgyEffortOptions(
  liveModels: readonly ModelOption[],
  activeModelId?: string | null,
): ResolvedAgyEffortMeta {
  const targetId = (activeModelId ?? '').trim();
  const matched = targetId
    ? liveModels.find((m) => m.id === targetId)
    : liveModels[0];

  // Live metadata explicitly states this model has no manual effort levels (e.g. Orchestrator)
  if (matched && Array.isArray(matched.efforts) && matched.efforts.length === 0) {
    return {
      supported: false,
      options: [],
      isValid: (e) => e === '',
    };
  }

  const allowedLevels =
    matched && Array.isArray(matched.efforts) && matched.efforts.length > 0
      ? matched.efforts
      : ['low', 'medium', 'high', 'xhigh'];

  const defShort = matched?.defaultEffort ? agyEffortShortLabel(matched.defaultEffort as AgyEffortLevel) : '';
  const defaultOption: AgyEffortOption = {
    value: '',
    label: defShort && defShort !== tr('默认') ? tr('默认（{0}）', defShort) : tr('默认（跟随模型）'),
    shortLabel: defShort && defShort !== tr('默认') ? tr('默认 · {0}', defShort) : tr('默认'),
  };

  const levelOptions: AgyEffortOption[] = allowedLevels
    .map((lvl) => AGY_EFFORT_OPTIONS.find((o) => o.value === lvl))
    .filter((o): o is AgyEffortOption => Boolean(o));

  const allowedSet = new Set<string>(['', ...levelOptions.map((o) => o.value)]);

  return {
    supported: true,
    options: [defaultOption, ...levelOptions],
    defaultEffort: matched?.defaultEffort,
    isValid: (e) => allowedSet.has(e),
  };
}

export function engineConfigSignature(
  engine: StudioAgentEngine,
  studioAgent?: StudioAgentSettingsView,
  hasKey?: boolean,
): string {
  if (engine === 'codex-cli') {
    return `${studioAgent?.cliBin?.trim() ?? ''}:${studioAgent?.codexDetected ? '1' : '0'}`;
  }
  if (engine === 'antigravity-cli') {
    return `${studioAgent?.agyBin?.trim() ?? ''}:${studioAgent?.agyDetected ? '1' : '0'}`;
  }
  if (engine === 'builtin') {
    return hasKey === false ? '0' : '1';
  }
  return '';
}

export function profileConfigSignature(
  profile: Pick<LlmProfileView, 'provider' | 'baseUrl' | 'keySource'> & { keyHint?: string },
): string {
  return `${profile.provider}:${profile.baseUrl || ''}:${profile.keySource}:${profile.keyHint || ''}`;
}

export function liveEngineCacheKey(
  engine: StudioAgentEngine,
  provider: LlmProvider,
  profileId?: string,
  configSig?: string,
): string {
  if (engine === 'builtin') {
    if (profileId) return profileModelsCacheKey(profileId, configSig);
    return configSig ? `builtin:${provider}:${configSig}` : `builtin:${provider}`;
  }
  return configSig ? `${engine}:${configSig}` : engine;
}

const MAX_MODEL_CACHE_KEYS = 32;
const modelCache = new Map<string, ModelOption[]>();
const inFlight = new Map<string, Promise<ModelOption[]>>();
const requestSeq = new Map<string, number>();
const listeners = new Set<() => void>();

function setCachedModels(key: string, models: ModelOption[]): void {
  if (modelCache.has(key)) {
    modelCache.delete(key);
  }
  modelCache.set(key, models);
  while (modelCache.size > MAX_MODEL_CACHE_KEYS) {
    const oldestKey = modelCache.keys().next().value;
    if (oldestKey !== undefined) {
      modelCache.delete(oldestKey);
    } else {
      break;
    }
  }
}

function nextRequestSeq(key: string): number {
  const next = (requestSeq.get(key) ?? 0) + 1;
  requestSeq.set(key, next);
  return next;
}

function notifyListeners() {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

export function getCachedLiveEngineModels(key: string): ModelOption[] | undefined {
  return modelCache.get(key);
}

export function seedLiveEngineModels(key: string, models: ModelOption[]): void {
  if (!Array.isArray(models) || models.length === 0) return;
  setCachedModels(key, models);
  // Also refresh any config-scoped cache entries sharing this prefix (e.g. `profile:<id>:<sig>`)
  const prefix = `${key}:`;
  for (const existingKey of Array.from(modelCache.keys())) {
    if (existingKey.startsWith(prefix)) {
      setCachedModels(existingKey, models);
    }
  }
  notifyListeners();
}

export async function refreshLiveEngineModels(params: {
  engine: StudioAgentEngine;
  provider: LlmProvider;
  profileId?: string;
  studioAgent?: StudioAgentSettingsView;
  hasKey?: boolean;
  force?: boolean;
}): Promise<ModelOption[]> {
  const { engine, provider, profileId, studioAgent, hasKey, force = false } = params;
  const configSig = engineConfigSignature(engine, studioAgent, hasKey);
  const key = liveEngineCacheKey(engine, provider, profileId, configSig);

  if (engine === 'claude-cli') return modelCache.get(key) ?? [];
  if (engine === 'builtin' && hasKey === false) return modelCache.get(key) ?? [];
  if (engine === 'codex-cli' && studioAgent && !studioAgent.codexDetected && !studioAgent.cliBin?.trim()) {
    return modelCache.get(key) ?? [];
  }
  if (engine === 'antigravity-cli' && studioAgent && !studioAgent.agyDetected && !studioAgent.agyBin?.trim()) {
    return modelCache.get(key) ?? [];
  }

  if (!force) {
    const existing = modelCache.get(key);
    if (existing && existing.length > 0) return existing;
    const inflight = inFlight.get(key);
    if (inflight) return inflight;
  }

  const seq = nextRequestSeq(key);
  const req = (
    engine === 'builtin'
      ? api.listModels(profileId ? { profileId } : undefined)
      : api.listStudioAgentModels({
          engine,
          cliBin: studioAgent?.cliBin,
          agyBin: studioAgent?.agyBin,
        })
  )
    .then((fetched) => {
      if (requestSeq.get(key) !== seq) {
        return modelCache.get(key) ?? [];
      }
      if (Array.isArray(fetched) && fetched.length > 0) {
        setCachedModels(key, fetched);
        notifyListeners();
        return fetched;
      }
      return modelCache.get(key) ?? [];
    })
    .catch(() => modelCache.get(key) ?? [])
    .finally(() => {
      if (inFlight.get(key) === req) {
        inFlight.delete(key);
      }
    });

  inFlight.set(key, req);
  return req;
}

export function useLiveEngineModels(params: {
  engine: StudioAgentEngine;
  provider: LlmProvider;
  profileId?: string;
  studioAgent?: StudioAgentSettingsView;
  hasKey?: boolean;
  autoFetch?: boolean;
}): {
  models: ModelOption[];
  loading: boolean;
  refresh: () => Promise<ModelOption[]>;
} {
  const { engine, provider, profileId, studioAgent, hasKey, autoFetch = true } = params;
  const configSig = engineConfigSignature(engine, studioAgent, hasKey);
  const key = liveEngineCacheKey(engine, provider, profileId, configSig);
  const [, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    const listener = () => setTick((t) => t + 1);
    listeners.add(listener);
    return () => {
      mountedRef.current = false;
      listeners.delete(listener);
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    if (mountedRef.current) setLoading(true);
    try {
      return await refreshLiveEngineModels({ engine, provider, profileId, studioAgent, hasKey, force: true });
    } finally {
      if (mountedRef.current && refreshSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [engine, provider, profileId, studioAgent, hasKey]);

  useEffect(() => {
    const seq = ++refreshSeqRef.current;
    if (!autoFetch) {
      setLoading(false);
      return;
    }
    if (modelCache.has(key)) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void refreshLiveEngineModels({ engine, provider, profileId, studioAgent, hasKey, force: false }).finally(() => {
      if (alive && mountedRef.current && refreshSeqRef.current === seq) {
        setLoading(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [autoFetch, engine, hasKey, key, profileId, provider, studioAgent?.agyBin, studioAgent?.agyDetected, studioAgent?.cliBin, studioAgent?.codexDetected]);

  return {
    models: modelCache.get(key) ?? [],
    loading,
    refresh,
  };
}

export function profileModelsCacheKey(profileId: string, configSig?: string): string {
  return configSig ? `profile:${profileId}:${configSig}` : `profile:${profileId}`;
}

export async function refreshLiveProfileModels(
  profile: Pick<LlmProfileView, 'id' | 'provider' | 'baseUrl' | 'keySource'> & { keyHint?: string },
  force = false,
): Promise<ModelOption[]> {
  const key = profileModelsCacheKey(profile.id, profileConfigSignature(profile));
  if (profile.keySource === 'none') return modelCache.get(key) ?? [];
  if (!force) {
    const existing = modelCache.get(key);
    if (existing && existing.length > 0) return existing;
    const inflight = inFlight.get(key);
    if (inflight) return inflight;
  }
  const seq = nextRequestSeq(key);
  const req = api
    .listModels({ profileId: profile.id, provider: profile.provider, baseUrl: profile.baseUrl || undefined })
    .then((fetched) => {
      if (requestSeq.get(key) !== seq) {
        return modelCache.get(key) ?? [];
      }
      if (Array.isArray(fetched) && fetched.length > 0) {
        setCachedModels(key, fetched);
        notifyListeners();
        return fetched;
      }
      return modelCache.get(key) ?? [];
    })
    .catch(() => modelCache.get(key) ?? [])
    .finally(() => {
      if (inFlight.get(key) === req) inFlight.delete(key);
    });
  inFlight.set(key, req);
  return req;
}

export function useLiveProfileModels(
  profiles: readonly LlmProfileView[] | undefined,
  autoFetch = true,
): {
  modelsByProfileId: Record<string, ModelOption[]>;
  loading: boolean;
} {
  const [, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const listener = () => setTick((t) => t + 1);
    listeners.add(listener);
    return () => {
      mountedRef.current = false;
      listeners.delete(listener);
    };
  }, []);

  const fetchSig = useMemo(
    () =>
      (profiles ?? [])
        .map((p) => `${p.id}:${p.provider}:${p.baseUrl}:${p.keySource}:${p.keyHint}`)
        .join('|'),
    [profiles],
  );

  useEffect(() => {
    if (!autoFetch || !profiles || profiles.length === 0) {
      setLoading(false);
      return;
    }
    const targets = profiles.filter(
      (p) => p.keySource !== 'none' && !modelCache.has(profileModelsCacheKey(p.id, profileConfigSignature(p))),
    );
    if (targets.length === 0) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void Promise.allSettled(targets.map((p) => refreshLiveProfileModels(p, false))).finally(() => {
      if (alive && mountedRef.current) setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [autoFetch, fetchSig]);

  const modelsByProfileId: Record<string, ModelOption[]> = {};
  for (const p of profiles ?? []) {
    const scopedKey = profileModelsCacheKey(p.id, profileConfigSignature(p));
    modelsByProfileId[p.id] = modelCache.get(scopedKey) ?? [];
  }
  return { modelsByProfileId, loading };
}
