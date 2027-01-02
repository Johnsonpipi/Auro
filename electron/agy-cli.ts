import { tr } from './i18n';
import * as crypto from 'crypto';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  assertSafeCliEffort,
  assertSafeCliModelName,
  buildCliEnv,
  cliWorkspacePath,
  execCliSimple,
  isProcessGroupAlive,
  LineStreamBuffer,
  makeAbortError,
  sleepAbortable,
  spawnCliProcess,
  terminateChildProcess,
  toStrictJsonSchema,
  trackActiveCliProcess,
} from './cli-runtime';
import type { AgentTokenUsage } from './llm-agent';
import { startStudioMcpServer, StudioMcpConnectionError } from './studio-mcp';
import { parseModelJson } from './llm-json';
import { refreshWindowsAgyPath, resolveStudioAgyBin, studioAgentSettings } from './settings';
import type { AgyEffortLevel, ModelOption } from './types';

// Inactivity timeout for a single `session/prompt` turn (resets on every streaming update or MCP pulse).
// Reasoning models on large prompts (e.g. 10k+ char drafts) can think/queue silently past 180s.
const DEFAULT_TURN_TIMEOUT_MS = 300_000;
const MAX_TURN_WALL_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_JSON_TIMEOUT_MS = 4 * 60_000;
const ACP_INIT_TIMEOUT_MS = 30_000;
// `session/new` / `session/resume` trigger `agy` cold startup network calls (`loadCodeAssist`,
// `fetchAvailableModels`, `listExperiments`), which can take >30s under slow proxy TLS handshakes.
const ACP_SESSION_OPEN_TIMEOUT_MS = 60_000;
const ACP_CLOSE_TIMEOUT_MS = 1_500;
const ACP_ABORT_FLUSH_MS = 140;
const ACP_STDIN_EXIT_GRACE_MS = 150;
const ACP_TERMINATE_GRACE_MS = 600;
const ACP_CHILD_EXIT_WAIT_MS = 1_500;
const AGY_MODEL_CACHE_TTL_MS = 60_000;

async function raceWithTimeout(waiter: Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      waiter,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const agyModelCache = new Map<string, { models: ModelOption[]; expiresAt: number }>();
const inflightAgyModelLists = new Map<string, Promise<ModelOption[]>>();

export function clearAgyModelCache(): void {
  agyModelCache.clear();
  inflightAgyModelLists.clear();
}

const AGY_ANTI_SKILLS_GUARD =
  '严禁加载、读取或执行本机任何全局或内置 `<skills>`（例如 `solution-ppt`、`kami` 等技能或 `SKILL.md`），也不要调用除 `studio` 以外的任何 MCP 服务器或本机终端/文件工具；唯一合法工具源为当前挂载的 `studio` MCP 服务器。';

export function makeAgyResumeError(message: string): Error {
  return Object.assign(new Error(message), { isResumeError: true });
}

function makeAcpTimeoutError(method: string, timeoutMs: number): Error & { isTimeout: true } {
  const isSessionOpen = method === 'session/new' || method === 'session/resume' || method === 'session/load';
  const msg = isSessionOpen
    ? tr('Antigravity ACP 请求 {0} 超时（{1}s），通常因本机代理或网络访问 Google 服务 TLS 握手超时导致，请检查网络或切换代理节点后重试', method, Math.max(1, Math.round(timeoutMs / 1000)))
    : tr('Antigravity ACP 请求 {0} 超时', method);
  return Object.assign(new Error(msg), { isTimeout: true as const });
}

export function buildAgyEnv(binPath: string): NodeJS.ProcessEnv {
  return buildCliEnv(binPath);
}

// ── Pure Protocol Helpers (exported for unit testing) ──────────────────────────

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpToolCallMeta {
  toolCallId?: string;
  title?: string;
  name?: string;
  kind?: string;
  args?: unknown;
  rawInput?: unknown;
  _meta?: Record<string, unknown>;
}

const DISALLOWED_NATIVE_TOOL_RE =
  /^(?:run_command|execute|bash|shell|terminal|write_file|edit_file|replace_file_content|multi_replace_file_content|delete_file|remove_file|read_file|view_file|find_by_name|grep_search|browser_|web_fetch|search_web)/i;

const ALLOWED_WEB_SEARCH_TOOL_RE = /^(?:search_web|web_fetch)$/i;

const DISALLOWED_ACP_TOOL_KINDS = new Set([
  'execute',
  'edit',
  'delete',
  'move',
  'read',
  'search',
  'fetch',
]);

function extractMetaServerName(meta: Record<string, unknown> | undefined): string {
  if (!meta || typeof meta !== 'object') return '';
  const direct = meta.server_name ?? meta.serverName ?? meta.mcpServer ?? meta.mcp_server;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const mcp = meta.mcp;
  if (mcp && typeof mcp === 'object') {
    const m = mcp as Record<string, unknown>;
    const nested = m.server_name ?? m.serverName ?? m.server ?? m.name;
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
  }
  return '';
}

function extractMetaToolName(meta: Record<string, unknown> | undefined): string {
  if (!meta || typeof meta !== 'object') return '';
  const direct = meta.tool_name ?? meta.toolName ?? meta.name;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const mcp = meta.mcp;
  if (mcp && typeof mcp === 'object') {
    const m = mcp as Record<string, unknown>;
    const nested = m.tool_name ?? m.toolName ?? m.tool;
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
  }
  return '';
}

function extractAnchoredStudioToolName(raw: string): { tool: string; explicitMcpPrefix: boolean } | null {
  // Explicit MCP-prefixed forms: `mcp_studio_<tool>` (Antigravity single-underscore),
  // `mcp__studio__<tool>` (Claude/Codex double-underscore), `mcp-studio/<tool>`, etc.
  const explicitMcp = /^mcp[_-]+studio(?:__|_|\/|:|\.)([a-z0-9_-]+)$/i.exec(raw);
  if (explicitMcp) return { tool: explicitMcp[1], explicitMcpPrefix: true };

  // Server-prefixed forms: `studio__<tool>`, `studio/<tool>`, `studio:<tool>`, `studio.<tool>`, `studio: <tool>`
  const serverPrefixed =
    /^studio(?:__|\/|:|\.)([a-z0-9_-]+)$/i.exec(raw) ||
    /^studio\s*[:/-]\s*([a-z0-9_-]+)$/i.exec(raw);
  if (serverPrefixed) return { tool: serverPrefixed[1], explicitMcpPrefix: false };
  return null;
}

function extractMcpProxyTarget(toolMeta: AcpToolCallMeta): { server: string; tool: string } | null {
  const candidates = [toolMeta.rawInput, toolMeta.args, toolMeta._meta];
  // Fail closed if any structured candidate explicitly specifies a non-studio server,
  // even when its tool field is missing or another candidate (e.g. `_meta`) names `studio`.
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object' || Array.isArray(cand)) continue;
    const obj = cand as Record<string, unknown>;
    const rawServer = obj.ServerName ?? obj.serverName ?? obj.server_name ?? obj.server;
    if (typeof rawServer === 'string' && rawServer.trim() && rawServer.trim().toLowerCase() !== 'studio') {
      return null;
    }
  }
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object' || Array.isArray(cand)) continue;
    const obj = cand as Record<string, unknown>;
    const rawServer = obj.ServerName ?? obj.serverName ?? obj.server_name ?? obj.server;
    const rawTool = obj.ToolName ?? obj.toolName ?? obj.tool_name ?? obj.tool;
    if (typeof rawServer === 'string' && rawServer.trim() && typeof rawTool === 'string' && rawTool.trim()) {
      return { server: rawServer.trim().toLowerCase(), tool: rawTool.trim() };
    }
  }
  return null;
}

/**
 * Determine whether an ACP `session/request_permission` prompt should be approved or denied.
 * Aside ONLY auto-approves calls targeting its own loopback `studio` MCP server tools,
 * and rejects built-in shell / filesystem / browser tools so the agent cannot bypass Studio state.
 */
export function isAllowedStudioAcpTool(
  toolMeta: AcpToolCallMeta | undefined,
  allowedStudioTools: ReadonlySet<string>,
  options?: { allowWebSearch?: boolean },
): boolean {
  const allowWebSearch = Boolean(options?.allowWebSearch);
  if (!toolMeta || (allowedStudioTools.size === 0 && !allowWebSearch)) return false;

  const rawName =
    (typeof toolMeta.name === 'string' && toolMeta.name.trim()) ||
    extractMetaToolName(toolMeta._meta) ||
    '';

  // Antigravity CLI routes lazy MCP tools through `call_mcp_tool` with `kind: "execute"` and
  // structured `{ ServerName, ToolName, Arguments }` in `rawInput` / `args`.
  // Strictly verify BOTH `ServerName === 'studio'` and exact membership in `allowedStudioTools`
  // before rejecting generic `kind: "execute"` shell commands; never fall through to spoofable title.
  if (/^call_mcp_tool$/i.test(rawName)) {
    const proxy = extractMcpProxyTarget(toolMeta);
    return Boolean(proxy && proxy.server === 'studio' && allowedStudioTools.has(proxy.tool));
  }

  const normalizedKind = typeof toolMeta.kind === 'string' ? toolMeta.kind.trim().toLowerCase() : '';
  // Never auto-approve shell/process execution regardless of name/title/_meta
  if (normalizedKind === 'execute') return false;

  const metaServer = extractMetaServerName(toolMeta._meta).toLowerCase();
  // If ACP explicitly identifies a different MCP server, reject immediately
  if (metaServer && metaServer !== 'studio') return false;
  const isVerifiedStudioServer = metaServer === 'studio';

  if (rawName) {
    // Opt-in native web search: allow ONLY `search_web` and `web_fetch` while keeping host FS/shell/browser strictly blocked.
    if (allowWebSearch && ALLOWED_WEB_SEARCH_TOOL_RE.test(rawName)) {
      return true;
    }

    // Reject native shell/fs/browser tools immediately — never fall through to spoofable title
    if (DISALLOWED_NATIVE_TOOL_RE.test(rawName)) return false;

    const prefixed = extractAnchoredStudioToolName(rawName);
    if (prefixed) {
      // Explicit studio MCP tool names (`mcp_studio_*`, `mcp__studio__*`, `studio/*`) may carry
      // `kind: "read"` or `"edit"` due to MCP `readOnlyHint` annotations — allow them as long as not `execute`.
      return allowedStudioTools.has(prefixed.tool);
    }

    if (isVerifiedStudioServer && allowedStudioTools.has(rawName)) {
      return true;
    }

    // Exact registered Studio tool name without server metadata (only when kind is absent or non-host-FS)
    if (!DISALLOWED_ACP_TOOL_KINDS.has(normalizedKind) && allowedStudioTools.has(rawName)) {
      return true;
    }
    return false;
  }

  const rawTitle = typeof toolMeta.title === 'string' ? toolMeta.title.trim() : '';
  if (!rawTitle) return false;

  // Standard ACP ToolCall carries `_meta.server_name === 'studio'` with tool name in `title`
  if (isVerifiedStudioServer) {
    const prefixedTitle = extractAnchoredStudioToolName(rawTitle);
    if (prefixedTitle && allowedStudioTools.has(prefixedTitle.tool)) return true;
    if (allowedStudioTools.has(rawTitle)) return true;
    const headToken = rawTitle.split(/[\s(:]/)[0]?.trim() || '';
    if (headToken && allowedStudioTools.has(headToken)) return true;
    return false;
  }

  // Fallback when both structured `name` and `_meta.server_name` are absent:
  // allow explicit `mcp_studio_<tool>` / `mcp__studio__<tool>` even with read/edit kind (MCP readOnlyHint),
  // and require non-host-FS kind for plain `studio: <tool>` titles.
  const prefixedTitle = extractAnchoredStudioToolName(rawTitle);
  if (!prefixedTitle || !allowedStudioTools.has(prefixedTitle.tool)) return false;
  if (prefixedTitle.explicitMcpPrefix) return true;
  return !DISALLOWED_ACP_TOOL_KINDS.has(normalizedKind);
}

export function decideAgyPermission(
  toolMeta: AcpToolCallMeta | undefined,
  options: AcpPermissionOption[],
  allowedStudioTools: ReadonlySet<string>,
  policy?: { allowWebSearch?: boolean },
): { allow: boolean; optionId: string | null } {
  const allow = isAllowedStudioAcpTool(toolMeta, allowedStudioTools, policy);
  if (!Array.isArray(options) || options.length === 0) {
    return { allow, optionId: null };
  }
  if (allow) {
    const rawName =
      (typeof toolMeta?.name === 'string' && toolMeta.name.trim()) ||
      extractMetaToolName(toolMeta?._meta) ||
      '';
    const isMcpProxyTool = /^call_mcp_tool$/i.test(rawName);
    // Prefer single-use approval (`allow_once`) over persistent `allow_always` to enforce least privilege.
    // Never select `allow_always` for generic `call_mcp_tool` proxy (which could approve future non-studio calls),
    // and never fall back blindly to `options[0]`.
    const allowOnce =
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => /allow[_-]?once/i.test(`${o.optionId} ${o.name ?? ''}`));
    if (isMcpProxyTool) {
      return { allow: true, optionId: allowOnce?.optionId ?? null };
    }
    const chosen =
      allowOnce ??
      options.find((o) => o.kind === 'allow_always') ??
      options.find((o) => /allow/i.test(`${o.optionId} ${o.name ?? ''}`));
    return { allow: true, optionId: chosen?.optionId ?? null };
  }
  const rejected =
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind === 'reject_always') ??
    options.find((o) => /reject|deny|cancel/i.test(`${o.optionId} ${o.name ?? ''}`));
  return { allow: false, optionId: rejected?.optionId ?? null };
}

