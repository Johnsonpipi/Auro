import { tr } from '../../../electron/i18n';
import { RiArrowRightSLine, RiKey2Line, RiTerminalBoxLine } from '@remixicon/react';
import type { ReactNode } from 'react';
import type {
  LlmProfileView,
  StudioAgentSettingsView,
  StudioChatChannel,
} from '../../../electron/types';
import './api-key-notice.css';

export interface MissingEngineDescriptor {
  isCli: boolean;
  title: string;
  description: string;
  actionLabel: string;
  toastText: string;
}

/**
 * Single source of truth for missing model / CLI credentials messaging across Studio and Deck.
 * Supports optional channel scoping so `script` channel reports readiness for its independent
 * `scriptModel` without false alerts from the `deck` engine (and vice versa).
 */
export function describeMissingEngine(
  studioAgent?: StudioAgentSettingsView,
  opts?: {
    channel?: StudioChatChannel;
    llmProfiles?: LlmProfileView[];
    activeLlmProfileId?: string;
  },
): MissingEngineDescriptor {
  const isScript = opts?.channel === 'script';
  const scriptModel = isScript ? (studioAgent?.scriptModel ?? null) : null;
  const engine = scriptModel ? scriptModel.engine : studioAgent?.engine;
  if (engine === 'codex-cli') {
    return {
      isCli: true,
      title: tr('未检测到本机 Codex CLI'),
      description: tr('检查路径或切回内置 Agent'),
      actionLabel: tr('去配置'),
      toastText: tr('未检测到本机 Codex CLI，请在「创作坊引擎」中检查路径或切回内置 Agent'),
    };
  }
  if (engine === 'claude-cli') {
    return {
      isCli: true,
      title: tr('未检测到本机 Claude Code CLI'),
      description: tr('检查路径或切回内置 Agent'),
      actionLabel: tr('去配置'),
      toastText: tr('未检测到本机 Claude Code CLI，请在「创作坊引擎」中检查路径或切回内置 Agent'),
    };
  }
  if (engine === 'antigravity-cli') {
    return {
      isCli: true,
      title: tr('未检测到本机 Antigravity CLI'),
      description: tr('检查路径或切回内置 Agent'),
      actionLabel: tr('去配置'),
      toastText: tr('未检测到本机 Antigravity CLI，请在「创作坊引擎」中检查路径或切回内置 Agent'),
    };
  }
  if (scriptModel && scriptModel.engine === 'builtin' && scriptModel.profileId && opts?.llmProfiles?.length) {
    const matched = opts.llmProfiles.find((p) => p.id === scriptModel.profileId);
    if (matched) {
      return {
        isCli: false,
        title: tr('尚未配置「{0}」的 API Key', matched.name),
        description: tr('在「模型服务」填写或切换其他讲稿模型'),
        actionLabel: tr('去配置'),
        toastText: tr('讲稿模型所选配置「{0}」尚未配置 API Key，请先在「模型服务」中填写或切换模型', matched.name),
      };
    }
  }
  return {
    isCli: false,
    title: tr('尚未配置模型 API Key'),
    description: tr('在「模型服务」填写后即可开始创作'),
    actionLabel: tr('去配置'),
    toastText: tr('请先在「模型服务」中配置可用的 API Key'),
  };
}

/**
 * Unified topbar setup button used across StudioHub, WikiPage, TemplatesPage, and LivePage.
 * Follows Auro's calm surface grammar: neutral pill + restrained amber status beacon + crisp ink.
 */
export function ApiKeyChip({
  label = tr('配置模型'),
  title = tr('前往设置配置模型 API Key 或本地 CLI 通道'),
  onClick,
  className = '',
}: {
  label?: string;
  title?: string;
  onClick(): void;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`ak-chip ${className}`.trim()}
      onClick={() => onClick()}
      title={title}
    >
      <span className="ak-beacon" aria-hidden="true" />
      <span className="ak-chip__label">{label}</span>
      <RiArrowRightSLine size={13} className="ak-chip__chev" aria-hidden="true" />
    </button>
  );
}

/**
 * Unified inline notice banner replacing ad-hoc AntD <Alert> boxes and inconsistent strips.
 * Supports wide `inline` strips and narrow sidebar `compact` cards.
 */
export function ApiKeyBanner({
  title,
  description,
  actionLabel = tr('去配置'),
  onAction,
  layout = 'inline',
  iconKind = 'key',
  className = '',
}: {
  title: ReactNode;
  description?: ReactNode;
  actionLabel?: string;
  onAction(): void;
  layout?: 'inline' | 'compact';
  iconKind?: 'key' | 'cli';
  className?: string;
}) {
  return (
    <div
      className={`ak-banner ak-banner--${layout} ${className}`.trim()}
      role="status"
    >
      <span className="ak-banner__ico" aria-hidden="true">
        {iconKind === 'cli' ? <RiTerminalBoxLine size={13.5} /> : <RiKey2Line size={13.5} />}
      </span>
      <div className="ak-banner__copy">
        <strong className="ak-banner__title">{title}</strong>
        {description && <span className="ak-banner__desc">{description}</span>}
      </div>
      <button type="button" className="ak-banner__btn" onClick={() => onAction()}>
        <span>{actionLabel}</span>
        <RiArrowRightSLine size={13} className="ak-banner__chev" aria-hidden="true" />
      </button>
    </div>
  );
}

// Keep the visible heading in Modal.title so Ant Design labels the dialog.
export function ApiKeyDialogTitle({ title }: { title: string }) {
  return (
    <span className="ak-dialog__head">
      <span className="ak-dialog__ico" aria-hidden="true">
        <RiKey2Line size={16} />
      </span>
      <strong className="ak-dialog__title">{title}</strong>
    </span>
  );
}

export function ApiKeyDialogBody({ description, hint }: { description: ReactNode; hint: ReactNode }) {
  return (
    <div className="ak-dialog">
      <p className="ak-dialog__desc">{description}</p>
      <div className="ak-dialog__hint">{hint}</div>
    </div>
  );
}
