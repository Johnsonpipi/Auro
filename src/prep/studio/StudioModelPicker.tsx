import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowDownSLine,
  RiCheckLine,
  RiCpuLine,
  RiSearchLine,
  RiSettings3Line,
  RiStarFill,
  RiStarLine,
} from '@remixicon/react';
import { App as AntApp, Popover, Tooltip } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgyEffortLevel,
  CodexEffortLevel,
  LlmProfileView,
  LlmProvider,
  LlmSettingsView,
  LlmThinkingEffort,
  ModelOption,
  StudioAgentEngine,
  StudioAgentSettingsView,
} from '../../../electron/types';
import { api } from '../../api';
import { ModelLogo } from '../../shared/ModelLogo';
import { useStudioTheme } from './studioTheme';
import {
  agyEffortShortLabel,
  codexEffortShortLabel,
  LLM_EFFORT_OPTIONS,
  llmEffortShortLabel,
  resolveAgyEffortOptions,
  resolveCodexEffortOptions,
  useLiveEngineModels,
  useLiveProfileModels,
} from './useLiveEngineModels';
import './studio-model-picker.css';

export interface ControlledModelValue {
  engine: StudioAgentEngine;
  profileId?: string;
  model?: string;
  thinkingEffort?: string;
}

export interface StudioModelPickerProps {
  studioAgent?: StudioAgentSettingsView;
  llmSettings?: LlmSettingsView;
  llmModel?: string;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  hasKey?: boolean;
  /** Controlled override (used by Wiki Chat, Script Channel & Settings so switching never clobbers global PPT deck settings). */
  controlledValue?: ControlledModelValue;
  onControlledChange?: (next: ControlledModelValue) => void | Promise<void>;
  /** Optional channel scope label shown in the trigger tooltip (e.g. 'PPT 页面模型' / '讲稿模型'). */
  scopeLabel?: string;
  /** Optional subset of engines to expose (defaults to all 4 engines). */
  allowedEngines?: StudioAgentEngine[];
  /** Slightly tighter trigger button padding for narrow sidebars. */
  compact?: boolean;
  /** When true (in Chat with existing turns), confirms before switching engine/model because KV cache invalidates. */
  confirmCacheInvalidation?: boolean;
  disabled?: boolean;
  isUltrathink?: boolean;
  placement?: 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';
  variant?: 'composer' | 'hub';
  onOpenSettings?: () => void;
}

type RailTab = 'favorites' | StudioAgentEngine;
type FavBucket = 'codex' | 'claude' | 'antigravity' | 'gemini' | 'openai';

interface PickerModelItem {
  key: string;
  engine: StudioAgentEngine;
  bucket: FavBucket;
  id: string;
  label: string;
  profileId?: string;
  profileName?: string;
  profileProvider?: LlmProvider;
  option?: ModelOption;
}

const FALLBACK_MODELS: Record<FavBucket, Array<{ id: string; label: string }>> = {
  antigravity: [{ id: '', get label() { return tr('Antigravity 默认模型'); } }],
  codex: [{ id: '', get label() { return tr('Codex 默认模型'); } }],
  claude: [
    { id: 'sonnet', label: 'Claude Sonnet' },
    { id: 'opus', label: 'Claude Opus' },
    { id: 'haiku', label: 'Claude Haiku' },
  ],
  gemini: [
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  ],
  openai: [],
};

function bucketFor(engine: StudioAgentEngine, provider: LlmProvider): FavBucket {
  if (engine === 'codex-cli') return 'codex';
  if (engine === 'claude-cli') return 'claude';
  if (engine === 'antigravity-cli') return 'antigravity';
  return provider === 'openai' ? 'openai' : 'gemini';
}

function compactModelLabel(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/^Gemini\s+/i, '')
    .replace(/^Claude\s+/i, '')
    .trim();
}

// The adjacent logo identifies the provider. Keep the full ID in the tooltip
// and in the picker, even when only the tier fits in the composer.
function composerModelLabel(label: string): string {
  return label
    .replace(/^gemini-pro-latest(?=\s|$)/i, 'Pro')
    .replace(/^gemini-flash-latest(?=\s|$)/i, 'Flash');
}

function engineTitle(engine: StudioAgentEngine, agent?: StudioAgentSettingsView): string {
  if (engine === 'builtin') return tr('内置 Agent（API 模型）');
  if (engine === 'codex-cli') return agent?.codexDetected ? tr('Codex（本机）') : 'Codex CLI';
  if (engine === 'claude-cli') return agent?.claudeDetected ? tr('Claude Code（本机）') : 'Claude Code';
  return agent?.agyDetected ? tr('Antigravity（本机）') : 'Antigravity';
}