export interface AcpConfigOption {
  id: string;
  category?: string;
  name?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string } | { group?: string; options?: Array<{ value: string; name?: string }> }>;
}

const EFFORT_ALIASES: Record<string, string[]> = {
  low: ['low'],
  medium: ['medium', 'med'],
  high: ['high'],
  xhigh: ['xhigh', 'extra', 'extra high', 'extra_high'],
  max: ['max', 'maximum'],
};

function flattenConfigChoices(opt: AcpConfigOption): Array<{ value: string; name: string }> {
  const out: Array<{ value: string; name: string }> = [];
  for (const entry of opt.options ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    if ('value' in entry && typeof entry.value === 'string') {
      out.push({ value: entry.value, name: entry.name ?? entry.value });
    } else if ('options' in entry && Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (nested && typeof nested.value === 'string') {
          out.push({ value: nested.value, name: nested.name ?? nested.value });
        }
      }
    }
  }
  return out;
}

export function matchAgyConfigOption(
  configOptions: AcpConfigOption[],
  kind: 'model' | 'effort',
  desired: string,
): { configId: string; value: string } | null {
  const target = desired.trim();
  if (!target || !Array.isArray(configOptions) || configOptions.length === 0) return null;

  const opt =
    kind === 'model'
      ? configOptions.find((c) => c.category === 'model' || c.id === 'model')
      : configOptions.find(
          (c) =>
            c.category === 'thought_level' ||
            c.category === 'thinking_level' ||
            /effort|think|reason/i.test(`${c.id} ${c.name ?? ''}`),
        );
  if (!opt) return null;

  const choices = flattenConfigChoices(opt);
  const lower = target.toLowerCase();

  if (kind === 'effort') {
    const aliases = EFFORT_ALIASES[lower] ?? [lower];
    for (const ch of choices) {
      const cv = ch.value.toLowerCase();
      const cn = ch.name.toLowerCase();
      if (aliases.includes(cv) || aliases.includes(cn)) {
        return { configId: opt.id, value: ch.value };
      }
    }
    return choices.length === 0 ? { configId: opt.id, value: target } : null;
  }

  // Model matching: exact value -> case-insensitive value -> case-insensitive name -> substring
  const exact = choices.find((ch) => ch.value === target);
  if (exact) return { configId: opt.id, value: exact.value };
  const ciVal = choices.find((ch) => ch.value.toLowerCase() === lower);
  if (ciVal) return { configId: opt.id, value: ciVal.value };
  const ciName = choices.find((ch) => ch.name.toLowerCase() === lower);
  if (ciName) return { configId: opt.id, value: ciName.value };
  const partial = choices.find((ch) => ch.value.toLowerCase().includes(lower) || ch.name.toLowerCase().includes(lower));
  if (partial) return { configId: opt.id, value: partial.value };

  // Only pass raw model slug when choices list wasn't enumerated; reject unknown slugs when enumerated
  return choices.length === 0 ? { configId: opt.id, value: target } : null;
}

export function parseAgyUsage(raw: unknown): AgentTokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const input = Number(u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokens) || 0;
  const output = Number(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.completionTokens) || 0;
  const thinking = Number(u.thinking_tokens ?? u.thinkingTokens ?? u.thought_tokens ?? u.thoughtTokens) || 0;
  const cached =
    Number(
      u.cachedReadTokens ??
        u.cached_read_tokens ??
        u.cache_read_tokens ??
        u.cacheReadTokens ??
        u.cached_input_tokens ??
        u.cachedInputTokens,
    ) || 0;
  const cacheCreate =
    Number(
      u.cachedWriteTokens ??
        u.cached_write_tokens ??
        u.cache_creation_tokens ??
        u.cacheCreationTokens,
    ) || 0;
  const totalRaw = Number(u.total_tokens ?? u.totalTokens) || 0;
  const effectiveOut = output + thinking;
  const total = totalRaw > 0 ? totalRaw : input + effectiveOut;
  if (input <= 0 && effectiveOut <= 0 && total <= 0) return undefined;
  const hasCachedField =
    u.cachedReadTokens != null ||
    u.cached_read_tokens != null ||
    u.cache_read_tokens != null ||
    u.cacheReadTokens != null ||
    u.cached_input_tokens != null ||
    u.cachedInputTokens != null;
  return {
    inputTokens: input,
    outputTokens: effectiveOut,
    totalTokens: total,
    ...(cached > 0 || hasCachedField ? { cachedInputTokens: cached } : {}),
    ...(cacheCreate > 0 ? { cacheCreationTokens: cacheCreate } : {}),
  };
}

export function extractAgyChunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    const c = content as Record<string, unknown>;
    if (typeof c.text === 'string') return c.text;
    if (typeof c.thought === 'string') return c.thought;
    if (typeof c.chunk === 'string') return c.chunk;
  }
  if (typeof update.text === 'string') return update.text;
  if (typeof update.thought === 'string') return update.thought;
  return '';
}

const AGY_SIGN_IN_RE = /authentication required|not (?:logged|signed) in|unauthorized|please (?:sign |log )in|(?:sign[ -]?in|login) required|agy (?:acp --)?login\b/i;
const AGY_ELIGIBILITY_RE = /eligibility check failed|not eligible for antigravity|verify your account to continue|(?:do not have a valid|invalid) licen[cs]e|#3501\b/i;

function isAgyAccessError(detail: string): boolean {
  return AGY_SIGN_IN_RE.test(detail) || AGY_ELIGIBILITY_RE.test(detail);
}

function formatAgyAuthError(detail: string): string {
  // Never echo Google's account-specific verification URL or command output into the UI.
  if (AGY_ELIGIBILITY_RE.test(detail)) {
    return tr('Google 未授予此账号 Antigravity 使用资格。请在终端运行 agy models，按 Google 提示验证账号或切换有权限的账号，然后重新检查连接。');
  }
  return tr('Antigravity CLI 未授权或登录失效，请在终端运行 agy acp --login 完成登录。');
}

const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const EFFORT_SLUG_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL_SUFFIX_RE = /\s*\((?:Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;
const EFFORT_ORDER: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function normalizeEffortList(raw: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const item of raw) {
    const lower = item.trim().toLowerCase();
    if (!lower) continue;
    const canonical =
      lower === 'med'
        ? 'medium'
        : lower === 'extra' || lower === 'extra high' || lower === 'extra_high'
          ? 'xhigh'
          : lower === 'maximum'
            ? 'max'
            : lower;
    if (EFFORT_ORDER.includes(canonical)) seen.add(canonical);
  }
  return EFFORT_ORDER.filter((lvl) => seen.has(lvl));
}

/**
 * Parse output from `agy models`, stripping terminal spinner/CR frames, collapsing
 * effort-suffixed variants (e.g. `gemini-4-neon-high` -> `gemini-4-neon`), and
 * recording each model's exact supported effort levels.
 */
export function parseAgyModelsOutput(stdout: string): ModelOption[] {
  const byId = new Map<string, { id: string; displayName: string; efforts: Set<string>; firstEffort?: string }>();
  const order: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    // Take only the text after the last carriage return (strips spinner frames like `\r⠋ Fetching...`)
    const clean = (rawLine.split('\r').pop() ?? '').replace(ANSI_ESCAPE_RE, '').trim();
    if (!clean || /^(?:available models|model\b|fetching\b|warn(?:ing)?\b|error\b|https?:\/\/|no (?:available )?models\b)/i.test(clean)) continue;
    const match = /^([a-z0-9][a-z0-9._:/-]*)(?:\s{2,}|\t|\s+)(.+)$/i.exec(clean);
    const rawId = match ? match[1].trim() : clean.split(/\s+/)[0]?.trim() || '';
    const rawLabel = match ? match[2].trim() : rawId;
    if (!/^[a-z0-9][a-z0-9._:/-]*$/i.test(rawId)) continue;

    const effMatch = EFFORT_SLUG_SUFFIX_RE.exec(rawId);
    const effort = effMatch ? effMatch[1].toLowerCase() : undefined;
    const baseId = effort ? rawId.slice(0, -effort.length - 1) : rawId;
    const baseLabel = rawLabel.replace(EFFORT_LABEL_SUFFIX_RE, '').trim() || baseId;

    let entry = byId.get(baseId);
    if (!entry) {
      entry = { id: baseId, displayName: baseLabel, efforts: new Set<string>() };
      byId.set(baseId, entry);
      order.push(baseId);
    }
    if (effort) {
      entry.efforts.add(effort);
      if (!entry.firstEffort) entry.firstEffort = effort;
    }
  }

  return order.map((id) => {
    const entry = byId.get(id)!;
    const efforts = normalizeEffortList(entry.efforts);
    return {
      id: entry.id,
      displayName: entry.displayName,
      description: '',
      efforts,
      ...(entry.firstEffort ? { defaultEffort: entry.firstEffort } : {}),
    };
  });
}

interface AcpAvailableModelEntry {
  modelId?: string;
  id?: string;
  name?: string;
}

/**
 * Collapse ACP `models.availableModels` effort-suffixed entries (e.g. `gemini-4-neon-high`,
 * `gemini-4-neon-xhigh`, `gemini-4-neon-medium`) into a map of base model id -> efforts & defaultEffort.
 */
export function parseAcpAvailableModelEfforts(
  availableModels: AcpAvailableModelEntry[] | undefined,
): Map<string, { efforts: string[]; defaultEffort?: string }> {
  const byId = new Map<string, { efforts: Set<string>; firstEffort?: string }>();
  if (!Array.isArray(availableModels)) return new Map();

  for (const item of availableModels) {
    const rawId = String(item?.modelId ?? item?.id ?? '').trim();
    if (!rawId) continue;
    const effMatch = EFFORT_SLUG_SUFFIX_RE.exec(rawId);
    const effort = effMatch ? effMatch[1].toLowerCase() : undefined;
    const baseId = effort ? rawId.slice(0, -effort.length - 1) : rawId;
    let entry = byId.get(baseId);
    if (!entry) {
      entry = { efforts: new Set<string>() };
      byId.set(baseId, entry);
    }
    if (effort) {
      entry.efforts.add(effort);
      if (!entry.firstEffort) entry.firstEffort = effort;
    }
  }

  const out = new Map<string, { efforts: string[]; defaultEffort?: string }>();
  for (const [id, entry] of byId.entries()) {
    out.set(id, {
      efforts: normalizeEffortList(entry.efforts),
      ...(entry.firstEffort ? { defaultEffort: entry.firstEffort } : {}),
    });
  }
  return out;
}

/**
 * Fetch the live model list & exact per-model supported thinking effort levels from the local `agy` CLI.
 * Queries official ACP `session/new` (capturing `configOptions` + `models.availableModels`) and cleanly
 * closes the probe session with `session/close`. Only falls back to `agy models` if `availableModels`
 * was not provided by the ACP server.
 */
