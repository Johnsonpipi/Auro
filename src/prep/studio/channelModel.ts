import { tr } from '../../../electron/i18n';
import type {
  LlmProfileView,
  LlmSettingsView,
  StudioAgentSettingsView,
  StudioChatChannel,
  StudioScriptModelSelection,
} from '../../../electron/types';

export interface StudioChannelModelContext {
  studioAgent?: StudioAgentSettingsView;
  llmSettings?: LlmSettingsView;
  llmModel?: string;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  fallbackHasKey?: boolean;
}

function isLocalOpenAiProfile(profile?: Pick<LlmProfileView, 'provider' | 'baseUrl'> | null): boolean {
  if (!profile || profile.provider !== 'openai') return false;
  return /^https?:\/\/(localhost|127\.|\[::1\])/i.test((profile.baseUrl || '').trim());
}

function findActiveProfile(ctx: StudioChannelModelContext): LlmProfileView | undefined {
  const profiles = ctx.llmProfiles ?? [];
  if (profiles.length === 0) return undefined;
  return (
    profiles.find((p) => p.id === ctx.activeLlmProfileId) ??
    profiles.find((p) => p.isActive) ??
    profiles[0]
  );
}

/**
 * Derives a `StudioScriptModelSelection` snapshot representing the currently configured PPT deck model.
 */
export function deriveDefaultDeckModelSelection(
  ctx: StudioChannelModelContext,
): StudioScriptModelSelection {
  const agent = ctx.studioAgent;
  const engine = agent?.engine ?? 'builtin';
  if (engine === 'antigravity-cli') {
    return {
      engine: 'antigravity-cli',
      ...(agent?.agyModel ? { model: agent.agyModel } : {}),
      ...(agent?.agyEffort ? { thinkingEffort: agent.agyEffort } : {}),
    };
  }
  if (engine === 'codex-cli') {
    return {
      engine: 'codex-cli',
      ...(agent?.codexModel ? { model: agent.codexModel } : {}),
      ...(agent?.codexEffort ? { thinkingEffort: agent.codexEffort } : {}),
    };
  }
  if (engine === 'claude-cli') {
    return {
      engine: 'claude-cli',
      ...(agent?.claudeModel ? { model: agent.claudeModel } : {}),
    };
  }
  const activeProfile = findActiveProfile(ctx);
  const provider = activeProfile?.provider ?? ctx.llmSettings?.provider ?? 'gemini';
  const model =
    activeProfile?.model ||
    (provider === 'openai' ? ctx.llmSettings?.model : ctx.llmModel) ||
    '';
  const thinkingEffort = activeProfile?.thinkingEffort ?? ctx.llmSettings?.thinkingEffort ?? '';
  return {
    engine: 'builtin',
    ...(activeProfile?.id ? { profileId: activeProfile.id } : {}),
    ...(model ? { model } : {}),
    ...(thinkingEffort ? { thinkingEffort } : {}),
  };
}

/**
 * Returns the effective model selection for a Studio channel (`deck` vs `script`).
 * When `channel === 'script'` and `studioAgent.scriptModel` is configured, returns it cleanly
 * (with dangling builtin `profileId` gracefully healed to the active profile); otherwise falls back
 * to the PPT deck model.
 */
export function resolveEffectiveChannelModel(
  channel: StudioChatChannel,
  ctx: StudioChannelModelContext,
): StudioScriptModelSelection {
  const sm = channel === 'script' ? (ctx.studioAgent?.scriptModel ?? null) : null;
  if (!sm) {
    return deriveDefaultDeckModelSelection(ctx);
  }
  if (sm.engine === 'builtin' && sm.profileId && ctx.llmProfiles && ctx.llmProfiles.length > 0) {
    const matched = ctx.llmProfiles.find((p) => p.id === sm.profileId);
    if (!matched) {
      const activeProfile = findActiveProfile(ctx);
      if (activeProfile) {
        return {
          engine: 'builtin',
          profileId: activeProfile.id,
          ...(activeProfile.model ? { model: activeProfile.model } : {}),
          ...(activeProfile.thinkingEffort ? { thinkingEffort: activeProfile.thinkingEffort } : {}),
        };
      }
    }
  }
  return sm;
}

/**
 * Evaluates whether the effective execution engine for the given channel (`deck` vs `script`)
 * is ready to execute (CLI binary detected or selected API profile has a usable key / local endpoint).
 */
export function isChannelModelReady(
  channel: StudioChatChannel,
  ctx: StudioChannelModelContext,
): boolean {
  const eff = resolveEffectiveChannelModel(channel, ctx);
  const agent = ctx.studioAgent;
  if (eff.engine === 'codex-cli') return Boolean(agent?.codexDetected);
  if (eff.engine === 'claude-cli') return Boolean(agent?.claudeDetected);
  if (eff.engine === 'antigravity-cli') return Boolean(agent?.agyDetected);

  const profiles = ctx.llmProfiles ?? [];
  if (profiles.length > 0) {
    const targetProfile =
      (eff.profileId ? profiles.find((p) => p.id === eff.profileId) : undefined) ??
      findActiveProfile(ctx);
    if (targetProfile) {
      return targetProfile.keySource !== 'none' || isLocalOpenAiProfile(targetProfile);
    }
  }
  if (ctx.llmSettings) {
    return (
      ctx.llmSettings.keySource !== 'none' ||
      (ctx.llmSettings.provider === 'openai' &&
        /^https?:\/\/(localhost|127\.|\[::1\])/i.test((ctx.llmSettings.baseUrl || '').trim()))
    );
  }
  return Boolean(ctx.fallbackHasKey);
}

/**
 * Human-readable one-line summary of the currently configured PPT deck model (for Settings hints).
 */
export function formatDeckModelSummary(ctx: StudioChannelModelContext): string {
  const eff = deriveDefaultDeckModelSelection(ctx);
  if (eff.engine === 'antigravity-cli') {
    const suffix = [eff.model || tr('默认模型'), eff.thinkingEffort ? eff.thinkingEffort.toUpperCase() : '']
      .filter(Boolean)
      .join(' · ');
    return `Antigravity · ${suffix}`;
  }
  if (eff.engine === 'codex-cli') {
    const suffix = [eff.model || tr('默认模型'), eff.thinkingEffort ? eff.thinkingEffort.toUpperCase() : '']
      .filter(Boolean)
      .join(' · ');
    return `Codex · ${suffix}`;
  }
  if (eff.engine === 'claude-cli') {
    return `Claude · ${eff.model || tr('默认模型')}`;
  }
  const activeProfile = findActiveProfile(ctx);
  const name = activeProfile?.name || (ctx.llmSettings?.provider === 'openai' ? tr('OpenAI 兼容') : 'Google Gemini');
  return `${name} · ${eff.model || tr('未指定')}`;
}