export const StudioModelPicker = memo(function StudioModelPicker({
  studioAgent,
  llmSettings,
  llmModel,
  llmProfiles,
  activeLlmProfileId,
  hasKey,
  controlledValue,
  onControlledChange,
  scopeLabel,
  allowedEngines,
  compact = false,
  confirmCacheInvalidation = false,
  disabled = false,
  isUltrathink = false,
  placement = 'topLeft',
  variant = 'composer',
  onOpenSettings,
}: StudioModelPickerProps) {
  useUiLocale();
  const { message, modal } = AntApp.useApp();
  const isControlled = Boolean(controlledValue && onControlledChange);
  const allowedEngineList = useMemo<StudioAgentEngine[]>(
    () =>
      allowedEngines && allowedEngines.length > 0
        ? allowedEngines
        : ['builtin', 'codex-cli', 'claude-cli', 'antigravity-cli'],
    [allowedEngines],
  );
  const allowedEngineSet = useMemo(() => new Set<StudioAgentEngine>(allowedEngineList), [allowedEngineList]);

  const rawActiveEngine: StudioAgentEngine = isControlled
    ? (controlledValue?.engine ?? 'builtin')
    : (studioAgent?.engine ?? 'builtin');
  const activeEngine: StudioAgentEngine = allowedEngineSet.has(rawActiveEngine)
    ? rawActiveEngine
    : allowedEngineList[0];

  const [open, setOpen] = useState(false);
  const [railTab, setRailTab] = useState<RailTab>(activeEngine);
  const [query, setQuery] = useState('');
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const triggerBtnRef = useRef<HTMLButtonElement>(null);

  const activeProvider: LlmProvider = llmSettings?.provider ?? 'gemini';
  const activeBuiltinModel = activeProvider === 'openai' ? (llmSettings?.model ?? '') : (llmModel ?? '');

  // Effective API profiles list (synthesizes a single active entry if parent didn't pass llmProfiles yet)
  const effectiveProfiles = useMemo<LlmProfileView[]>(() => {
    if (llmProfiles && llmProfiles.length > 0) return llmProfiles;
    return [
      {
        id: activeLlmProfileId || 'default-api',
        name: activeProvider === 'gemini' ? 'Google Gemini' : tr('OpenAI 兼容'),
        provider: activeProvider,
        baseUrl: llmSettings?.baseUrl ?? '',
        model: activeBuiltinModel,
        assistModel: llmSettings?.assistModel ?? '',
        vision: llmSettings?.vision !== false,
        thinkingEffort: llmSettings?.thinkingEffort ?? '',
        keySource: llmSettings?.keySource ?? (hasKey ? 'settings' : 'none'),
        keyHint: llmSettings?.keyHint ?? '',
        hasOwnKey: llmSettings?.hasOwnKey ?? false,
        isActive: true,
      },
    ];
  }, [uiLocale(), activeBuiltinModel, activeLlmProfileId, activeProvider, hasKey, llmProfiles, llmSettings]);

  const activeProfile = useMemo(() => {
    if (isControlled && controlledValue?.profileId) {
      const hit = effectiveProfiles.find((p) => p.id === controlledValue.profileId);
      if (hit) return hit;
    }
    return (
      effectiveProfiles.find((p) => p.id === activeLlmProfileId) ??
      effectiveProfiles.find((p) => p.isActive) ??
      effectiveProfiles[0]
    );
  }, [activeLlmProfileId, controlledValue?.profileId, effectiveProfiles, isControlled]);

  const activeModelId = isControlled
    ? activeEngine === 'builtin'
      ? (controlledValue?.model || activeProfile?.model || activeBuiltinModel)
      : (controlledValue?.model ?? '')
    : activeEngine === 'codex-cli'
      ? (studioAgent?.codexModel ?? '')
      : activeEngine === 'claude-cli'
        ? (studioAgent?.claudeModel ?? '')
        : activeEngine === 'antigravity-cli'
          ? (studioAgent?.agyModel ?? '')
          : (activeProfile?.model || activeBuiltinModel);

  // Live models per CLI engine & per API profile (shared cross-view cache)
  const agyLive = useLiveEngineModels({
    engine: 'antigravity-cli',
    provider: activeProvider,
    studioAgent,
    autoFetch:
      allowedEngineSet.has('antigravity-cli') &&
      (activeEngine === 'antigravity-cli' || (open && (railTab === 'antigravity-cli' || railTab === 'favorites'))),
  });
  const codexLive = useLiveEngineModels({
    engine: 'codex-cli',
    provider: activeProvider,
    studioAgent,
    autoFetch:
      allowedEngineSet.has('codex-cli') &&
      (activeEngine === 'codex-cli' || (open && (railTab === 'codex-cli' || railTab === 'favorites'))),
  });
  const { modelsByProfileId, loading: loadingProfiles } = useLiveProfileModels(
    effectiveProfiles,
    allowedEngineSet.has('builtin') &&
      (activeEngine === 'builtin' || (open && (railTab === 'builtin' || railTab === 'favorites'))),
  );

  const labelLookup = useMemo(() => {
    const map = new Map<string, ModelOption>();
    for (const opt of agyLive.models) map.set(`antigravity-cli:${opt.id}`, opt);
    for (const opt of codexLive.models) map.set(`codex-cli:${opt.id}`, opt);
    for (const p of effectiveProfiles) {
      for (const opt of modelsByProfileId[p.id] ?? []) {
        map.set(`builtin:${p.id}:${opt.id}`, opt);
        if (!map.has(`builtin:${opt.id}`)) map.set(`builtin:${opt.id}`, opt);
      }
    }
    return map;
  }, [agyLive.models, codexLive.models, effectiveProfiles, modelsByProfileId]);

  const favMap = studioAgent?.favoriteModels;

  // Per-API-profile favorites isolation: prefer `favoriteModels.profiles[profile.id]`; only the
  // primary (first) profile of a provider falls back to legacy provider-wide `gemini`/`openai` lists.
  const profileFavoritesFor = useCallback(
    (profile: LlmProfileView): string[] => {
      const scoped = favMap?.profiles?.[profile.id];
      if (scoped !== undefined) return scoped;
      const firstOfProvider = effectiveProfiles.find((p) => p.provider === profile.provider);
      if (firstOfProvider?.id === profile.id) {
        const legacyBucket: FavBucket = profile.provider === 'openai' ? 'openai' : 'gemini';
        return favMap?.[legacyBucket] ?? [];
      }
      return [];
    },
    [effectiveProfiles, favMap],
  );

  const isStarred = useCallback(
    (item: Pick<PickerModelItem, 'bucket' | 'id' | 'profileId'>): boolean => {
      if (!item.id) return false;
      if (item.profileId) {
        const prof = effectiveProfiles.find((p) => p.id === item.profileId);
        if (prof) return profileFavoritesFor(prof).includes(item.id);
      }
      return (favMap?.[item.bucket] ?? []).includes(item.id);
    },
    [effectiveProfiles, favMap, profileFavoritesFor],
  );

  const toggleStar = useCallback(
    (item: Pick<PickerModelItem, 'bucket' | 'id' | 'profileId'>) => {
      if (!item.id) return;
      if (item.profileId) {
        const prof = effectiveProfiles.find((p) => p.id === item.profileId);
        const prev = prof ? profileFavoritesFor(prof) : (favMap?.profiles?.[item.profileId] ?? []);
        const next = prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id];
        void api
          .updateSettings({ studioAgent: { favoriteModels: { profiles: { [item.profileId]: next } } } })
          .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
        return;
      }
      const prev = favMap?.[item.bucket] ?? [];
      const next = prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id];
      void api
        .updateSettings({ studioAgent: { favoriteModels: { [item.bucket]: next } } })
        .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
    },
    [effectiveProfiles, favMap, message, profileFavoritesFor],
  );

  const buildEngineItems = useCallback(
    (eng: StudioAgentEngine): PickerModelItem[] => {
      if (eng === 'builtin') {
        const items: PickerModelItem[] = [];
        for (const p of effectiveProfiles) {
          const bucket: FavBucket = p.provider === 'openai' ? 'openai' : 'gemini';
          const live = modelsByProfileId[p.id] ?? [];
          const seen = new Set<string>();
          const push = (id: string, label: string, option?: ModelOption) => {
            if (!id || seen.has(id)) return;
            seen.add(id);
            items.push({
              key: `builtin:${p.id}:${id}`,
              engine: 'builtin',
              bucket,
              id,
              label,
              profileId: p.id,
              profileName: p.name,
              profileProvider: p.provider,
              option,
            });
          };
          if (p.model) {
            const opt = labelLookup.get(`builtin:${p.id}:${p.model}`);
            push(p.model, opt?.displayName || p.model, opt);
          }
          if (live.length > 0) {
            for (const opt of live) push(opt.id, opt.displayName || opt.id, opt);
          } else {
            for (const fb of FALLBACK_MODELS[bucket]) push(fb.id, fb.label);
          }
          for (const favId of profileFavoritesFor(p)) {
            const opt = labelLookup.get(`builtin:${p.id}:${favId}`);
            push(favId, opt?.displayName || favId, opt);
          }
        }
        return items;
      }

      const bucket = bucketFor(eng, activeProvider);
      const live = eng === 'antigravity-cli' ? agyLive.models : eng === 'codex-cli' ? codexLive.models : [];
      const favs = favMap?.[bucket] ?? [];
      const items: PickerModelItem[] = [];
      const seen = new Set<string>();
      const push = (id: string, label: string, option?: ModelOption) => {
        if (seen.has(id)) return;
        seen.add(id);
        items.push({ key: `${eng}:${id || '__default__'}`, engine: eng, bucket, id, label, option });
      };

      if (live.length > 0) {
        for (const opt of live) push(opt.id, opt.displayName || opt.id, opt);
      } else {
        for (const fb of FALLBACK_MODELS[bucket]) push(fb.id, fb.label);
      }

      for (const id of favs) {
        if (!id) continue;
        const opt = labelLookup.get(`${eng}:${id}`);
        push(id, opt?.displayName || id, opt);
      }

      if (eng === activeEngine && activeModelId && !seen.has(activeModelId)) {
        const opt = labelLookup.get(`${eng}:${activeModelId}`);
        push(activeModelId, opt?.displayName || activeModelId, opt);
      }
      return items;
    },
    [activeEngine, activeModelId, activeProvider, agyLive.models, codexLive.models, effectiveProfiles, favMap, labelLookup, modelsByProfileId, profileFavoritesFor],
  );

  const favoriteItems = useMemo<PickerModelItem[]>(() => {
    const out: PickerModelItem[] = [];
    const seen = new Set<string>();
    const cliEngines: StudioAgentEngine[] = ['antigravity-cli', 'codex-cli', 'claude-cli'].filter((e) =>
      allowedEngineSet.has(e as StudioAgentEngine),
    ) as StudioAgentEngine[];
    for (const eng of cliEngines) {
      const bucket = bucketFor(eng, activeProvider);
      for (const id of favMap?.[bucket] ?? []) {
        if (!id) continue;
        const key = `${eng}:${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const opt = labelLookup.get(key);
        out.push({ key, engine: eng, bucket, id, label: opt?.displayName || id, option: opt });
      }
    }
    if (allowedEngineSet.has('builtin')) {
      for (const p of effectiveProfiles) {
        const bucket: FavBucket = p.provider === 'openai' ? 'openai' : 'gemini';
        for (const id of profileFavoritesFor(p)) {
          if (!id) continue;
          const key = `builtin:${p.id}:${id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const opt = labelLookup.get(key);
          out.push({
            key,
            engine: 'builtin',
            bucket,
            id,
            label: opt?.displayName || id,
            profileId: p.id,
            profileName: p.name,
            profileProvider: p.provider,
            option: opt,
          });
        }
      }
    }
    return out;
  }, [activeProvider, allowedEngineSet, effectiveProfiles, favMap, labelLookup, profileFavoritesFor]);

  const rawItems = useMemo<PickerModelItem[]>(() => {
    if (railTab === 'favorites') return favoriteItems;
    return buildEngineItems(railTab);
  }, [buildEngineItems, favoriteItems, railTab]);

  const filteredItems = useMemo<PickerModelItem[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rawItems;
    const match = (item: PickerModelItem) =>
      item.label.toLowerCase().includes(q) ||
      item.id.toLowerCase().includes(q) ||
      (item.profileName?.toLowerCase().includes(q) ?? false);
    const localHits = rawItems.filter(match);
    if (localHits.length > 0 || railTab === 'favorites') return localHits;
    const all: PickerModelItem[] = [];
    for (const eng of allowedEngineList) {
      for (const item of buildEngineItems(eng)) {
        if (match(item)) all.push(item);
      }
    }
    return all;
  }, [allowedEngineList, buildEngineItems, query, railTab, rawItems]);

  // Sticky inspected item for the right Thinking Level column (supports Antigravity, Codex CLI & Built-in API models!)
  const inspectedItem = useMemo<PickerModelItem | null>(() => {
    if (hoveredKey) {
      const hit = filteredItems.find((i) => i.key === hoveredKey);
      if (hit) return hit;
    }
    if (railTab === 'antigravity-cli') {
      return (
        (activeEngine === 'antigravity-cli'
          ? filteredItems.find((i) => i.id === activeModelId)
          : undefined) ??
        filteredItems[0] ??
        null
      );
    }
    if (railTab === 'codex-cli') {
      return (
        (activeEngine === 'codex-cli'
          ? filteredItems.find((i) => i.id === activeModelId)
          : undefined) ??
        filteredItems[0] ??
        null
      );
    }
    if (railTab === 'builtin') {
      return (
        (activeEngine === 'builtin'
          ? filteredItems.find((i) => i.profileId === activeProfile?.id && i.id === activeModelId)
          : undefined) ??
        filteredItems[0] ??
        null
      );
    }
    if (railTab === 'favorites') {
      const activeMatch = filteredItems.find(
        (i) =>
          i.engine === activeEngine &&
          i.id === activeModelId &&
          (i.engine !== 'builtin' || i.profileId === activeProfile?.id),
      );
      if (
        activeMatch &&
        (activeMatch.engine === 'antigravity-cli' ||
          activeMatch.engine === 'codex-cli' ||
          activeMatch.engine === 'builtin')
      ) {
        return activeMatch;
      }
      return (
        filteredItems.find(
          (i) => i.engine === 'antigravity-cli' || i.engine === 'codex-cli' || i.engine === 'builtin',
        ) ?? null
      );
    }
    return null;
  }, [activeEngine, activeModelId, activeProfile?.id, filteredItems, hoveredKey, railTab]);

  type RightEffortPanel = {
    mode: 'antigravity' | 'codex' | 'builtin';
    model: PickerModelItem;
    shortName: string;
    supported: boolean;
    levels: Array<{ value: string; shortLabel: string }>;
    defaultEffort?: string;
    profile?: LlmProfileView;
  };

  const rightEffortMeta = useMemo<RightEffortPanel | null>(() => {
    if (!inspectedItem) return null;
    if (inspectedItem.engine === 'antigravity-cli') {
      const meta = resolveAgyEffortOptions(agyLive.models, inspectedItem.id);
      const concrete = meta.supported ? meta.options.filter((o) => o.value !== '') : [];
      if (concrete.length === 0 && railTab !== 'antigravity-cli') return null;
      return {
        mode: 'antigravity',
        model: inspectedItem,
        shortName: compactModelLabel(inspectedItem.label) || inspectedItem.label,
        supported: meta.supported && concrete.length > 0,
        levels: concrete.map((o) => ({ value: o.value, shortLabel: o.shortLabel })),
        defaultEffort: meta.defaultEffort,
      };
    }
    if (inspectedItem.engine === 'codex-cli') {
      const meta = resolveCodexEffortOptions(codexLive.models, inspectedItem.id);
      const concrete = meta.supported ? meta.options.filter((o) => o.value !== '') : [];
      if (concrete.length === 0 && railTab !== 'codex-cli') return null;
      return {
        mode: 'codex',
        model: inspectedItem,
        shortName: compactModelLabel(inspectedItem.label) || inspectedItem.label,
        supported: meta.supported && concrete.length > 0,
        levels: concrete.map((o) => ({ value: o.value, shortLabel: o.shortLabel })),
        defaultEffort: meta.defaultEffort,
      };
    }
    if (inspectedItem.engine === 'builtin') {
      const profile = effectiveProfiles.find((p) => p.id === inspectedItem.profileId) ?? activeProfile;
      const optEfforts = inspectedItem.option?.efforts;
      const explicitUnsupported = Array.isArray(optEfforts) && optEfforts.length === 0;
      const allowedLevels =
        Array.isArray(optEfforts) && optEfforts.length > 0
          ? LLM_EFFORT_OPTIONS.filter((o) => o.value === '' || optEfforts.includes(o.value))
          : LLM_EFFORT_OPTIONS;
      return {
        mode: 'builtin',
        model: inspectedItem,
        shortName: compactModelLabel(inspectedItem.label) || inspectedItem.label,
        supported: !explicitUnsupported,
        levels: explicitUnsupported
          ? []
          : allowedLevels.map((o) => ({ value: o.value, shortLabel: o.shortLabel })),
        profile,
      };
    }
    return null;
  }, [uiLocale(), activeProfile, agyLive.models, codexLive.models, effectiveProfiles, inspectedItem, railTab]);

  const activeAgyEffort: AgyEffortLevel = isControlled
    ? activeEngine === 'antigravity-cli'
      ? ((controlledValue?.thinkingEffort ?? '') as AgyEffortLevel)
      : ''
    : (studioAgent?.agyEffort ?? '');
  const activeCodexEffort: CodexEffortLevel = isControlled
    ? activeEngine === 'codex-cli'
      ? ((controlledValue?.thinkingEffort ?? '') as CodexEffortLevel)
      : ''
    : (studioAgent?.codexEffort ?? '');
  const activeApiEffort: LlmThinkingEffort = isControlled
    ? activeEngine === 'builtin'
      ? ((controlledValue?.thinkingEffort ?? '') as LlmThinkingEffort)
      : ''
    : (activeProfile?.thinkingEffort ?? llmSettings?.thinkingEffort ?? '');
  const activeAgyEffortMeta = useMemo(
    () => (activeEngine === 'antigravity-cli' ? resolveAgyEffortOptions(agyLive.models, activeModelId) : null),
    [uiLocale(), activeEngine, activeModelId, agyLive.models],
  );
  const activeCodexEffortMeta = useMemo(
    () => (activeEngine === 'codex-cli' ? resolveCodexEffortOptions(codexLive.models, activeModelId) : null),
    [uiLocale(), activeEngine, activeModelId, codexLive.models],
  );

  // Trigger pill label
  const triggerLabel = useMemo(() => {
    if (activeEngine === 'antigravity-cli') {
      const activeOpt = activeModelId ? labelLookup.get(`antigravity-cli:${activeModelId}`) : undefined;
      const baseOpt = activeOpt ?? agyLive.models[0];
      const baseName = baseOpt
        ? compactModelLabel(baseOpt.displayName || baseOpt.id)
        : activeModelId
          ? compactModelLabel(activeModelId)
          : 'Antigravity';
      if (activeAgyEffortMeta?.supported) {
        const effVal: AgyEffortLevel =
          activeAgyEffort && activeAgyEffortMeta.isValid(activeAgyEffort)
            ? activeAgyEffort
            : ((activeAgyEffortMeta.defaultEffort as AgyEffortLevel | undefined) ?? '');
        const effShort = effVal ? agyEffortShortLabel(effVal) : '';
        return effShort && effShort !== tr('默认') ? `${baseName} ${effShort}` : baseName;
      }
      return baseName;
    }
    if (activeEngine === 'codex-cli') {
      const activeOpt = activeModelId ? labelLookup.get(`codex-cli:${activeModelId}`) : undefined;
      const baseOpt = activeOpt ?? codexLive.models[0];
      const baseName = baseOpt?.displayName || activeModelId || 'Codex';
      if (activeCodexEffortMeta?.supported) {
        const effVal: CodexEffortLevel =
          activeCodexEffort && activeCodexEffortMeta.isValid(activeCodexEffort)
            ? activeCodexEffort
            : ((activeCodexEffortMeta.defaultEffort as CodexEffortLevel | undefined) ?? '');
        const effShort = effVal ? codexEffortShortLabel(effVal) : '';
        return effShort && effShort !== tr('默认') ? `${baseName} ${effShort}` : baseName;
      }
      return baseName;
    }
    if (activeEngine === 'claude-cli') {
      return activeModelId || 'Claude';
    }
    // Built-in API model (+ compact thinking effort when explicitly set & supported by the model)
    const activeOpt = activeModelId
      ? labelLookup.get(`builtin:${activeProfile?.id}:${activeModelId}`)
      : undefined;
    const baseName = activeOpt?.displayName || activeModelId || (variant === 'hub' ? tr('内置 Agent') : tr('内置'));
    const optEfforts = activeOpt?.efforts;
    const effortSupported =
      !Array.isArray(optEfforts) || (optEfforts.length > 0 && (!activeApiEffort || optEfforts.includes(activeApiEffort)));
    const effShort = activeApiEffort && effortSupported ? llmEffortShortLabel(activeApiEffort) : '';
    return effShort && effShort !== tr('默认') ? `${baseName} ${effShort}` : baseName;
  }, [uiLocale(),
    activeAgyEffort,
    activeAgyEffortMeta,
    activeApiEffort,
    activeCodexEffort,
    activeCodexEffortMeta,
    activeEngine,
    activeModelId,
    activeProfile?.id,
    agyLive.models,
    codexLive.models,
    labelLookup,
    variant,
  ]);

  const commitSelection = useCallback(
    (target: PickerModelItem, nextEffort?: string) => {
      const sameEngine = target.engine === activeEngine;
      const sameProfile = target.engine !== 'builtin' || !target.profileId || target.profileId === activeProfile?.id;
      const sameModel =
        sameEngine &&
        sameProfile &&
        (target.id === activeModelId ||
          (target.engine === 'antigravity-cli' && activeModelId === '' && agyLive.models[0]?.id === target.id) ||
          (target.engine === 'codex-cli' && activeModelId === '' && codexLive.models[0]?.id === target.id));

      // Controlled mode: notify parent directly without touching global Studio / Live Coach settings
      if (isControlled && onControlledChange) {
        if (sameModel && nextEffort === undefined) {
          setOpen(false);
          return;
        }

        const targetProfile =
          target.engine === 'builtin'
            ? (effectiveProfiles.find((p) => p.id === target.profileId) ?? activeProfile)
            : undefined;

        let resolvedEffort = nextEffort;
        if (resolvedEffort === undefined) {
          if (target.engine === 'antigravity-cli') {
            const nextMeta = resolveAgyEffortOptions(agyLive.models, target.id);
            const candidate = sameEngine ? activeAgyEffort : '';
            resolvedEffort = candidate && !nextMeta.isValid(candidate) ? '' : candidate;
          } else if (target.engine === 'codex-cli') {
            const nextMeta = resolveCodexEffortOptions(codexLive.models, target.id);
            const candidate = sameEngine ? activeCodexEffort : '';
            resolvedEffort = candidate && !nextMeta.isValid(candidate) ? '' : candidate;
          } else if (target.engine === 'builtin') {
            const targetEfforts = target.option?.efforts;
            const rawCandidate = sameEngine ? activeApiEffort : (targetProfile?.thinkingEffort ?? '');
            const candidate =
              rawCandidate === 'low' || rawCandidate === 'medium' || rawCandidate === 'high'
                ? rawCandidate
                : '';
            resolvedEffort =
              candidate && Array.isArray(targetEfforts) && !targetEfforts.includes(candidate)
                ? ''
                : candidate;
          } else {
            resolvedEffort = '';
          }
        }

        const nextSelection: ControlledModelValue = {
          engine: target.engine,
          profileId: target.engine === 'builtin' ? (target.profileId ?? activeProfile?.id) : undefined,
          model: target.id,
          thinkingEffort: resolvedEffort ?? '',
        };

        // Effort-only change on the already-active model: apply immediately with zero cache warning
        if (sameModel && nextEffort !== undefined) {
          const currentEffort =
            target.engine === 'antigravity-cli'
              ? activeAgyEffort
              : target.engine === 'codex-cli'
                ? activeCodexEffort
                : target.engine === 'builtin'
                  ? activeApiEffort
                  : '';
          setOpen(false);
          if ((resolvedEffort ?? '') === currentEffort) return;
          void Promise.resolve(onControlledChange(nextSelection)).catch((err) =>
            message.error(err instanceof Error ? err.message : String(err)),
          );
          return;
        }

        setOpen(false);

        if (!confirmCacheInvalidation) {
          void Promise.resolve(onControlledChange(nextSelection)).catch((err) =>
            message.error(err instanceof Error ? err.message : String(err)),
          );
          return;
        }

        const effSuffix =
          resolvedEffort && resolvedEffort !== ''
            ? ` · ${
                target.engine === 'antigravity-cli'
                  ? agyEffortShortLabel(resolvedEffort as AgyEffortLevel)
                  : target.engine === 'codex-cli'
                    ? codexEffortShortLabel(resolvedEffort as CodexEffortLevel)
                    : llmEffortShortLabel(resolvedEffort as LlmThinkingEffort)
              }`
            : '';
        const displayTarget = `${target.label}${effSuffix}`;

        modal.confirm({
          centered: true,
          title: tr('切换模型将使当前会话缓存失效'),
          content: tr('切换为「{0}」后，当前对话已建立的 Prompt 缓存（KV Cache）将失效，下一轮对话会重新发送完整上下文并增加冷启动耗时与 Token 消耗。是否继续切换？', displayTarget),
          okText: tr('确认切换'),
          cancelText: tr('取消'),
          onOk: async () => {
            try {
              await onControlledChange(nextSelection);
            } catch (err) {
              message.error(err instanceof Error ? err.message : String(err));
            }
          },
        });
        return;
      }

      // Effort-only change on the already-active model: apply immediately with zero cache warning
      if (sameModel && nextEffort !== undefined) {
        setOpen(false);
        if (target.engine === 'antigravity-cli') {
          const val = nextEffort as AgyEffortLevel;
          if (val === activeAgyEffort) return;
          void api
            .updateSettings({ studioAgent: { agyEffort: val } })
            .then(() => message.success(tr('思考强度已切换为 {0}', agyEffortShortLabel(val))))
            .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
        } else if (target.engine === 'codex-cli') {
          const val = nextEffort as CodexEffortLevel;
          if (val === activeCodexEffort) return;
          void api
            .updateSettings({ studioAgent: { codexEffort: val } })
            .then(() => message.success(tr('思考强度已切换为 {0}', codexEffortShortLabel(val))))
            .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
        } else if (target.engine === 'builtin') {
          const val = nextEffort as LlmThinkingEffort;
          if (val === activeApiEffort) return;
          const patch = target.profileId
            ? { upsertLlmProfile: { id: target.profileId, thinkingEffort: val, activate: true } }
            : { llm: { thinkingEffort: val } };
          void api
            .updateSettings(patch)
            .then(() => message.success(tr('思考强度已切换为 {0}', llmEffortShortLabel(val))))
            .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
        }
        return;
      }

      if (sameModel && nextEffort === undefined) {
        setOpen(false);
        return;
      }

      const doSwitch = async () => {
        if (target.engine === 'antigravity-cli') {
          const nextMeta = resolveAgyEffortOptions(agyLive.models, target.id);
          const resolvedEffort: AgyEffortLevel =
            nextEffort !== undefined
              ? (nextEffort as AgyEffortLevel)
              : activeAgyEffort && !nextMeta.isValid(activeAgyEffort)
                ? ''
                : activeAgyEffort;
          await api.updateSettings({
            studioAgent: {
              engine: 'antigravity-cli',
              agyModel: target.id,
              agyEffort: resolvedEffort,
            },
          });
        } else if (target.engine === 'codex-cli') {
          const nextMeta = resolveCodexEffortOptions(codexLive.models, target.id);
          const resolvedEffort: CodexEffortLevel =
            nextEffort !== undefined
              ? (nextEffort as CodexEffortLevel)
              : activeCodexEffort && !nextMeta.isValid(activeCodexEffort)
                ? ''
                : activeCodexEffort;
          await api.updateSettings({
            studioAgent: {
              engine: 'codex-cli',
              codexModel: target.id,
              codexEffort: resolvedEffort,
            },
          });
        } else if (target.engine === 'claude-cli') {
          await api.updateSettings({
            studioAgent: { engine: 'claude-cli', claudeModel: target.id },
          });
        } else {
          const targetProfile = effectiveProfiles.find((p) => p.id === target.profileId) ?? activeProfile;
          const prevTargetEffort = targetProfile?.thinkingEffort ?? activeApiEffort;
          const targetEfforts = target.option?.efforts;
          const resolvedApiEffort: LlmThinkingEffort | undefined =
            nextEffort !== undefined
              ? (nextEffort as LlmThinkingEffort)
              : prevTargetEffort && Array.isArray(targetEfforts) && !targetEfforts.includes(prevTargetEffort)
                ? ''
                : undefined;

          if (target.profileId) {
            await api.updateSettings({
              studioAgent: { engine: 'builtin' },
              upsertLlmProfile: {
                id: target.profileId,
                ...(target.id ? { model: target.id } : {}),
                ...(resolvedApiEffort !== undefined ? { thinkingEffort: resolvedApiEffort } : {}),
                activate: true,
              },
            });
          } else if (target.id) {
            if (activeProvider === 'openai') {
              await api.updateSettings({
                studioAgent: { engine: 'builtin' },
                llm: {
                  model: target.id,
                  ...(resolvedApiEffort !== undefined ? { thinkingEffort: resolvedApiEffort } : {}),
                },
              });
            } else {
              await api.updateSettings({
                studioAgent: { engine: 'builtin' },
                model: target.id,
                ...(resolvedApiEffort !== undefined ? { llm: { thinkingEffort: resolvedApiEffort } } : {}),
              });
            }
          } else {
            await api.updateSettings({ studioAgent: { engine: 'builtin' } });
          }
        }
      };

      const effSuffix =
        nextEffort && nextEffort !== ''
          ? ` · ${
              target.engine === 'antigravity-cli'
                ? agyEffortShortLabel(nextEffort as AgyEffortLevel)
                : target.engine === 'codex-cli'
                  ? codexEffortShortLabel(nextEffort as CodexEffortLevel)
                  : llmEffortShortLabel(nextEffort as LlmThinkingEffort)
            }`
          : '';
      const displayTarget = `${target.label}${effSuffix}`;

      setOpen(false);

      if (!confirmCacheInvalidation) {
        void doSwitch()
          .then(() => message.success(tr('已切换为 {0}', displayTarget)))
          .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
        return;
      }

      modal.confirm({
        centered: true,
        title: tr('切换模型将使当前会话缓存失效'),
        content: tr('切换为「{0}」后，当前对话已建立的 Prompt 缓存（KV Cache）将失效，下一轮对话会重新发送完整上下文并增加冷启动耗时与 Token 消耗。是否继续切换？', displayTarget),
        okText: tr('确认切换'),
        cancelText: tr('取消'),
        onOk: async () => {
          try {
            await doSwitch();
            message.warning(tr('已切换为 {0}，当前会话缓存将从下一轮重新建立', displayTarget));
          } catch (err) {
            message.error(err instanceof Error ? err.message : String(err));
          }
        },
      });
    },
    [
      activeAgyEffort,
      activeApiEffort,
      activeCodexEffort,
      activeEngine,
      activeModelId,
      activeProfile,
      activeProvider,
      agyLive.models,
      codexLive.models,
      confirmCacheInvalidation,
      effectiveProfiles,
      isControlled,
      message,
      modal,
      onControlledChange,
    ],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    if (disabled) return;
    setOpen(nextOpen);
    if (nextOpen) {
      setRailTab(activeEngine);
      setQuery('');
      setHoveredKey(null);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  };

  const closeAndRefocusTrigger = useCallback(() => {
    setOpen(false);
    requestAnimationFrame(() => triggerBtnRef.current?.focus());
  }, []);

  // Keep activeIndex in range and default to the currently active model when opening or filtering
  useEffect(() => {
    if (!open) return;
    if (filteredItems.length === 0) {
      setActiveIndex(-1);
      return;
    }
    const curIdx = filteredItems.findIndex(
      (item) =>
        item.engine === activeEngine &&
        (item.engine !== 'builtin' || !item.profileId || item.profileId === activeProfile?.id) &&
        (item.id === activeModelId ||
          (item.engine === 'antigravity-cli' && activeModelId === '' && agyLive.models[0]?.id === item.id) ||
          (item.engine === 'codex-cli' && activeModelId === '' && codexLive.models[0]?.id === item.id)),
    );
    setActiveIndex(curIdx >= 0 ? curIdx : 0);
  }, [open, railTab, query, filteredItems, activeEngine, activeProfile?.id, activeModelId, agyLive.models, codexLive.models]);

  const scrollOptionIntoView = useCallback((idx: number) => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-mp-idx="${idx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, []);

  const handleSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAndRefocusTrigger();
        return;
      }
      if (filteredItems.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIdx = activeIndex < 0 ? 0 : (activeIndex + 1) % filteredItems.length;
        setActiveIndex(nextIdx);
        setHoveredKey(filteredItems[nextIdx]?.key ?? null);
        scrollOptionIntoView(nextIdx);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const nextIdx =
          activeIndex <= 0 ? filteredItems.length - 1 : (activeIndex - 1 + filteredItems.length) % filteredItems.length;
        setActiveIndex(nextIdx);
        setHoveredKey(filteredItems[nextIdx]?.key ?? null);
        scrollOptionIntoView(nextIdx);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const targetIdx = activeIndex >= 0 && activeIndex < filteredItems.length ? activeIndex : 0;
        const target = filteredItems[targetIdx];
        if (target) {
          commitSelection(target);
          requestAnimationFrame(() => triggerBtnRef.current?.focus());
        }
      }
    },
    [activeIndex, closeAndRefocusTrigger, commitSelection, filteredItems, scrollOptionIntoView],
  );

  // Left rail icons: Built-in Agent uses neutral CPU icon so it's never mistaken for Gemini-only!
  const railEngines = useMemo(
    () =>
      (
        [
          {
            id: 'builtin' as const,
            icon: <RiCpuLine size={17} />,
            detected: effectiveProfiles.some((p) => p.keySource !== 'none'),
          },
          {
            id: 'codex-cli' as const,
            icon: <ModelLogo brand="openai" size={17} />,
            detected: Boolean(studioAgent?.codexDetected),
          },
          {
            id: 'claude-cli' as const,
            icon: <ModelLogo brand="claude" size={17} />,
            detected: Boolean(studioAgent?.claudeDetected),
          },
          {
            id: 'antigravity-cli' as const,
            icon: <ModelLogo brand="antigravity" size={17} />,
            detected: Boolean(studioAgent?.agyDetected),
          },
        ] satisfies Array<{ id: StudioAgentEngine; icon: JSX.Element; detected: boolean }>
      ).filter((eng) => allowedEngineSet.has(eng.id)),
    [allowedEngineSet, effectiveProfiles, studioAgent?.agyDetected, studioAgent?.claudeDetected, studioAgent?.codexDetected],
  );

  const isLoadingTab =
    (railTab === 'antigravity-cli' && agyLive.loading) ||
    (railTab === 'codex-cli' && codexLive.loading) ||
    (railTab === 'builtin' && loadingProfiles);

  const studioTheme = useStudioTheme();
  const showProfileGroups = railTab === 'builtin' && effectiveProfiles.length > 1;

  const popoverContent = (
    <div
      className={`studio-theme-scope studio-theme-portal studio-mp ${rightEffortMeta ? 'has-right' : ''}`}
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={studioTheme.contrastStyle}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          e.stopPropagation();
          closeAndRefocusTrigger();
        }
      }}
    >
      <div className="studio-mp__main">
        {/* Column 1: Left Provider Rail */}
        <nav className="studio-mp__rail" aria-label={tr('引擎分类')}>
          <Tooltip placement="left" title={tr('已收藏模型')}>
            <button
              type="button"
              className={`studio-mp__rail-btn ${railTab === 'favorites' ? 'is-active' : ''}`}
              aria-label={tr('已收藏模型')}
              onClick={() => {
                setRailTab('favorites');
                setHoveredKey(null);
              }}
            >
              {railTab === 'favorites' ? <RiStarFill size={17} /> : <RiStarLine size={17} />}
            </button>
          </Tooltip>

          <div className="studio-mp__rail-div" />

          {railEngines.map((eng) => (
            <Tooltip key={eng.id} placement="left" title={engineTitle(eng.id, studioAgent)}>
              <button
                type="button"
                className={`studio-mp__rail-btn ${railTab === eng.id ? 'is-active' : ''} ${!eng.detected ? 'is-dim' : ''}`}
                aria-label={engineTitle(eng.id, studioAgent)}
                onClick={() => {
                  setRailTab(eng.id);
                  setHoveredKey(null);
                }}
              >
                {eng.icon}
              </button>
            </Tooltip>
          ))}
        </nav>

        {/* Column 2: Search + Model List */}
        <div className="studio-mp__mid">
          <div className="studio-mp__search">
            <RiSearchLine size={14} className="studio-mp__search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              className="studio-mp__search-input"
              placeholder={tr('搜索模型...')}
              aria-label={tr('搜索模型')}
              aria-controls="studio-mp-listbox"
              aria-activedescendant={
                activeIndex >= 0 && filteredItems[activeIndex] ? `studio-mp-opt-${activeIndex}` : undefined
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
            />
          </div>

          <div ref={listRef} id="studio-mp-listbox" className="studio-mp__list" role="listbox" aria-label={tr('模型列表')}>
            {filteredItems.length === 0 ? (
              <div className="studio-mp__empty">
                {isLoadingTab
                  ? tr('正在读取可用模型…')
                  : railTab === 'favorites'
                    ? tr('点击任意模型右侧星标即可收藏')
                    : query.trim()
                      ? tr('未找到匹配的模型')
                      : tr('暂无可用模型')}
              </div>
            ) : (
              filteredItems.map((item, idx) => {
                const prevProfileId = idx > 0 ? filteredItems[idx - 1].profileId : undefined;
                const renderGroupHeader =
                  showProfileGroups && item.profileId && item.profileId !== prevProfileId;
                const isCurrent =
                  item.engine === activeEngine &&
                  (item.engine !== 'builtin' || !item.profileId || item.profileId === activeProfile?.id) &&
                  (item.id === activeModelId ||
                    (item.engine === 'antigravity-cli' && activeModelId === '' && agyLive.models[0]?.id === item.id) ||
                    (item.engine === 'codex-cli' && activeModelId === '' && codexLive.models[0]?.id === item.id));
                const starred = isStarred(item);
                const isInspected = hoveredKey === item.key || idx === activeIndex;

                return (
                  <div key={item.key}>
                    {renderGroupHeader && (
                      <div className="studio-mp__group-title">
                        <span>{item.profileName}</span>
                      </div>
                    )}
                    <div
                      id={`studio-mp-opt-${idx}`}
                      data-mp-idx={idx}
                      role="option"
                      aria-selected={isCurrent}
                      className={`studio-mp__item ${isCurrent ? 'is-current' : ''} ${isInspected ? 'is-hover' : ''}`}
                      onMouseEnter={() => {
                        setHoveredKey(item.key);
                        setActiveIndex(idx);
                      }}
                      onClick={() => commitSelection(item)}
                    >
                      <span className="studio-mp__item-icon" aria-hidden="true">
                        <ModelLogo
                          modelId={item.id}
                          engine={item.engine}
                          provider={item.profileProvider ?? activeProvider}
                          size={15}
                          fallbackIcon="cpu"
                        />
                      </span>

                      <span
                        className="studio-mp__item-name"
                        title={
                          item.profileName && railTab === 'favorites'
                            ? `${item.label} · ${item.profileName}`
                            : item.id
                              ? `${item.label} (${item.id})`
                              : item.label
                        }
                      >
                        {item.label}
                      </span>

                      {isCurrent && <RiCheckLine size={13} className="studio-mp__item-check" />}

                      <span className="studio-mp__item-spacer" />

                      {item.id && (
                        <button
                          type="button"
                          className={`studio-mp__star ${starred ? 'is-starred' : ''}`}
                          aria-label={starred ? tr('取消收藏') : tr('收藏模型')}
                          title={starred ? tr('取消收藏') : tr('收藏模型')}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleStar(item);
                          }}
                        >
                          {starred ? <RiStarFill size={13} /> : <RiStarLine size={13} />}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Column 3: Persistent Thinking Level Panel (works for BOTH Antigravity & Built-in API models) */}
        {rightEffortMeta && (
          <div className="studio-mp__right">
            <div className="studio-mp__right-head">
              <span className="studio-mp__right-title">{tr('思考强度')}</span>
              <span className="studio-mp__right-model" title={rightEffortMeta.model.label}>
                {rightEffortMeta.shortName}
              </span>
            </div>
            <div className="studio-mp__right-list" role="listbox" aria-label={tr('思考强度')}>
              {!rightEffortMeta.supported ? (
                <div className="studio-mp__effort-empty">
                  {rightEffortMeta.mode === 'antigravity'
                    ? tr('该模型自动控制思考深度')
                    : tr('该模型不支持手动调节思考强度')}
                </div>
              ) : (
                rightEffortMeta.levels.map((lvl) => {
                  const isActiveLevel =
                    rightEffortMeta.mode === 'antigravity'
                      ? activeEngine === 'antigravity-cli' &&
                        (rightEffortMeta.model.id === activeModelId ||
                          (activeModelId === '' && agyLive.models[0]?.id === rightEffortMeta.model.id)) &&
                        ((activeAgyEffort && activeAgyEffort === lvl.value) ||
                          (!activeAgyEffort && rightEffortMeta.defaultEffort === lvl.value))
                      : rightEffortMeta.mode === 'codex'
                        ? activeEngine === 'codex-cli' &&
                          (rightEffortMeta.model.id === activeModelId ||
                            (activeModelId === '' && codexLive.models[0]?.id === rightEffortMeta.model.id)) &&
                          ((activeCodexEffort && activeCodexEffort === lvl.value) ||
                            (!activeCodexEffort && rightEffortMeta.defaultEffort === lvl.value))
                        : activeEngine === 'builtin' &&
                          rightEffortMeta.model.profileId === activeProfile?.id &&
                          rightEffortMeta.model.id === activeModelId &&
                          (isControlled ? activeApiEffort : (rightEffortMeta.profile?.thinkingEffort ?? '')) === lvl.value;

                  return (
                    <button
                      key={lvl.value || '__default__'}
                      type="button"
                      role="option"
                      aria-selected={Boolean(isActiveLevel)}
                      className={`studio-mp__effort-item ${isActiveLevel ? 'is-active' : ''}`}
                      onClick={() => commitSelection(rightEffortMeta.model, lvl.value)}
                    >
                      <span>{lvl.shortLabel}</span>
                      {isActiveLevel && <RiCheckLine size={13} className="studio-mp__effort-check" />}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>

      {onOpenSettings && (
        <div className="studio-mp__foot">
          <button
            type="button"
            className="studio-mp__foot-btn"
            onClick={() => {
              setOpen(false);
              onOpenSettings();
            }}
          >
            <RiSettings3Line size={13} />
            <span>{tr('管理引擎与 API…')}</span>
          </button>
        </div>
      )}
    </div>
  );

  const triggerClass =
    variant === 'hub'
      ? `studio-hub-engine-btn ${isUltrathink ? 'ultrathink-chroma' : ''}`
      : `studio-composer-tool studio-composer-tool--model ${compact ? 'studio-composer-tool--compact' : ''} ${
          isUltrathink ? 'ultrathink-chroma' : ''
        }`;

  const triggerTooltip = useMemo(() => {
    if (open) return undefined;
    if (scopeLabel === tr('讲稿模型')) {
      return confirmCacheInvalidation
        ? tr('讲稿模型：{0}（与 PPT 页面模型分开记忆；切换模型将使当前会话缓存失效）', triggerLabel)
        : tr('讲稿模型：{0}（与 PPT 页面模型分开记忆）', triggerLabel);
    }
    if (scopeLabel === tr('PPT 页面模型')) {
      return confirmCacheInvalidation
        ? tr('PPT 页面模型：{0}（与讲稿模型分开记忆；切换模型将使当前会话缓存失效）', triggerLabel)
        : tr('PPT 页面模型：{0}（与讲稿模型分开记忆）', triggerLabel);
    }
    if (scopeLabel) {
      return confirmCacheInvalidation
        ? tr('{0}：{1}（切换模型将使当前会话缓存失效）', scopeLabel, triggerLabel)
        : tr('{0}：{1}', scopeLabel, triggerLabel);
    }
    return confirmCacheInvalidation
      ? tr('切换模型与思考强度（切换模型将使当前会话缓存失效）')
      : tr('切换模型与思考强度');
  }, [uiLocale(), confirmCacheInvalidation, open, scopeLabel, triggerLabel]);

  return (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      trigger="click"
      placement={placement}
      arrow={false}
      classNames={{ root: 'studio-mp-overlay' }}
      content={popoverContent}
    >
      <Tooltip title={!scopeLabel && !open && variant !== 'hub' ? `${triggerLabel} · ${triggerTooltip}` : triggerTooltip}>
        <button
          ref={triggerBtnRef}
          type="button"
          className={triggerClass}
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={scopeLabel ? tr('选择{0}', scopeLabel) : tr('选择执行引擎与模型')}
        >
          {variant === 'hub' ? (
            <span className="studio-hub-engine-btn__icon" aria-hidden="true">
              <ModelLogo
                modelId={activeModelId}
                engine={activeEngine}
                provider={activeProfile?.provider ?? activeProvider}
                size={14}
                fallbackIcon="cpu"
              />
            </span>
          ) : (
            <ModelLogo
              modelId={activeModelId}
              engine={activeEngine}
              provider={activeProfile?.provider ?? activeProvider}
              size={14}
              fallbackIcon="cpu"
            />
          )}
          <span className={variant === 'hub' ? 'studio-hub-engine-btn__label' : 'studio-composer-tool__model'}>
            {variant === 'hub' ? triggerLabel : composerModelLabel(triggerLabel)}
          </span>
          <RiArrowDownSLine
            size={variant === 'hub' ? 13 : 12}
            className={variant === 'hub' ? 'studio-hub-caret' : 'studio-composer-tool__caret'}
          />
        </button>
      </Tooltip>
    </Popover>
  );
});