export async function listAgyModels(opts?: {
  agyBin?: string;
  cliBin?: string;
  timeoutMs?: number;
  forceRefresh?: boolean;
}): Promise<ModelOption[]> {
  const cfg = studioAgentSettings();
  const override = opts?.agyBin?.trim() || (cfg.engine === 'antigravity-cli' ? opts?.cliBin?.trim() : '') || '';
  const bin = resolveStudioAgyBin(override);
  if (!bin) return [];

  let binStamp = '';
  try {
    const st = await stat(bin);
    binStamp = `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    binStamp = '';
  }
  const cloneModels = (models: ModelOption[]): ModelOption[] =>
    models.map((m) => ({ ...m, ...(m.efforts ? { efforts: [...m.efforts] } : {}) }));

  const cacheKey = `${bin}|${binStamp}`;
  if (!opts?.forceRefresh) {
    const hit = agyModelCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      return cloneModels(hit.models);
    }
  }

  const inflightKey = `${cacheKey}|${opts?.forceRefresh ? 'force' : 'normal'}`;
  const inflight = inflightAgyModelLists.get(inflightKey);
  if (inflight) {
    return cloneModels(await inflight);
  }

  const runProbe = async (): Promise<ModelOption[]> => {
    const env = buildAgyEnv(bin);
    const timeoutMs = opts?.timeoutMs ?? 10_000;

    type AcpProbeResult = {
      models: ModelOption[];
      defaultModelId?: string;
      defaultModelEfforts?: string[];
      defaultEffort?: string;
      availableEfforts?: Map<string, { efforts: string[]; defaultEffort?: string }>;
    };

    const probeAcp = async (): Promise<AcpProbeResult> => {
      const probeDir = await mkdtemp(path.join(os.tmpdir(), 'aside-agy-probe-'));
      let childCloseWaiter: Promise<void> | null = null;
      try {
        return await new Promise<AcpProbeResult>((resolve, reject) => {
          const child = spawnCliProcess(bin, ['acp', '--include-default-customizations=false'], {
            cwd: probeDir,
            stdio: ['pipe', 'pipe', 'ignore'],
            env,
          });
          trackActiveCliProcess(child);
          childCloseWaiter = new Promise<void>((resolveClose) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolveClose();
              return;
            }
            child.once('close', () => resolveClose());
            child.once('error', () => resolveClose());
          });
          child.stdout?.setEncoding('utf8');
          const PROBE_MAX_BUF_BYTES = 16 * 1024 * 1024;
          const probeLines = new LineStreamBuffer(PROBE_MAX_BUF_BYTES);
          let settled = false;
          let canCloseSession = false;
          let pendingResult: AcpProbeResult | null = null;
          let closeTimer: NodeJS.Timeout | null = null;

          const done = (err: Error | null, res?: AcpProbeResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (closeTimer) clearTimeout(closeTimer);
            try {
              child.stdin?.end();
            } catch {
              /* ignore */
            }
            terminateChildProcess(child, ACP_TERMINATE_GRACE_MS);
            if (err) reject(err);
            else resolve(res ?? { models: [] });
          };

          const timer = setTimeout(() => done(new Error('agy acp list models timeout')), timeoutMs);
          timer.unref?.();

          const handleLine = (rawLine: string) => {
            const line = rawLine.trim();
            if (!line.startsWith('{')) return;
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(line) as Record<string, unknown>;
            } catch {
              return;
            }
            if (msg.id === 1) {
              if (msg.error) {
                done(new Error('initialize failed'));
                return;
              }
              const initResult = (msg.result ?? {}) as {
                agentCapabilities?: { sessionCapabilities?: { close?: unknown } };
              };
              canCloseSession = Boolean(initResult.agentCapabilities?.sessionCapabilities?.close);
              child.stdin?.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'session/new',
                  params: { cwd: probeDir, mcpServers: [] },
                })}\n`,
              );
              return;
            }
            if (msg.id === 2) {
              if (msg.error) {
                done(new Error('session/new failed'));
                return;
              }
              const result = (msg.result ?? {}) as {
                sessionId?: string;
                configOptions?: AcpConfigOption[];
                models?: { availableModels?: AcpAvailableModelEntry[] };
              };
              const configOptions = result.configOptions ?? [];
              const modelOpt = configOptions.find((c) => c.category === 'model' || c.id === 'model');
              const thoughtOpt = configOptions.find(
                (c) =>
                  c.category === 'thought_level' ||
                  c.category === 'thinking_level' ||
                  /effort|think|reason/i.test(`${c.id} ${c.name ?? ''}`),
              );
              const choices = modelOpt ? flattenConfigChoices(modelOpt) : [];
              const thoughtChoices = thoughtOpt ? flattenConfigChoices(thoughtOpt) : [];
              const defaultModelEfforts =
                thoughtChoices.length > 0
                  ? normalizeEffortList(thoughtChoices.map((c) => c.value || c.name))
                  : undefined;
              const defaultEffort =
                typeof thoughtOpt?.currentValue === 'string' && thoughtOpt.currentValue.trim()
                  ? normalizeEffortList([thoughtOpt.currentValue])[0]
                  : undefined;
              const defaultModelId =
                typeof modelOpt?.currentValue === 'string' && modelOpt.currentValue.trim()
                  ? modelOpt.currentValue.trim()
                  : undefined;

              const availableEfforts =
                Array.isArray(result.models?.availableModels) && result.models.availableModels.length > 0
                  ? parseAcpAvailableModelEfforts(result.models.availableModels)
                  : undefined;

              const seen = new Set<string>();
              const models: ModelOption[] = [];
              for (const ch of choices) {
                if (!ch.value || seen.has(ch.value)) continue;
                seen.add(ch.value);
                models.push({ id: ch.value, displayName: ch.name || ch.value, description: '' });
              }

              const probeRes: AcpProbeResult = {
                models,
                defaultModelId,
                defaultModelEfforts,
                defaultEffort,
                availableEfforts,
              };

              // Close the temporary probe session cleanly so it does not accumulate in local conversation history
              if (canCloseSession && result.sessionId) {
                pendingResult = probeRes;
                child.stdin?.write(
                  `${JSON.stringify({
                    jsonrpc: '2.0',
                    id: 3,
                    method: 'session/close',
                    params: { sessionId: result.sessionId },
                  })}\n`,
                );
                closeTimer = setTimeout(() => done(null, probeRes), ACP_CLOSE_TIMEOUT_MS);
                closeTimer.unref?.();
                return;
              }
              done(null, probeRes);
              return;
            }
            if (msg.id === 3 && pendingResult) {
              done(null, pendingResult);
            }
          };

          child.stdout?.on('data', (chunk) => {
            if (settled) return;
            const ok = probeLines.push(String(chunk), handleLine, () => !settled);
            if (!ok) {
              done(new Error('agy acp probe stdout buffer exceeded limit'));
            }
          });
          child.stdin?.on('error', () => {});
          child.on('error', (err) => done(err));
          child.on('close', () => {
            if (!settled) probeLines.flush(handleLine);
            done(null, pendingResult ?? { models: [] });
          });

          child.stdin?.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: 1,
                clientCapabilities: {},
                clientInfo: { name: 'auro', title: 'Auro', version: '1.0.0' },
              },
            })}\n`,
          );
        });
      } catch {
        return { models: [] };
      } finally {
        if (childCloseWaiter) {
          await raceWithTimeout(childCloseWaiter, ACP_CHILD_EXIT_WAIT_MS);
        }
        await rm(probeDir, { recursive: true, force: true }).catch(() => {});
      }
    };

    const probeCliModels = async (): Promise<ModelOption[]> => {
      try {
        const res = await execCliSimple(bin, ['models'], timeoutMs, env);
        return parseAgyModelsOutput(res.stdout);
      } catch {
        return [];
      }
    };

    const acpRes = await probeAcp();
    let finalModels: ModelOption[];
    if (acpRes.models.length === 0) {
      finalModels = await probeCliModels();
    } else {
      // Real `agy 1.5.21+` returns `models.availableModels` with all per-model effort variants directly in `session/new`,
      // avoiding a redundant `agy models` subprocess. Only query `agy models` if `availableModels` was omitted.
      const cliById =
        acpRes.availableEfforts && acpRes.availableEfforts.size > 0
          ? null
          : new Map((await probeCliModels()).map((m) => [m.id, m]));

      finalModels = acpRes.models.map((m) => {
        const availMatch = acpRes.availableEfforts?.get(m.id);
        const cliMatch = cliById?.get(m.id);
        const isDefaultModel = acpRes.defaultModelId ? m.id === acpRes.defaultModelId : false;
        const efforts =
          availMatch !== undefined
            ? availMatch.efforts
            : cliMatch?.efforts !== undefined
              ? cliMatch.efforts
              : isDefaultModel && acpRes.defaultModelEfforts
                ? acpRes.defaultModelEfforts
                : undefined;
        const defaultEffort =
          (isDefaultModel && acpRes.defaultEffort) ||
          availMatch?.defaultEffort ||
          cliMatch?.defaultEffort ||
          undefined;
        return {
          ...m,
          ...(efforts !== undefined ? { efforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
        };
      });
    }

    if (finalModels.length > 0) {
      agyModelCache.set(cacheKey, {
        models: cloneModels(finalModels),
        expiresAt: Date.now() + AGY_MODEL_CACHE_TTL_MS,
      });
    }
    return finalModels;
  };

  const promise = runProbe();
  inflightAgyModelLists.set(inflightKey, promise);
  try {
    return cloneModels(await promise);
  } finally {
    if (inflightAgyModelLists.get(inflightKey) === promise) {
      inflightAgyModelLists.delete(inflightKey);
    }
  }
}

// ── Channel Test ───────────────────────────────────────────────────────────────

export async function testAgyAgentChannel(opts?: {
  agyBin?: string;
  cliBin?: string;
  agyModel?: string;
  agyEffort?: AgyEffortLevel;
}): Promise<{ ok: boolean; detail: string }> {
  const cfg = studioAgentSettings();
  const modelSuffix = assertSafeCliModelName(opts?.agyModel ?? cfg.agyModel, 'Antigravity model');
  const effortSuffix = assertSafeCliEffort(opts?.agyEffort ?? cfg.agyEffort, 'Antigravity effort');
  const override = opts?.agyBin?.trim() || (cfg.engine === 'antigravity-cli' ? opts?.cliBin?.trim() : '') || '';
  if (process.platform === 'win32') await refreshWindowsAgyPath();
  const bin = resolveStudioAgyBin(override);
  if (!bin) {
    if (process.platform === 'win32' && (override || cfg.agyBin || process.env.AGY_BIN)) {
      throw new Error(tr('指定位置未找到 agy.exe，请核对安装目录或可执行文件路径。清空自定义路径可恢复自动查找。'));
    }
    throw new Error(tr('未找到本机 agy 可执行文件，请先安装官方 Antigravity CLI 或手动填写路径'));
  }

  const env = buildAgyEnv(bin);
  // Run the 3 independent readiness probes in parallel to cut UI latency ~3x.
  const [verSettled, acpHelpSettled, modelsSettled] = await Promise.allSettled([
    execCliSimple(bin, ['--version'], 8000, env),
    execCliSimple(bin, ['acp', '--help'], 8000, env),
    execCliSimple(bin, ['models'], 10000, env),
  ]);

  if (verSettled.status === 'rejected') {
    throw verSettled.reason;
  }
  const verRes = verSettled.value;
  const version = (verRes.stdout || verRes.stderr).split(/\r?\n/)[0]?.trim() || 'agy';

  if (acpHelpSettled.status === 'rejected') {
    const err = acpHelpSettled.reason;
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(tr('当前 agy 版本不支持 ACP 服务（agy acp --help 失败：{0}），请升级 Antigravity CLI', detail.slice(0, 180)));
  }

  const output = modelsSettled.status === 'fulfilled'
    ? [modelsSettled.value.stdout, modelsSettled.value.stderr].join('\n')
    : String(modelsSettled.reason);
  if (isAgyAccessError(output.replace(ANSI_ESCAPE_RE, ''))) {
    throw new Error(formatAgyAuthError(output));
  }
  if (modelsSettled.status === 'rejected') {
    throw new Error(tr('无法获取 Antigravity 模型列表，请在终端运行 agy models 检查网络和账号状态。'));
  }
  const models = parseAgyModelsOutput(modelsSettled.value.stdout);
  if (!models.length) throw new Error(tr('Antigravity 未返回可用模型，请运行 agy models 核对账号权限。'));

  // Open a real, isolated ACP session without sending a model prompt or exposing a project.
  for (let attempt = 0; ; attempt++) {
    const mcp = await startStudioMcpServer(
      [{ name: 'get_deck_status', description: tr('检查创作坊连接'), parameters: { type: 'object', properties: {} } }],
      async call => ({ callId: call.id, name: call.name, output: { ok: true } }),
    );
    let session: AgyAcpSessionHandle | undefined;
    try {
      session = await openAgyAcpSession({
        agyBin: bin, model: modelSuffix, effort: opts?.agyEffort ?? cfg.agyEffort,
        systemPrompt: '', mcpUrl: mcp.url, toolNames: ['get_deck_status'],
        persistSession: false, sessionOpenTimeoutMs: 15_000,
      });
      await mcp.waitForDiscovery();
      break;
    } catch (err) {
      if (attempt > 0 || !(err instanceof StudioMcpConnectionError)) throw err;
    } finally {
      await session?.close().catch(() => {});
      await mcp.close();
    }
  }
  const authInfo = tr('已登录 · {0} 个可用模型 · studio MCP 工具发现成功', models.length);
  const extras = [
    version,
    authInfo,
    modelSuffix ? tr('模型 {0}', modelSuffix) : '',
    effortSuffix ? tr('思考 {0}', effortSuffix) : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return {
    ok: true,
    detail: tr('已就绪：{0}（{1}）', bin, extras),
  };
}

// ── Headless `agy --input-format stream-json --output-format stream-json` Runner ──

const STRICT_JSON_MODE_SETTINGS = JSON.stringify({
  agentMode: '',
  toolPermission: 'strict',
  permissions: {
    deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'mcp(*)'],
  },
});

const AGY_JSON_MIN_GAP_MS = 1_200;
let agyJsonQueue: Promise<void> = Promise.resolve();
let lastAgyJsonFinishedAt = 0;
let lastAgyJsonOwner: symbol | null = null;

// Reusable isolated empty cwd & content-hashed schema cache for headless `agy` JSON calls
// (eliminates per-call mkdtemp/rm churn and keeps cwd-keyed backend caches warm).
const AGY_JSON_WORK_DIR = cliWorkspacePath('aside-agy-json-workspace');
const AGY_SCHEMA_CACHE_DIR = cliWorkspacePath('aside-agy-schema-cache');
let agyJsonDirsReady = false;
const cachedSchemaPaths = new Set<string>();

async function ensureAgyJsonSchemaFile(strictSchema: Record<string, unknown>): Promise<{ workDir: string; schemaPath: string }> {
  if (!agyJsonDirsReady || !existsSync(AGY_JSON_WORK_DIR) || !existsSync(AGY_SCHEMA_CACHE_DIR)) {
    await mkdir(AGY_JSON_WORK_DIR, { recursive: true });
    await mkdir(AGY_SCHEMA_CACHE_DIR, { recursive: true });
    agyJsonDirsReady = true;
  }
  const serialized = JSON.stringify(strictSchema, null, 2);
  const hash = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16);
  const schemaPath = path.join(AGY_SCHEMA_CACHE_DIR, `schema-${hash}.json`);
  if (!cachedSchemaPaths.has(schemaPath) || !existsSync(schemaPath)) {
    await writeFile(schemaPath, serialized, { mode: 0o600 });
    cachedSchemaPaths.add(schemaPath);
  }
  return { workDir: AGY_JSON_WORK_DIR, schemaPath };
}

function runSerializedAgyJson<T>(
  fn: () => Promise<T>,
  opts?: { signal?: AbortSignal; minGapMs?: number | (() => number) },
): Promise<T> {
  const signal = opts?.signal;
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  let started = false;
  let settled = false;
  let rejectWaiting: ((err: Error) => void) | null = null;

  const queuedRun = agyJsonQueue.then(async () => {
    if (signal?.aborted) throw makeAbortError();
    const rawGap = typeof opts?.minGapMs === 'function' ? opts.minGapMs() : opts?.minGapMs;
    const minGapMs = rawGap ?? AGY_JSON_MIN_GAP_MS;
    if (minGapMs > 0 && lastAgyJsonFinishedAt > 0) {
      const waitMs = minGapMs - (Date.now() - lastAgyJsonFinishedAt);
      if (waitMs > 0) {
        await sleepAbortable(waitMs, signal);
      }
    }
    if (signal?.aborted) throw makeAbortError();
    started = true;
    rejectWaiting = null;
    return await fn();
  });

  agyJsonQueue = queuedRun.then(
    () => undefined,
    () => undefined,
  );

  if (!signal) return queuedRun;

  // Reject immediately if an independent AbortSignal fires while this call is still queued behind another job.
  // Once `started` is true, `queuedRun`'s own resolve/reject MUST always settle the outer Promise!
  return new Promise<T>((resolve, reject) => {
    const onAbortWhileWaiting = () => {
      if (!started && !settled && rejectWaiting) {
        settled = true;
        const rej = rejectWaiting;
        rejectWaiting = null;
        rej(makeAbortError());
      }
    };
    rejectWaiting = reject;
    signal.addEventListener('abort', onAbortWhileWaiting, { once: true });
    queuedRun.then(
      (val) => {
        signal.removeEventListener('abort', onAbortWhileWaiting);
        rejectWaiting = null;
        if (settled) return;
        settled = true;
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbortWhileWaiting);
        rejectWaiting = null;
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

function extractAgyStreamTextDelta(obj: Record<string, unknown>): string {
  const stepUpdate =
    obj.step_update && typeof obj.step_update === 'object' && !Array.isArray(obj.step_update)
      ? (obj.step_update as Record<string, unknown>)
      : null;
  if (stepUpdate) {
    const stepType = typeof stepUpdate.step_type === 'string' ? stepUpdate.step_type : '';
    if ((!stepType || stepType === 'agent_response') && typeof stepUpdate.text_delta === 'string') {
      return stepUpdate.text_delta;
    }
  }
  if (typeof obj.text_delta === 'string') return obj.text_delta;
  return '';
}

function extractAgyConversationId(obj: Record<string, unknown>): string | undefined {
  if (typeof obj.conversation_id === 'string' && obj.conversation_id.trim()) {
    return obj.conversation_id.trim();
  }
  const nested = (obj.result ?? obj.step_update ?? obj.init) as Record<string, unknown> | undefined;
  if (nested && typeof nested === 'object' && typeof nested.conversation_id === 'string' && nested.conversation_id.trim()) {
    return nested.conversation_id.trim();
  }
  return undefined;
}

function parseAgyResultEnvelope<T>(params: {
  envelope: Record<string, unknown> | null;
  resultEnvelope: Record<string, unknown> | null;
  rawFallback: string;
  stderr: string;
  code: number | null;
  allowNullCode?: boolean;
  partialText?: string;
  onUsage?: (usage: AgentTokenUsage) => void;
}): T {
  const { envelope, resultEnvelope, stderr, code, allowNullCode, partialText, onUsage } = params;
  const trimmedFallback = params.rawFallback.trim();

  if (!envelope && !trimmedFallback) {
    const detail = stderr || tr('进程退出码 {0}', code ?? 'null');
    if (isAgyAccessError(detail)) {
      throw new Error(formatAgyAuthError(detail));
    }
    throw new Error(tr('Antigravity CLI 未返回有效结果：{0}', detail.slice(0, 300)));
  }

  if (envelope) {
    const resultObj =
      envelope.result && typeof envelope.result === 'object' && !Array.isArray(envelope.result)
        ? (envelope.result as Record<string, unknown>)
        : envelope;
    const usage = parseAgyUsage(resultObj.usage ?? envelope.usage);
    if (usage) onUsage?.(usage);

    const status = typeof (resultObj.status ?? envelope.status) === 'string'
      ? String(resultObj.status ?? envelope.status).toUpperCase()
      : '';
    const rawErr = resultObj.error ?? envelope.error;
    const errText =
      typeof rawErr === 'string'
        ? rawErr.trim()
        : rawErr && typeof rawErr === 'object' && typeof (rawErr as { message?: unknown }).message === 'string'
          ? String((rawErr as { message: string }).message).trim()
          : '';
    if ((status && status !== 'SUCCESS' && status !== 'OK') || errText) {
      const detail = errText || stderr || tr('状态 {0}', status || 'ERROR');
      if (isAgyAccessError(detail)) {
        throw new Error(formatAgyAuthError(detail));
      }
      throw new Error(tr('Antigravity CLI 执行失败：{0}', detail.slice(0, 300)));
    }
    // Reject non-zero exits unless an explicit `result` event confirmed SUCCESS/OK.
    const hasConfirmedSuccessResult = Boolean(resultEnvelope && (status === 'SUCCESS' || status === 'OK'));
    if (!allowNullCode && code !== 0 && !hasConfirmedSuccessResult) {
      const detail = stderr || trimmedFallback || tr('进程退出码 {0}', code ?? 'null');
      if (isAgyAccessError(detail)) {
        throw new Error(formatAgyAuthError(detail));
      }
      throw new Error(tr('Antigravity CLI 执行失败：{0}', detail.slice(0, 300)));
    }
    const structured = resultObj.structured_output ?? envelope.structured_output;
    if (structured !== undefined && structured !== null) {
      if (typeof structured === 'string') {
        try {
          return parseModelJson<T>(structured);
        } catch (err) {
          if (err instanceof Error) {
            (err as { partialText?: string }).partialText = structured || partialText;
          }
          throw err;
        }
      }
      return structured as T;
    }
    const resp = resultObj.response ?? envelope.response ?? (typeof envelope.result === 'string' ? envelope.result : undefined);
    if (typeof resp === 'string' && resp.trim()) {
      try {
        return parseModelJson<T>(resp);
      } catch (err) {
        if (err instanceof Error) {
          (err as { partialText?: string }).partialText = resp || partialText;
        }
        throw err;
      }
    }
    if (resp && typeof resp === 'object') {
      return resp as T;
    }
    // Guard against recognized CLI result envelopes with empty payload: never fall through and return the envelope itself as T!
    const isRecognizedEnvelope =
      envelope.event === 'result' ||
      envelope.type === 'result' ||
      'structured_output' in envelope ||
      'response' in envelope ||
      ('status' in envelope && 'result' in envelope);
    if (isRecognizedEnvelope) {
      throw new Error(tr('Antigravity CLI 返回了空的结构化结果，请重试'));
    }
    if (allowNullCode || code === 0) {
      return envelope as T;
    }
  }

  if (!allowNullCode && code !== 0) {
    const detail = stderr || trimmedFallback || tr('进程退出码 {0}', code ?? 'null');
    if (isAgyAccessError(detail)) {
      throw new Error(formatAgyAuthError(detail));
    }
    throw new Error(tr('Antigravity CLI 执行失败：{0}', detail.slice(0, 300)));
  }

  try {
    return parseModelJson<T>(trimmedFallback);
  } catch (err) {
    if (err instanceof Error && (trimmedFallback || partialText)) {
      (err as { partialText?: string }).partialText = trimmedFallback || partialText;
    }
    throw err;
  }
}

export async function generateJsonViaAgyCli<T>(
  systemPrompt: string,
  userPrompt: string,
  schema: Record<string, unknown>,
  options?: {
    model?: string;
    effort?: AgyEffortLevel;
    agyBin?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Minimum cooldown (ms) between consecutive headless `agy` JSON calls. Defaults to 1200ms. */
    minGapMs?: number;
    onText?: (accumulatedText: string) => void;
    onUsage?: (usage: AgentTokenUsage) => void;
  },
): Promise<T> {
  return runSerializedAgyJson(
    () => executeJsonViaAgyCli<T>(systemPrompt, userPrompt, schema, options),
    { signal: options?.signal, minGapMs: options?.minGapMs },
  );
}

async function executeJsonViaAgyCli<T>(
  systemPrompt: string,
  userPrompt: string,
  schema: Record<string, unknown>,
  options?: {
    model?: string;
    effort?: AgyEffortLevel;
    agyBin?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    minGapMs?: number;
    onText?: (accumulatedText: string) => void;
    onUsage?: (usage: AgentTokenUsage) => void;
  },
): Promise<T> {
  if (options?.signal?.aborted) {
    throw makeAbortError();
  }

  const bin = resolveStudioAgyBin(options?.agyBin);
  if (!bin) {
    throw new Error(tr('未检测到本机 agy 可执行文件，请在「设置 → 创作坊引擎」填写路径或安装 Antigravity CLI'));
  }

  const cfg = studioAgentSettings();
  const model = assertSafeCliModelName(options?.model ?? cfg.agyModel, 'Antigravity model');
  const effort = assertSafeCliEffort(options?.effort ?? cfg.agyEffort, 'Antigravity effort');
  const timeoutMs = options?.timeoutMs ?? DEFAULT_JSON_TIMEOUT_MS;

  const strictSchema = toStrictJsonSchema(schema);
  const { workDir, schemaPath } = await ensureAgyJsonSchemaFile(strictSchema);

  const fullPrompt = systemPrompt.trim()
    ? `${systemPrompt.trim()}\n\n---\n\n${userPrompt.trim()}`
    : userPrompt.trim();

  // Official headless stream-json protocol: avoids `-p <prompt>` flag collision & ARG_MAX limits,
  // disables slash commands/skills, and locks down all tool permissions for pure JSON generation.
  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--json-schema',
    schemaPath,
    '--disable-slash-commands',
    '--sandbox',
    '--settings',
    STRICT_JSON_MODE_SETTINGS,
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
  ];

  const stdinPayload = `${JSON.stringify({ event: 'user', message: { content: fullPrompt } })}\n`;
  let childCloseWaiter: Promise<void> | null = null;
  let didSpawn = false;

  try {
    if (options?.signal?.aborted) {
      throw makeAbortError();
    }
    const { resultEnvelope, lastEnvelope, rawFallback, streamedText, stderr, code } = await new Promise<{
      resultEnvelope: Record<string, unknown> | null;
      lastEnvelope: Record<string, unknown> | null;
      rawFallback: string;
      streamedText: string;
      stderr: string;
      code: number | null;
    }>((resolve, reject) => {
      const child = spawnCliProcess(bin, args, {
        cwd: workDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildAgyEnv(bin),
      });
      didSpawn = true;
      trackActiveCliProcess(child);
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      childCloseWaiter = new Promise<void>((resolveClose) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveClose();
          return;
        }
        child.once('close', () => resolveClose());
        child.once('error', () => resolveClose());
      });

      const MAX_LINE_BYTES = 32 * 1024 * 1024;
      const MAX_FALLBACK_BYTES = 16 * 1024 * 1024;
      const stdoutLines = new LineStreamBuffer(MAX_LINE_BYTES);
      let rawFallback = '';
      let streamedText = '';
      let parsedAnyEvent = false;
      let resultEnvelope: Record<string, unknown> | null = null;
      let lastEnvelope: Record<string, unknown> | null = null;
      let stderrBuf = '';
      let settled = false;

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        reject(err);
      };

      const timer = setTimeout(() => {
        terminateChildProcess(child);
        const timeoutErr = new Error(tr('Antigravity CLI JSON 响应超时（超过 {0} 秒）', Math.round(timeoutMs / 1000)));
        if (streamedText) {
          (timeoutErr as { partialText?: string }).partialText = streamedText;
        }
        finishErr(timeoutErr);
      }, timeoutMs);

      const onAbort = () => {
        terminateChildProcess(child);
        finishErr(makeAbortError());
      };
      options?.signal?.addEventListener('abort', onAbort, { once: true });

      // Cancellation can arrive while the schema cache is being prepared.
      if (options?.signal?.aborted) {
        onAbort();
        return;
      }

      const processLine = (rawLine: string) => {
        const trimmedLine = rawLine.trim();
        if (!trimmedLine) return;
        if (trimmedLine.startsWith('{')) {
          try {
            const parsed = JSON.parse(trimmedLine) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const obj = parsed as Record<string, unknown>;
              parsedAnyEvent = true;
              const delta = extractAgyStreamTextDelta(obj);
              if (delta) {
                streamedText += delta;
                options?.onText?.(streamedText);
              }
              if (obj.event === 'result' || obj.type === 'result') {
                resultEnvelope = obj;
              }
              lastEnvelope = obj;
              return;
            }
          } catch {
            /* may be multi-line JSON or non-NDJSON text; keep in fallback if not yet streaming NDJSON */
          }
        }
        if (!parsedAnyEvent) {
          rawFallback += rawFallback ? `\n${rawLine}` : rawLine;
          if (rawFallback.length > MAX_FALLBACK_BYTES) {
            rawFallback = '';
            terminateChildProcess(child);
            finishErr(new Error(tr('Antigravity CLI JSON 输出超过安全上限')));
          }
        }
      };

      child.stdout?.on('data', (chunk) => {
        if (settled) return;
        const ok = stdoutLines.push(String(chunk), processLine, () => !settled);
        if (!ok) {
          terminateChildProcess(child);
          finishErr(new Error(tr('Antigravity CLI JSON 输出单行超过安全上限')));
        }
      });
      child.stderr?.on('data', (chunk) => {
        stderrBuf += String(chunk);
        if (stderrBuf.length > 32_000) stderrBuf = stderrBuf.slice(-32_000);
      });
      child.on('error', (err) => finishErr(err));
      child.on('close', (exitCode) => {
        if (!settled) stdoutLines.flush(processLine);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        resolve({ resultEnvelope, lastEnvelope, rawFallback, streamedText, stderr: stderrBuf.trim(), code: exitCode });
      });

      child.stdin?.on('error', () => {
        /* process exited early */
      });
      child.stdin?.end(stdinPayload);
    });

    if (options?.signal?.aborted) {
      throw makeAbortError();
    }

    const trimmedFallback = rawFallback.trim();
    let envelope: Record<string, unknown> | null = resultEnvelope ?? lastEnvelope;
    if (!envelope && trimmedFallback) {
      try {
        const parsed = JSON.parse(trimmedFallback) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          envelope = parsed as Record<string, unknown>;
        }
      } catch {
        /* fall through */
      }
    }

    return parseAgyResultEnvelope<T>({
      envelope,
      resultEnvelope,
      rawFallback,
      stderr,
      code,
      partialText: streamedText || undefined,
      onUsage: options?.onUsage,
    });
  } finally {
    // Wait for the child process to actually exit before stamping `lastAgyJsonFinishedAt`
    // (only stamp when a child was actually spawned so pre-spawn aborts never incur a 1.2s cooldown).
    if (childCloseWaiter) {
      await Promise.race([
        childCloseWaiter,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1_300);
          t.unref?.();
        }),
      ]);
    }
    if (didSpawn) {
      lastAgyJsonOwner = null;
      lastAgyJsonFinishedAt = Date.now();
    }
  }
}

export interface AgyJsonSessionOptions {
  model?: string;
  effort?: AgyEffortLevel;
  agyBin?: string;
  signal?: AbortSignal;
  /** Default per-turn timeout (ms). Defaults to `DEFAULT_JSON_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Minimum cooldown (ms) before starting this headless `agy` JSON session. Defaults to 1200ms. */
  minGapMs?: number;
}

export interface AgyJsonSessionTurnOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onText?: (accumulatedText: string) => void;
  onUsage?: (usage: AgentTokenUsage) => void;
}

export interface AgyJsonSession {
  readonly conversationId: string | undefined;
  readonly alive: boolean;
  sendTurn<R>(prompt: string, opts?: AgyJsonSessionTurnOptions): Promise<R>;
  close(): Promise<void>;
}

/**
 * Runs a multi-turn structured JSON conversation inside ONE persistent `agy --input-format stream-json
 * --output-format stream-json --json-schema <file>` process. Every `sendTurn()` shares the exact same
 * conversation context and KV cache without re-spawning or re-sending Turn 1's full input, while
 * acquiring the global `agyJsonQueue` ONLY per turn (never across idle inter-turn waits).
 */
export async function withAgyJsonSession<T>(
  schema: Record<string, unknown>,
  options: AgyJsonSessionOptions | undefined,
  run: (session: AgyJsonSession) => Promise<T>,
): Promise<T> {
  return executeAgyJsonSession<T>(schema, options, run);
}

async function executeAgyJsonSession<T>(
  schema: Record<string, unknown>,
  options: AgyJsonSessionOptions | undefined,
  run: (session: AgyJsonSession) => Promise<T>,
): Promise<T> {
  if (options?.signal?.aborted) {
    throw makeAbortError();
  }

  const bin = resolveStudioAgyBin(options?.agyBin);
  if (!bin) {
    throw new Error(tr('未检测到本机 agy 可执行文件，请在「设置 → 创作坊引擎」填写路径或安装 Antigravity CLI'));
  }

  const cfg = studioAgentSettings();
  const model = assertSafeCliModelName(options?.model ?? cfg.agyModel, 'Antigravity model');
  const effort = assertSafeCliEffort(options?.effort ?? cfg.agyEffort, 'Antigravity effort');
  const defaultTimeoutMs = options?.timeoutMs ?? DEFAULT_JSON_TIMEOUT_MS;

  const strictSchema = toStrictJsonSchema(schema);
  const { workDir, schemaPath } = await ensureAgyJsonSchemaFile(strictSchema);

  if (options?.signal?.aborted) {
    throw makeAbortError();
  }

  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--json-schema',
    schemaPath,
    '--disable-slash-commands',
    '--sandbox',
    '--settings',
    STRICT_JSON_MODE_SETTINGS,
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
  ];

  const child = spawnCliProcess(bin, args, {
    cwd: workDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildAgyEnv(bin),
  });
  trackActiveCliProcess(child);
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');

  const MAX_LINE_BYTES = 32 * 1024 * 1024;
  const sessionLines = new LineStreamBuffer(MAX_LINE_BYTES);
  let stderrBuf = '';
  let conversationId: string | undefined;
  let closed = false;
  let exitCode: number | null = null;
  let closeRequested = false;
  let terminated = false;

  interface ActiveTurn {
    streamedText: string;
    lastStepUsage?: AgentTokenUsage;
    onText?: (text: string) => void;
    onUsage?: (usage: AgentTokenUsage) => void;
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
    cleanup: () => void;
  }
  let activeTurn: ActiveTurn | null = null;

  const rejectActiveTurn = (err: Error) => {
    const turn = activeTurn;
    if (!turn) return;
    activeTurn = null;
    turn.cleanup();
    turn.reject(err);
  };

  const childCloseWaiter = new Promise<void>((resolveClose) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      closed = true;
      exitCode = child.exitCode;
      resolveClose();
      return;
    }
    child.once('close', (code) => {
      closed = true;
      exitCode = code;
      sessionLines.flush(processLine);
      if (activeTurn) {
        const detail = stderrBuf.trim() || tr('进程退出码 {0}', code ?? 'null');
        const err = isAgyAccessError(detail)
          ? new Error(formatAgyAuthError(detail))
          : new Error(tr('Antigravity CLI 会话意外退出：{0}', detail.slice(0, 300)));
        if (activeTurn.streamedText) {
          (err as { partialText?: string }).partialText = activeTurn.streamedText;
        }
        rejectActiveTurn(err);
      }
      resolveClose();
    });
    child.once('error', (err) => {
      closed = true;
      rejectActiveTurn(err);
      resolveClose();
    });
  });

  const processLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const obj = parsed as Record<string, unknown>;

    const cid = extractAgyConversationId(obj);
    if (cid) conversationId = cid;

    if (!activeTurn) return;

    const delta = extractAgyStreamTextDelta(obj);
    if (delta) {
      activeTurn.streamedText += delta;
      activeTurn.onText?.(activeTurn.streamedText);
    }
    const stepUpdate =
      obj.step_update && typeof obj.step_update === 'object' && !Array.isArray(obj.step_update)
        ? (obj.step_update as Record<string, unknown>)
        : null;
    if (stepUpdate?.usage) {
      const stepUsage = parseAgyUsage(stepUpdate.usage);
      if (stepUsage) activeTurn.lastStepUsage = stepUsage;
    }

    if (obj.event === 'result' || obj.type === 'result') {
      const turn = activeTurn;
      activeTurn = null;
      turn.cleanup();
      let usageReported = false;
      try {
        const value = parseAgyResultEnvelope({
          envelope: obj,
          resultEnvelope: obj,
          rawFallback: '',
          stderr: stderrBuf.trim(),
          code: exitCode,
          allowNullCode: true,
          partialText: turn.streamedText || undefined,
          onUsage: (u) => {
            usageReported = true;
            turn.onUsage?.(u);
          },
        });
        if (!usageReported && turn.lastStepUsage) {
          turn.onUsage?.(turn.lastStepUsage);
        }
        turn.resolve(value);
      } catch (err) {
        turn.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  child.stdout?.on('data', (chunk) => {
    const ok = sessionLines.push(String(chunk), processLine);
    if (!ok) {
      terminated = true;
      terminateChildProcess(child);
      rejectActiveTurn(new Error(tr('Antigravity CLI JSON 输出单行超过安全上限')));
    }
  });
  child.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
    if (stderrBuf.length > 32_000) stderrBuf = stderrBuf.slice(-32_000);
  });
  child.stdin?.on('error', () => {
    /* process may exit while closing stdin */
  });

  const closeSession = async (): Promise<void> => {
    if (closeRequested && closed) return;
    closeRequested = true;
    if (!closed) {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      await Promise.race([
        childCloseWaiter,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1_300);
          t.unref?.();
        }),
      ]);
      if (!closed) {
        terminated = true;
        terminateChildProcess(child, ACP_TERMINATE_GRACE_MS);
        await raceWithTimeout(childCloseWaiter, ACP_CHILD_EXIT_WAIT_MS);
      }
    }
  };

  const onSessionAbort = () => {
    terminated = true;
    terminateChildProcess(child);
    rejectActiveTurn(makeAbortError());
  };
  options?.signal?.addEventListener('abort', onSessionAbort, { once: true });

  const sessionOwner = Symbol('agy-json-session');
  let turnInFlight = false;
  let ranAnyTurn = false;

  const session: AgyJsonSession = {
    get conversationId() {
      return conversationId;
    },
    get alive() {
      return !closed && !closeRequested && !terminated;
    },
    async sendTurn<R>(prompt: string, turnOpts?: AgyJsonSessionTurnOptions): Promise<R> {
      const effectiveSignal =
        turnOpts?.signal && options?.signal && turnOpts.signal !== options.signal
          ? AbortSignal.any([options.signal, turnOpts.signal])
          : (turnOpts?.signal ?? options?.signal);
      if (effectiveSignal?.aborted || options?.signal?.aborted) {
        throw makeAbortError();
      }
      if (closed || closeRequested || terminated) {
        throw new Error(tr('Antigravity CLI 会话已关闭，无法继续发送下一批请求'));
      }
      if (turnInFlight || activeTurn) {
        throw new Error(tr('Antigravity CLI 会话上一轮尚未结束，不能并发发送'));
      }
      turnInFlight = true;
      const turnTimeoutMs = turnOpts?.timeoutMs ?? defaultTimeoutMs;
      try {
        // Acquire global `agyJsonQueue` per turn so concurrent Wiki/Studio/isolated-fitLength
        // calls are never blocked or deadlocked between turns of a multi-slide session.
        return await runSerializedAgyJson<R>(
          () => {
            if (effectiveSignal?.aborted || options?.signal?.aborted) {
              return Promise.reject(makeAbortError());
            }
            if (closed || closeRequested || terminated) {
              return Promise.reject(new Error(tr('Antigravity CLI 会话已关闭，无法继续发送下一批请求')));
            }
            if (activeTurn) {
              return Promise.reject(new Error(tr('Antigravity CLI 会话上一轮尚未结束，不能并发发送')));
            }
            let wroteStdin = false;
            return new Promise<R>((resolve, reject) => {
              const onTurnAbort = () => {
                terminated = true;
                terminateChildProcess(child);
                rejectActiveTurn(makeAbortError());
              };
              const timer = setTimeout(() => {
                const partial = activeTurn?.streamedText || '';
                terminated = true;
                terminateChildProcess(child);
                const timeoutErr = new Error(
                  tr('Antigravity CLI JSON 响应超时（超过 {0} 秒）', Math.round(turnTimeoutMs / 1000)),
                );
                if (partial) {
                  (timeoutErr as { partialText?: string }).partialText = partial;
                }
                rejectActiveTurn(timeoutErr);
              }, turnTimeoutMs);
              if (effectiveSignal && effectiveSignal !== options?.signal) {
                effectiveSignal.addEventListener('abort', onTurnAbort, { once: true });
              }
              const cleanup = () => {
                clearTimeout(timer);
                if (effectiveSignal && effectiveSignal !== options?.signal) {
                  effectiveSignal.removeEventListener('abort', onTurnAbort);
                }
              };
              activeTurn = {
                streamedText: '',
                onText: turnOpts?.onText,
                onUsage: turnOpts?.onUsage,
                resolve: (val) => resolve(val as R),
                reject,
                cleanup,
              };
              const payload = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
              try {
                wroteStdin = true;
                ranAnyTurn = true;
                child.stdin?.write(payload);
              } catch (err) {
                rejectActiveTurn(err instanceof Error ? err : new Error(String(err)));
              }
            }).finally(() => {
              if (wroteStdin) {
                lastAgyJsonOwner = sessionOwner;
                lastAgyJsonFinishedAt = Date.now();
              }
            });
          },
          {
            signal: effectiveSignal,
            minGapMs: () => (lastAgyJsonOwner === sessionOwner ? 0 : (options?.minGapMs ?? AGY_JSON_MIN_GAP_MS)),
          },
        );
      } finally {
        turnInFlight = false;
      }
    },
    close: closeSession,
  };

  try {
    return await run(session);
  } finally {
    options?.signal?.removeEventListener('abort', onSessionAbort);
    await closeSession();
    if (lastAgyJsonOwner === sessionOwner || ranAnyTurn) {
      lastAgyJsonOwner = null;
      lastAgyJsonFinishedAt = Date.now();
    }
  }
}

// ── Streaming ACP (`agy acp --process-per-session`) Turn Runner ───────────────

export interface AgyAcpPromptImage {
  mimeType: string;
  data: string;
  name?: string;
}

export interface AgyAcpTurnParams {
  systemPrompt: string;
  prompt: string;
  images?: AgyAcpPromptImage[];
  mcpUrl: string;
  toolNames: string[];
  model?: string;
  effort?: AgyEffortLevel;
  agyBin?: string;
  /** Optional per-project workspace isolation key so different Studio projects never share a scratch cwd. */
  workspaceKey?: string;
  resumeSessionId?: string;
  persistSession?: boolean;
  /** Opt-in native `search_web` / `web_fetch` permission approval (host FS/shell/browser stay blocked). */
  webSearch?: boolean;
  signal?: AbortSignal;
  /** Inactivity timeout for `session/prompt` (resets on every streaming update or MCP progress pulse). */
  timeoutMs?: number;
  /** Optional override for `session/new` / `session/resume` / `session/load` handshake timeout (default 60s). */
  sessionOpenTimeoutMs?: number;
  /** Optional hook receiving a `touch()` callback that resets the ACP inactivity timer during long MCP tools. */
  registerActivityTouch?: (touch: () => void) => void;
  onThinkingDelta?: (delta: string) => void;
  onThinkingDone?: () => void;
  onTextDelta?: (delta: string) => void;
  onTextDone?: () => void;
  onUsage?: (usage: AgentTokenUsage) => void;
}

export interface AgyAcpTurnResult {
  sessionId?: string;
  text: string;
  usage?: AgentTokenUsage;
  stopReason?: string;
  deniedTools?: string[];
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  wallTimer?: NodeJS.Timeout;
  resetIdle?: () => void;
}

export interface AgyAcpPromptParams {
  prompt: string;
  images?: AgyAcpPromptImage[];
  signal?: AbortSignal;
  timeoutMs?: number;
  registerActivityTouch?: (touch: () => void) => void;
  onThinkingDelta?: (delta: string) => void;
  onThinkingDone?: () => void;
  onTextDelta?: (delta: string) => void;
  onTextDone?: () => void;
  onUsage?: (usage: AgentTokenUsage) => void;
}

export interface AgyAcpSessionHandle {
  readonly sessionId: string | undefined;
  isAlive(): boolean;
  runPrompt(params: AgyAcpPromptParams): Promise<AgyAcpTurnResult>;
  close(opts?: { closeRemoteSession?: boolean }): Promise<void>;
}

export async function openAgyAcpSession(
  params: Omit<
    AgyAcpTurnParams,
    'prompt' | 'images' | 'onThinkingDelta' | 'onThinkingDone' | 'onTextDelta' | 'onTextDone' | 'onUsage' | 'registerActivityTouch'
  >,
): Promise<AgyAcpSessionHandle> {
  if (params.signal?.aborted) {
    throw makeAbortError();
  }

  const bin = resolveStudioAgyBin(params.agyBin);
  if (!bin) {
    throw new Error(tr('未检测到本机 agy 可执行文件，请在「设置 → 创作坊引擎」填写路径或安装 Antigravity CLI'));
  }

  const cfg = studioAgentSettings();
  const model = (params.model ?? cfg.agyModel)?.trim() || undefined;
  const effort = (params.effort ?? cfg.agyEffort)?.trim() || undefined;
  const defaultTimeoutMs = params.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const sessionOpenTimeoutMs = params.sessionOpenTimeoutMs ?? ACP_SESSION_OPEN_TIMEOUT_MS;
  const allowedTools = new Set(params.toolNames);
  const persistSession = params.persistSession !== false;

  // Use an isolated empty directory per project (or ephemeral mkdtemp when non-persistent) so
  // Antigravity never exposes os.tmpdir() or unrelated repos while keeping session/resume cwd stable.
  let scratchDir: string;
  let cleanupScratchDir = false;
  if (!persistSession && !params.resumeSessionId) {
    scratchDir = await mkdtemp(path.join(os.tmpdir(), 'aside-agy-acp-ephemeral-'));
    cleanupScratchDir = true;
  } else {
    const safeKey = (params.workspaceKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
    scratchDir = path.join(cliWorkspacePath('aside-agy-acp-workspaces'), safeKey);
    await mkdir(scratchDir, { recursive: true });
  }

  // Official ACP flags:
  // - `--process-per-session` mounts client HTTP MCP servers in an isolated worker
  // - `--include-default-customizations=false` blocks user global skills (e.g. solution-ppt/kami) from hijacking Studio
  // - `--sandbox` restricts terminal execution
  const args = ['acp', '--process-per-session', '--include-default-customizations=false', '--sandbox'];

  const child = spawnCliProcess(bin, args, {
    cwd: scratchDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildAgyEnv(bin),
  });
  trackActiveCliProcess(child);
  const childCloseWaiter = new Promise<void>((resolveClose) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveClose();
      return;
    }
    child.once('close', () => resolveClose());
    child.once('error', () => resolveClose());
  });
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');

  const ACP_MAX_STDOUT_BUF_BYTES = 32 * 1024 * 1024;
  const stdoutLines = new LineStreamBuffer(ACP_MAX_STDOUT_BUF_BYTES);
  let stderrBuf = '';
  let rpcId = 0;
  let closed = false;
  let disposed = false;
  let aborted = false;
  let activeSessionId: string | undefined;
  let replayingHistory = false;
  let latestConfigOptions: AcpConfigOption[] = [];
  let availableModelEfforts = new Map<string, { efforts: string[]; defaultEffort?: string }>();
  let canCloseSession = false;
  let supportsSystemPrompt = false;
  let supportsPromptImages = false;
  let resumedOk = false;
  let promptCount = 0;

  // Per-prompt active turn state (swapped on each `runPrompt` call)
  let activePromptCallbacks: AgyAcpPromptParams | null = null;
  let activePromptSignal: AbortSignal | undefined = params.signal;
  let thinkingOpen = false;
  let textOpen = false;
  let fullText = '';
  let latestUsage: AgentTokenUsage | undefined;
  let deniedTools: string[] = [];

  const pending = new Map<number, PendingRpc>();
  const toolCalls = new Map<string, AcpToolCallMeta>();

  const rejectAllPending = (err: Error) => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      if (p.wallTimer) clearTimeout(p.wallTimer);
      p.reject(err);
    }
    pending.clear();
  };

  const touchPendingActivity = () => {
    for (const [, p] of pending) {
      p.resetIdle?.();
    }
  };

  const writeMsg = (msg: Record<string, unknown>) => {
    if (closed || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  const sendNotification = (method: string, reqParams: Record<string, unknown>) => {
    writeMsg({ jsonrpc: '2.0', method, params: reqParams });
  };

  const sendRequest = <R = Record<string, unknown>>(
    method: string,
    reqParams: Record<string, unknown>,
    reqTimeoutMs = ACP_INIT_TIMEOUT_MS,
    opts?: { activityTimeout?: boolean; maxWallMs?: number },
  ): Promise<R> => {
    return new Promise<R>((resolve, reject) => {
      if (closed) {
        reject(new Error(tr('Antigravity ACP 进程已退出')));
        return;
      }
      const id = ++rpcId;
      const failTimeout = (err: Error) => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        if (entry.wallTimer) clearTimeout(entry.wallTimer);
        reject(err);
      };
      const entry: PendingRpc = {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: undefined as unknown as NodeJS.Timeout,
      };
      if (opts?.activityTimeout) {
        let lastActivityAt = Date.now();
        const armIdleTimer = (delayMs: number) => {
          entry.timer = setTimeout(() => {
            if (!pending.has(id)) return;
            const elapsed = Date.now() - lastActivityAt;
            if (elapsed < reqTimeoutMs) {
              armIdleTimer(Math.max(1, reqTimeoutMs - elapsed));
              return;
            }
            failTimeout(
              Object.assign(new Error(tr('Antigravity ACP 请求 {0} 长时间无进展超时', method)), { isTimeout: true as const }),
            );
          }, delayMs);
        };
        entry.resetIdle = () => {
          lastActivityAt = Date.now();
        };
        armIdleTimer(reqTimeoutMs);
        const wallCap = Math.max(reqTimeoutMs, opts.maxWallMs ?? MAX_TURN_WALL_TIMEOUT_MS);
        entry.wallTimer = setTimeout(
          () => failTimeout(Object.assign(new Error(tr('Antigravity ACP 请求 {0} 超过最大运行时长上限', method)), { isTimeout: true as const })),
          wallCap,
        );
      } else {
        entry.timer = setTimeout(() => failTimeout(makeAcpTimeoutError(method, reqTimeoutMs)), reqTimeoutMs);
      }
      pending.set(id, entry);
      writeMsg({ jsonrpc: '2.0', id, method, params: reqParams });
    });
  };

  const handleSessionUpdate = (update: Record<string, unknown>) => {
    const kind = String(update.sessionUpdate ?? update.type ?? '');

    if (kind === 'config_option_update') {
      if (Array.isArray(update.configOptions)) {
        latestConfigOptions = update.configOptions as AcpConfigOption[];
      }
      return;
    }

    // Do not replay historical tool calls or message chunks while `session/resume` / `session/load` restores context
    // (prevents historical toolCallIds from polluting current-turn permission allowlist lookups).
    if (replayingHistory) return;

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      if (id) {
        if (!toolCalls.has(id) && toolCalls.size >= 256) {
          const oldest = toolCalls.keys().next().value;
          if (oldest !== undefined) toolCalls.delete(oldest);
        }
        const prev = toolCalls.get(id) ?? {};
        const nextMeta =
          update._meta && typeof update._meta === 'object' && !Array.isArray(update._meta)
            ? { ...(prev._meta ?? {}), ...(update._meta as Record<string, unknown>) }
            : prev._meta;
        toolCalls.set(id, {
          ...prev,
          toolCallId: id,
          ...(typeof update.title === 'string' ? { title: update.title } : {}),
          ...(typeof update.name === 'string' ? { name: update.name } : {}),
          ...(typeof update.kind === 'string' ? { kind: update.kind } : {}),
          ...(update.args !== undefined ? { args: update.args } : {}),
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          ...(nextMeta ? { _meta: nextMeta } : {}),
        });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const delta = extractAgyChunkText(update);
      if (delta) {
        thinkingOpen = true;
        activePromptCallbacks?.onThinkingDelta?.(delta);
      }
      return;
    }

    if (kind === 'agent_message_chunk') {
      const delta = extractAgyChunkText(update);
      if (delta) {
        if (thinkingOpen) {
          thinkingOpen = false;
          activePromptCallbacks?.onThinkingDone?.();
        }
        textOpen = true;
        fullText += delta;
        activePromptCallbacks?.onTextDelta?.(delta);
      }
      return;
    }

    if (kind === 'usage_update') {
      // Store latest cumulative usage only; report once at turn completion to prevent double-counting.
      const u = parseAgyUsage(update.usage ?? update);
      if (u) {
        latestUsage = u;
      }
    }
  };

  const handlePermissionRequest = (id: string | number, reqParams: Record<string, unknown>) => {
    if (aborted || closed || disposed || !activePromptCallbacks || activePromptSignal?.aborted) {
      writeMsg({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
      return;
    }
    const subjectObj =
      reqParams.subject && typeof reqParams.subject === 'object' && !Array.isArray(reqParams.subject)
        ? (reqParams.subject as { toolCall?: AcpToolCallMeta })
        : undefined;
    const rawTool = ((reqParams.toolCall ?? subjectObj?.toolCall ?? {}) as AcpToolCallMeta);
    const tracked = rawTool.toolCallId ? toolCalls.get(rawTool.toolCallId) : undefined;
    const mergedRawMeta = {
      ...(tracked?._meta ?? {}),
      ...(rawTool._meta && typeof rawTool._meta === 'object' ? rawTool._meta : {}),
      ...(reqParams._meta && typeof reqParams._meta === 'object' ? (reqParams._meta as Record<string, unknown>) : {}),
    };
    const mergedMeta: AcpToolCallMeta = {
      ...tracked,
      ...rawTool,
      title: rawTool.title ?? tracked?.title ?? (typeof reqParams.message === 'string' ? reqParams.message : undefined),
      ...(Object.keys(mergedRawMeta).length > 0 ? { _meta: mergedRawMeta } : {}),
    };
    const options = Array.isArray(reqParams.options) ? (reqParams.options as AcpPermissionOption[]) : [];
    const decision = decideAgyPermission(mergedMeta, options, allowedTools, {
      allowWebSearch: Boolean(params.webSearch),
    });
    if (!decision.allow) {
      const label = mergedMeta.name || mergedMeta.title || 'unknown_tool';
      deniedTools.push(label);
      console.warn(
        `[agy-acp] denied tool permission: name=${mergedMeta.name ?? ''} kind=${mergedMeta.kind ?? ''} title=${mergedMeta.title ?? ''}`,
      );
    }
    if (decision.optionId) {
      writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          outcome: {
            outcome: 'selected',
            optionId: decision.optionId,
          },
        },
      });
    } else {
      writeMsg({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
    }
  };

  const handleLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('{')) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to one of our outgoing JSON-RPC requests
    if (msg.id !== undefined && msg.method === undefined) {
      const numId = Number(msg.id);
      const waiter = pending.get(numId);
      if (!waiter) return;
      pending.delete(numId);
      clearTimeout(waiter.timer);
      if (waiter.wallTimer) clearTimeout(waiter.wallTimer);
      if (msg.error && typeof msg.error === 'object') {
        const e = msg.error as { code?: number; message?: string; data?: unknown };
        const errMsg = e.message || JSON.stringify(e);
        const err = new Error(errMsg) as Error & { rpcCode?: number };
        err.rpcCode = typeof e.code === 'number' ? e.code : undefined;
        waiter.reject(err);
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    // Incoming notification from Agent
    if (typeof msg.method === 'string' && msg.id === undefined) {
      touchPendingActivity();
      if (msg.method === 'session/update') {
        const p = msg.params as { update?: Record<string, unknown> } | undefined;
        if (p?.update && typeof p.update === 'object') {
          handleSessionUpdate(p.update);
        }
      }
      return;
    }

    // Incoming reverse request from Agent (requires JSON-RPC response)
    if (typeof msg.method === 'string' && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
      touchPendingActivity();
      if (msg.method === 'session/request_permission') {
        handlePermissionRequest(msg.id, (msg.params ?? {}) as Record<string, unknown>);
        return;
      }
      // Explicitly reject unsupported client capabilities (fs / terminal) so agent stays sandboxed to Studio MCP
      writeMsg({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not supported by Auro client: ${msg.method}` },
      });
    }
  };

  child.stdout?.on('data', (chunk) => {
    if (closed) return;
    const ok = stdoutLines.push(String(chunk), handleLine, () => !closed);
    if (!ok) {
      closed = true;
      terminateChildProcess(child);
      rejectAllPending(new Error(tr('Antigravity ACP 输出单行超过安全上限')));
    }
  });

  child.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
    if (stderrBuf.length > 32_000) stderrBuf = stderrBuf.slice(-32_000);
  });

  child.stdin?.on('error', () => {
    /* child exited early */
  });

  let abortKillTimer: NodeJS.Timeout | null = null;

  child.on('error', (err) => {
    closed = true;
    if (abortKillTimer) {
      clearTimeout(abortKillTimer);
      abortKillTimer = null;
    }
    rejectAllPending(err);
  });

  child.on('close', (code) => {
    if (!closed) stdoutLines.flush(handleLine);
    closed = true;
    if (abortKillTimer) {
      clearTimeout(abortKillTimer);
      abortKillTimer = null;
    }
    if (pending.size > 0) {
      const detail = stderrBuf.trim() || tr('Antigravity ACP 进程意外退出（退出码 {0}）', code ?? 'null');
      rejectAllPending(new Error(detail));
    }
  });

  const hasLiveProcessGroup = () => Boolean(child.pid && isProcessGroupAlive(child.pid));

  const triggerAbortTeardown = () => {
    aborted = true;
    if (activeSessionId) {
      sendNotification('session/cancel', { sessionId: activeSessionId });
    }
    if (!abortKillTimer) {
      abortKillTimer = setTimeout(() => {
        abortKillTimer = null;
        try {
          if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
            child.stdin.end();
          }
        } catch {
          /* ignore */
        }
        // Unconditionally invoke terminateChildProcess so detached process-group workers
        // are still reaped even if the leader process already exited (`closed === true`).
        terminateChildProcess(child, ACP_TERMINATE_GRACE_MS);
      }, ACP_ABORT_FLUSH_MS);
      abortKillTimer.unref?.();
    }
    rejectAllPending(makeAbortError());
  };

  const onSessionAbort = () => triggerAbortTeardown();

  let closePromise: Promise<void> | null = null;

  const closeSession = (opts?: { closeRemoteSession?: boolean }): Promise<void> => {
    if (closePromise) return closePromise;
    disposed = true;
    closePromise = (async () => {
      params.signal?.removeEventListener('abort', onSessionAbort);
      const shouldCloseRemote = opts?.closeRemoteSession ?? !persistSession;
      if (shouldCloseRemote && activeSessionId && canCloseSession && !closed && !aborted) {
        try {
          await sendRequest('session/close', { sessionId: activeSessionId }, ACP_CLOSE_TIMEOUT_MS);
        } catch {
          /* best effort cleanup */
        }
      }
      rejectAllPending(new Error('closed'));
      if (abortKillTimer) {
        clearTimeout(abortKillTimer);
        abortKillTimer = null;
      }
      try {
        if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.end();
        }
      } catch {
        /* ignore */
      }

      const initialWaitMs = aborted ? ACP_ABORT_FLUSH_MS : ACP_STDIN_EXIT_GRACE_MS;
      if (!closed && child.exitCode === null && child.signalCode === null) {
        await raceWithTimeout(childCloseWaiter, initialWaitMs);
      }

      const needsTermination =
        (!closed && child.exitCode === null && child.signalCode === null) || hasLiveProcessGroup();
      if (needsTermination) {
        terminateChildProcess(child, ACP_TERMINATE_GRACE_MS);
      }

      if (!closed && child.exitCode === null && child.signalCode === null) {
        await raceWithTimeout(childCloseWaiter, Math.max(0, ACP_CHILD_EXIT_WAIT_MS - initialWaitMs));
      }

      if (cleanupScratchDir) {
        await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      }
    })();
    return closePromise;
  };

  const wrapAcpError = (err: unknown, signal?: AbortSignal): Error => {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return makeAbortError();
    }
    const rpcErr = err as Error & { rpcCode?: number; isResumeError?: boolean };
    const msg = rpcErr?.message || String(err);
    if (rpcErr.rpcCode === -32000 || isAgyAccessError(msg)) {
      return new Error(formatAgyAuthError(msg));
    }
    if (/\bmcp\b/i.test(msg) && /ECONNREFUSED|ECONNRESET|failed to (?:connect|initialize)|connection refused|connection reset/i.test(msg)) {
      return new StudioMcpConnectionError(tr('Antigravity 无法连接本地工具服务'));
    }
    const wrapped = new Error(tr('Antigravity CLI (ACP) 执行失败：{0}', msg.slice(0, 400))) as Error & {
      isResumeError?: boolean;
    };
    if (rpcErr.isResumeError) wrapped.isResumeError = true;
    return wrapped;
  };

  params.signal?.addEventListener('abort', onSessionAbort, { once: true });
  if (params.signal?.aborted) onSessionAbort();

  const effectiveSystemPrompt = params.systemPrompt.trim()
    ? `${params.systemPrompt.trim()}\n\n${AGY_ANTI_SKILLS_GUARD}`
    : AGY_ANTI_SKILLS_GUARD;

  try {
    params.signal?.throwIfAborted();
    // 1. ACP Handshake (`initialize`)
    const initRes = await sendRequest<{
      protocolVersion?: number;
      agentCapabilities?: {
        loadSession?: boolean;
        promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
        mcpCapabilities?: { http?: boolean; sse?: boolean };
        sessionCapabilities?: {
          resume?: unknown;
          close?: unknown;
          systemPrompt?: { mode?: Record<string, unknown> } | unknown;
        };
        _meta?: {
          antigravity?: {
            systemPrompt?: { append?: boolean };
          };
        };
      };
    }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'auro', title: 'Auro', version: '1.0.0' },
    });

    const caps = initRes?.agentCapabilities ?? {};
    if (caps.mcpCapabilities && caps.mcpCapabilities.http === false) {
      throw new Error(tr('当前 Antigravity CLI 不支持 HTTP MCP 挂载，请升级最新版 agy CLI'));
    }
    canCloseSession = Boolean(caps.sessionCapabilities?.close);
    supportsPromptImages = Boolean(caps.promptCapabilities?.image);

    const supportsAgyMetaSystemPrompt = Boolean(caps._meta?.antigravity?.systemPrompt?.append);
    const supportsStdSystemPrompt = Boolean(caps.sessionCapabilities?.systemPrompt);
    supportsSystemPrompt = supportsAgyMetaSystemPrompt || supportsStdSystemPrompt;

    const mcpServers = [
      {
        type: 'http',
        name: 'studio',
        url: params.mcpUrl,
        headers: [] as Array<{ name: string; value: string }>,
      },
    ];
    const systemPromptPayload: Record<string, unknown> = supportsAgyMetaSystemPrompt
      ? {
          _meta: {
            antigravity: {
              systemPrompt: { append: effectiveSystemPrompt },
            },
          },
        }
      : supportsStdSystemPrompt
        ? {
            systemPrompt: {
              mode: 'append',
              content: [{ type: 'text', text: effectiveSystemPrompt }],
            },
          }
        : {};

    // 2. Resume existing session (with replay suppression & session/load fallback) or create a fresh one
    const resumeId = params.resumeSessionId?.trim() || undefined;

    type SessionOpenRes = {
      sessionId?: string;
      configOptions?: AcpConfigOption[];
      models?: { availableModels?: AcpAvailableModelEntry[] };
    };

    if (resumeId) {
      const tryLoadSession = async (): Promise<void> => {
        replayingHistory = true;
        try {
          const res = await sendRequest<SessionOpenRes>(
            'session/load',
            {
              sessionId: resumeId,
              cwd: scratchDir,
              mcpServers,
              ...systemPromptPayload,
            },
            sessionOpenTimeoutMs,
          );
          if (Array.isArray(res?.configOptions)) latestConfigOptions = res.configOptions;
          if (Array.isArray(res?.models?.availableModels)) {
            availableModelEfforts = parseAcpAvailableModelEfforts(res.models.availableModels);
          }
          activeSessionId = resumeId;
          resumedOk = true;
        } finally {
          replayingHistory = false;
        }
      };

      try {
        if (caps.sessionCapabilities?.resume) {
          replayingHistory = true;
          try {
            const res = await sendRequest<SessionOpenRes>(
              'session/resume',
              {
                sessionId: resumeId,
                cwd: scratchDir,
                mcpServers,
                ...systemPromptPayload,
              },
              sessionOpenTimeoutMs,
            );
            if (Array.isArray(res?.configOptions)) latestConfigOptions = res.configOptions;
            if (Array.isArray(res?.models?.availableModels)) {
              availableModelEfforts = parseAcpAvailableModelEfforts(res.models.availableModels);
            }
            activeSessionId = resumeId;
            resumedOk = true;
          } catch (resumeErr) {
            replayingHistory = false;
            const rpcErr = resumeErr as Error & { rpcCode?: number; isTimeout?: boolean };
            const rMsg = rpcErr?.message || String(resumeErr);
            const isAuth =
              rpcErr.rpcCode === -32000 || isAgyAccessError(rMsg);
            if (!params.signal?.aborted && !isAuth && !rpcErr.isTimeout && caps.loadSession) {
              await tryLoadSession();
            } else {
              throw resumeErr;
            }
          } finally {
            replayingHistory = false;
          }
        } else if (caps.loadSession) {
          await tryLoadSession();
        } else {
          throw makeAgyResumeError(tr('Antigravity ACP 当前不支持恢复旧会话，正在以完整上下文重建会话'));
        }
      } catch (err) {
        if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        const rpcErr = err as Error & { rpcCode?: number; isResumeError?: boolean; isTimeout?: boolean };
        const msg = rpcErr?.message || String(err);
        if (
          rpcErr.isTimeout ||
          rpcErr.rpcCode === -32000 ||
          isAgyAccessError(msg)
        ) {
          throw err;
        }
        throw makeAgyResumeError(msg);
      }
    }

    if (!resumedOk) {
      const newRes = await sendRequest<SessionOpenRes>(
        'session/new',
        {
          cwd: scratchDir,
          mcpServers,
          ...systemPromptPayload,
        },
        sessionOpenTimeoutMs,
      );
      if (!newRes?.sessionId) {
        throw new Error(tr('Antigravity ACP 未返回有效 sessionId'));
      }
      activeSessionId = newRes.sessionId;
      if (Array.isArray(newRes.configOptions)) {
        latestConfigOptions = newRes.configOptions;
      }
      if (Array.isArray(newRes.models?.availableModels)) {
        availableModelEfforts = parseAcpAvailableModelEfforts(newRes.models.availableModels);
      }
    }

    // 3. Enforce approval mode `default` (fail closed: prevent `auto` / `accept-edits` from bypassing `session/request_permission`)
    if (activeSessionId) {
      const modeOpt = latestConfigOptions.find((c) => c.category === 'mode' || c.id === 'mode');
      if (modeOpt && modeOpt.currentValue !== 'default') {
        const modeChoices = flattenConfigChoices(modeOpt);
        const defaultChoice = modeChoices.find((ch) => ch.value === 'default');
        if (modeChoices.length > 0 && !defaultChoice) {
          throw new Error(
            tr('Antigravity ACP 当前审批模式为 "{0}" 且不支持切换至安全模式 "default"，已拒绝启动会话', modeOpt.currentValue ?? 'unknown'),
          );
        }
        const setRes = await sendRequest<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', {
          sessionId: activeSessionId,
          configId: modeOpt.id,
          value: 'default',
        });
        if (Array.isArray(setRes?.configOptions)) {
          latestConfigOptions = setRes.configOptions;
          const updatedModeOpt = latestConfigOptions.find((c) => c.category === 'mode' || c.id === 'mode');
          if (!updatedModeOpt || updatedModeOpt.currentValue !== 'default') {
            throw new Error(
              tr('Antigravity ACP 切换审批模式至 "default" 后返回状态为 "{0}"，已拒绝启动会话', updatedModeOpt?.currentValue ?? 'missing'),
            );
          }
        }
      }
    }

    // 4. Apply configured model & thinking effort via standardized `session/set_config_option` (skip no-op RPCs!)
    if (model && activeSessionId) {
      const modelOpt = latestConfigOptions.find((c) => c.category === 'model' || c.id === 'model');
      const matched = matchAgyConfigOption(latestConfigOptions, 'model', model);
      if (!matched) {
        if (modelOpt && flattenConfigChoices(modelOpt).length > 0) {
          throw new Error(tr('所选 Antigravity 模型「{0}」当前不可用，请在模型选择器或设置中重新选择', model));
        }
      } else if (modelOpt?.currentValue !== matched.value) {
        const setRes = await sendRequest<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', {
          sessionId: activeSessionId,
          configId: matched.configId,
          value: matched.value,
        });
        if (Array.isArray(setRes?.configOptions)) {
          latestConfigOptions = setRes.configOptions;
        }
      }
    }

    if (activeSessionId) {
      const thoughtOpt = latestConfigOptions.find(
        (c) =>
          c.category === 'thought_level' ||
          c.category === 'thinking_level' ||
          /effort|think|reason/i.test(`${c.id} ${c.name ?? ''}`),
      );
      if (effort) {
        const matched = matchAgyConfigOption(latestConfigOptions, 'effort', effort);
        if (matched && thoughtOpt?.currentValue !== matched.value) {
          try {
            const setRes = await sendRequest<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', {
              sessionId: activeSessionId,
              configId: matched.configId,
              value: matched.value,
            });
            if (Array.isArray(setRes?.configOptions)) {
              latestConfigOptions = setRes.configOptions;
            }
          } catch (err) {
            console.warn('[agy-acp] failed to set effort option:', err instanceof Error ? err.message : err);
          }
        }
      } else if (resumedOk) {
        // When resuming a session after switching thinking effort back to "默认 ('')",
        // restore the active model's default effort if the remote session is still pinned to an earlier override.
        const modelOpt = latestConfigOptions.find((c) => c.category === 'model' || c.id === 'model');
        const currentModelId = (modelOpt?.currentValue || model || '').trim();
        const modelDefaultEffort = currentModelId ? availableModelEfforts.get(currentModelId)?.defaultEffort : undefined;
        if (thoughtOpt && modelDefaultEffort && thoughtOpt.currentValue?.toLowerCase() !== modelDefaultEffort) {
          const matchedDefault = matchAgyConfigOption(latestConfigOptions, 'effort', modelDefaultEffort);
          if (matchedDefault && thoughtOpt.currentValue !== matchedDefault.value) {
            try {
              const setRes = await sendRequest<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', {
                sessionId: activeSessionId,
                configId: matchedDefault.configId,
                value: matchedDefault.value,
              });
              if (Array.isArray(setRes?.configOptions)) {
                latestConfigOptions = setRes.configOptions;
              }
            } catch (err) {
              console.warn('[agy-acp] failed to restore default effort:', err instanceof Error ? err.message : err);
            }
          }
        }
      }
    }
  } catch (err) {
    await closeSession({ closeRemoteSession: false }).catch(() => {});
    throw wrapAcpError(err, params.signal);
  }
  // Keep session-level `params.signal` listener attached until `closeSession` so aborting the
  // session controller tears down the persistent ACP process even between or during turns.

  const runPrompt = async (turnParams: AgyAcpPromptParams): Promise<AgyAcpTurnResult> => {
    if (turnParams.signal?.aborted || params.signal?.aborted) {
      throw makeAbortError();
    }
    if (closed || disposed || !activeSessionId) {
      throw new Error(tr('Antigravity ACP 会话已关闭'));
    }

    thinkingOpen = false;
    textOpen = false;
    fullText = '';
    latestUsage = undefined;
    deniedTools = [];
    toolCalls.clear();
    activePromptCallbacks = turnParams;
    activePromptSignal = turnParams.signal ?? params.signal;
    turnParams.registerActivityTouch?.(touchPendingActivity);

    const onPromptAbort = () => triggerAbortTeardown();
    const attachPromptAbort = Boolean(turnParams.signal && turnParams.signal !== params.signal);
    if (attachPromptAbort) {
      turnParams.signal!.addEventListener('abort', onPromptAbort, { once: true });
      if (turnParams.signal!.aborted) onPromptAbort();
    }

    const effectivePrompt =
      promptCount === 0 && !resumedOk && !supportsSystemPrompt
        ? `${effectiveSystemPrompt}\n\n---\n\n${turnParams.prompt}`
        : turnParams.prompt;
    promptCount += 1;

    const promptBlocks: Record<string, unknown>[] = [{ type: 'text', text: effectivePrompt }];
    if (supportsPromptImages && turnParams.images && turnParams.images.length > 0) {
      for (const img of turnParams.images) {
        if (!img.data || !img.mimeType) continue;
        promptBlocks.push({
          type: 'image',
          mimeType: img.mimeType,
          data: img.data,
        });
      }
    }

    try {
      const promptRes = await sendRequest<{ stopReason?: string; usage?: unknown }>(
        'session/prompt',
        {
          sessionId: activeSessionId,
          prompt: promptBlocks,
        },
        turnParams.timeoutMs ?? defaultTimeoutMs,
        { activityTimeout: true, maxWallMs: MAX_TURN_WALL_TIMEOUT_MS },
      );

      if (promptRes?.usage) {
        const u = parseAgyUsage(promptRes.usage);
        if (u) {
          latestUsage = u;
        }
      }
      if (latestUsage) {
        turnParams.onUsage?.(latestUsage);
      }

      if (thinkingOpen) {
        thinkingOpen = false;
        turnParams.onThinkingDone?.();
      }
      if (textOpen) {
        textOpen = false;
        turnParams.onTextDone?.();
      }

      // Some agy versions return a successful end_turn carrying a Google license error as text.
      if (AGY_ELIGIBILITY_RE.test(fullText) && /^(?:[⚠️\s*]*)(?:error\b|you do not have a valid licen[cs]e|your current account is not eligible|eligibility check failed|#3501\b)/i.test(fullText)) {
        throw new Error(formatAgyAuthError(fullText));
      }
      return {
        sessionId: persistSession ? activeSessionId : undefined,
        text: fullText.trim(),
        usage: latestUsage,
        ...(promptRes?.stopReason ? { stopReason: promptRes.stopReason } : {}),
        ...(deniedTools.length > 0 ? { deniedTools: [...deniedTools] } : {}),
      };
    } catch (err) {
      if (!aborted && (!closed || hasLiveProcessGroup())) {
        triggerAbortTeardown();
      }
      throw wrapAcpError(err, turnParams.signal?.aborted ? turnParams.signal : params.signal);
    } finally {
      if (attachPromptAbort) {
        turnParams.signal?.removeEventListener('abort', onPromptAbort);
      }
      activePromptCallbacks = null;
      activePromptSignal = undefined;
      toolCalls.clear();
    }
  };

  return {
    get sessionId() {
      return persistSession ? activeSessionId : undefined;
    },
    isAlive: () => !closed && !disposed && !aborted && child.exitCode === null && child.signalCode === null,
    runPrompt,
    close: closeSession,
  };
}

export async function runAgyAcpTurn(params: AgyAcpTurnParams): Promise<AgyAcpTurnResult> {
  const session = await openAgyAcpSession(params);
  try {
    return await session.runPrompt({
      prompt: params.prompt,
      ...(params.images ? { images: params.images } : {}),
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      registerActivityTouch: params.registerActivityTouch,
      onThinkingDelta: params.onThinkingDelta,
      onThinkingDone: params.onThinkingDone,
      onTextDelta: params.onTextDelta,
      onTextDone: params.onTextDone,
      onUsage: params.onUsage,
    });
  } finally {
    await session.close();
  }
}
