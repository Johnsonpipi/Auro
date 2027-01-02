import { tr } from './i18n';
import * as crypto from 'crypto';
import { mkdir, readFile, unlink, writeFile } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { listAgyModels, testAgyAgentChannel } from './agy-cli';
import { testClaudeAgentChannel } from './claude-cli';
import {
  assertSafeCliEffort,
  assertSafeCliModelName,
  assertSafeCliSessionId,
  buildCliEnv,
  cliWorkspacePath,
  execCliSimple,
  IdleActivityWatchdog,
  LineStreamBuffer,
  makeAbortError,
  reapActiveCliProcesses,
  spawnCliProcess,
  terminateChildProcess,
  toStrictJsonSchema,
  trackActiveCliProcess,
} from './cli-runtime';
import type { AgentTokenUsage } from './llm-agent';
import { parseModelJson } from './llm-json';
import { resolveStudioCodexBin, studioAgentSettings } from './settings';
import type { AgyEffortLevel, CodexEffortLevel, ModelOption, StudioAgentEngine } from './types';

export { isReadOnlyStudioTool, startStudioMcpServer, type StudioMcpServerHandle } from './studio-mcp';

export {
  buildCliEnv,
  execCliSimple,
  reapActiveCliProcesses,
  spawnCliProcess,
  terminateChildProcess,
  toStrictJsonSchema,
  trackActiveCliProcess,
};

const DEFAULT_TURN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_JSON_TIMEOUT_MS = 4 * 60_000;

export async function testStudioAgentChannel(opts?: {
  engine?: StudioAgentEngine;
  cliBin?: string;
  codexModel?: string;
  codexEffort?: CodexEffortLevel;
  claudeBin?: string;
  claudeModel?: string;
  agyBin?: string;
  agyModel?: string;
  agyEffort?: AgyEffortLevel;
}): Promise<{ ok: boolean; detail: string }> {
  const cfg = studioAgentSettings();
  const engine = opts?.engine ?? cfg.engine;
  if (engine === 'builtin') {
    return { ok: true, detail: tr('当前使用内置 Agent Runtime') };
  }
  if (engine === 'claude-cli') {
    return testClaudeAgentChannel({
      claudeBin: opts?.claudeBin,
      cliBin: opts?.cliBin,
      claudeModel: opts?.claudeModel,
    });
  }
  if (engine === 'antigravity-cli') {
    return testAgyAgentChannel({
      agyBin: opts?.agyBin,
      cliBin: opts?.cliBin,
      agyModel: opts?.agyModel,
      agyEffort: opts?.agyEffort,
    });
  }

  const modelSuffix = assertSafeCliModelName(opts?.codexModel ?? cfg.codexModel, 'Codex model');
  const effortSuffix = assertSafeCliEffort(opts?.codexEffort ?? cfg.codexEffort, 'Codex effort');

  const bin = resolveStudioCodexBin(opts?.cliBin);
  if (!bin) {
    throw new Error(tr('未找到本机 codex 可执行文件，请先安装 Codex CLI 或手动填写路径'));
  }

  const [verOutcome, loginOutcome] = await Promise.allSettled([
    execCliSimple(bin, ['--version'], 8000),
    execCliSimple(bin, ['login', 'status'], 8000),
  ]);
  if (verOutcome.status === 'rejected') {
    throw verOutcome.reason;
  }
  const version = verOutcome.value.stdout || 'codex';

  let loginLine = '';
  if (loginOutcome.status === 'fulfilled') {
    const loginRes = loginOutcome.value;
    loginLine = (loginRes.stdout || loginRes.stderr).split(/\r?\n/)[0]?.trim() || 'Logged in';
  } else {
    if (!process.env.OPENAI_API_KEY?.trim()) {
      const detail = loginOutcome.reason instanceof Error ? loginOutcome.reason.message : String(loginOutcome.reason);
      throw new Error(tr('Codex CLI 尚未登录授权，请在终端运行 codex login（{0}）', detail));
    }
    loginLine = 'OPENAI_API_KEY';
  }

  const extras = [
    version,
    loginLine,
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

const CODEX_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

export function parseCodexModelsCache(raw: unknown): ModelOption[] {
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { models?: unknown[] }).models)
      ? (raw as { models: unknown[] }).models
      : [];
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const vis = typeof m.visibility === 'string' ? m.visibility.toLowerCase() : '';
    if (vis === 'hide' || vis === 'hidden') continue;
    const id = String(m.slug ?? m.id ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName = String(m.display_name ?? m.displayName ?? m.name ?? id).trim() || id;
    const description = typeof m.description === 'string' ? m.description.trim() : '';

    // Parse per-model supported reasoning effort levels & default effort from `~/.codex/models_cache.json`
    const rawLevels = m.supported_reasoning_levels ?? m.supportedReasoningLevels;
    let efforts: string[] | undefined;
    if (Array.isArray(rawLevels)) {
      const levelSet = new Set<string>();
      for (const lv of rawLevels) {
        const eff =
          typeof lv === 'string'
            ? lv.trim().toLowerCase()
            : lv && typeof lv === 'object' && typeof (lv as { effort?: unknown }).effort === 'string'
              ? String((lv as { effort: string }).effort).trim().toLowerCase()
              : '';
        if (eff && (CODEX_EFFORT_ORDER as readonly string[]).includes(eff)) {
          levelSet.add(eff);
        }
      }
      efforts = CODEX_EFFORT_ORDER.filter((lv) => levelSet.has(lv));
    }
    const rawDef = m.default_reasoning_level ?? m.defaultReasoningLevel;
    const defaultEffort =
      typeof rawDef === 'string' && (CODEX_EFFORT_ORDER as readonly string[]).includes(rawDef.trim().toLowerCase())
        ? rawDef.trim().toLowerCase()
        : undefined;

    out.push({
      id,
      displayName,
      description,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  return out;
}

export async function listCodexModels(): Promise<ModelOption[]> {
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  const cachePath = path.join(codexHome, 'models_cache.json');
  try {
    const raw = JSON.parse(await readFile(cachePath, 'utf8')) as unknown;
    return parseCodexModelsCache(raw);
  } catch {
    return [];
  }
}

export async function listStudioAgentModels(opts?: {
  engine?: StudioAgentEngine;
  cliBin?: string;
  agyBin?: string;
}): Promise<ModelOption[]> {
  const engine = opts?.engine ?? studioAgentSettings().engine;
  if (engine === 'antigravity-cli') {
    return listAgyModels({ agyBin: opts?.agyBin, cliBin: opts?.cliBin });
  }
  if (engine === 'codex-cli') {
    return listCodexModels();
  }
  return [];
}

// ── Isolated Non-Interactive `codex exec` Base Args ────────────────────────────

export function baseCodexExecArgs(
  model?: string,
  opts?: { ephemeral?: boolean; effort?: CodexEffortLevel; webSearch?: boolean },
): string[] {
  const args = [
    ...(opts?.webSearch ? ['--search'] : []),
    'exec',
    ...(opts?.ephemeral !== false ? ['--ephemeral'] : []),
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '-s',
    'read-only',
    '--disable',
    'shell_tool',
    '--disable',
    'apps',
    '--disable',
    'plugins',
  ];
  const m = assertSafeCliModelName(model, 'Codex model');
  if (m) {
    args.push('-m', m);
  }
  const eff = assertSafeCliEffort(opts?.effort, 'Codex effort');
  if (eff) {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(eff)}`);
  }
  return args;
}

export function buildCodexResumeArgs(
  threadId: string,
  mcpToml: string,
  model?: string,
  effort?: CodexEffortLevel,
  imagePaths?: string[],
  opts?: { webSearch?: boolean },
): string[] {
  const trimmedThreadId = assertSafeCliSessionId(
    typeof threadId === 'string' ? threadId : '',
    'Codex threadId',
  );
  if (!trimmedThreadId) {
    throw new Error(`Invalid Codex threadId: ${JSON.stringify(threadId)}`);
  }
  const args = [
    ...(opts?.webSearch ? ['--search'] : []),
    'exec',
    'resume',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--disable',
    'shell_tool',
    '--disable',
    'apps',
    '--disable',
    'plugins',
    '-c',
    'sandbox_mode="read-only"',
    '-c',
    mcpToml,
  ];
  const m = assertSafeCliModelName(model, 'Codex model');
  if (m) {
    args.push('-m', m);
  }
  const eff = assertSafeCliEffort(effort, 'Codex effort');
  if (eff) {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(eff)}`);
  }
  if (imagePaths?.length) {
    for (const imgPath of imagePaths) {
      args.push('-i', imgPath);
    }
  }
  args.push('--json', trimmedThreadId, '-');
  return args;
}

// ── Structured JSON Generation via `codex exec --output-schema` ────────────────

export async function generateJsonViaCodexCli<T>(
  systemPrompt: string,
  userPrompt: string,
  schema: Record<string, unknown>,
  options?: {
    model?: string;
    effort?: CodexEffortLevel;
    cliBin?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    onUsage?: (usage: AgentTokenUsage) => void;
  },
): Promise<T> {
  if (options?.signal?.aborted) {
    throw makeAbortError();
  }

  const bin = resolveStudioCodexBin(options?.cliBin);
  if (!bin) {
    throw new Error(tr('未检测到本机 codex CLI，请确认已安装 codex 或在「设置 → 模型与服务」填写路径'));
  }

  const cfg = studioAgentSettings();
  const model = assertSafeCliModelName(options?.model ?? (cfg.codexModel || undefined), 'Codex model');
  const effort = (assertSafeCliEffort(options?.effort ?? cfg.codexEffort ?? '', 'Codex effort') ?? '') as CodexEffortLevel;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_JSON_TIMEOUT_MS;

  const tmpDir = os.tmpdir();
  const suffix = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const schemaPath = path.join(tmpDir, `aside-codex-schema-${suffix}.json`);
  const outPath = path.join(tmpDir, `aside-codex-out-${suffix}.json`);

  try {
    await mkdir(tmpDir, { recursive: true });
    await writeFile(schemaPath, JSON.stringify(toStrictJsonSchema(schema)), { mode: 0o600 });
    const codexWorkDir = cliWorkspacePath('aside-codex-workspace');
    await mkdir(codexWorkDir, { recursive: true });

    const fullPrompt = `${systemPrompt.trim()}\n\n---\n\n${userPrompt.trim()}`;
    const args = [
      ...baseCodexExecArgs(model, { effort }),
      '--output-schema',
      schemaPath,
      '-o',
      outPath,
      '--json',
      '-',
    ];

    const result = await new Promise<{ lastText: string; errorMsg: string; stderr: string; code: number | null }>(
      (resolve, reject) => {
        const child = spawnCliProcess(bin, args, {
          cwd: codexWorkDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: buildCliEnv(bin),
        });
        trackActiveCliProcess(child);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');

        const CODEX_MAX_STDOUT_BUF_BYTES = 32 * 1024 * 1024;
        const stdoutLines = new LineStreamBuffer(CODEX_MAX_STDOUT_BUF_BYTES);
        let stderrBuf = '';
        let lastText = '';
        let errorMsg = '';
        let settled = false;

        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options?.signal?.removeEventListener('abort', onAbort);
          if (err) reject(err);
        };

        const timer = setTimeout(() => {
          terminateChildProcess(child);
          finish(new Error(tr('Codex CLI 响应超时（超过 {0} 秒）', Math.round(timeoutMs / 1000))));
        }, timeoutMs);

        const onAbort = () => {
          terminateChildProcess(child);
          finish(makeAbortError());
        };
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        if (options?.signal?.aborted) {
          onAbort();
          return;
        }

        const processLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (!line.startsWith('{')) return;
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }
          const evType = String(ev.type || '');
          if (evType === 'turn.completed') {
            const u = ev.usage as
              | { input_tokens?: unknown; cached_input_tokens?: unknown; output_tokens?: unknown }
              | undefined;
            if (u) {
              const inp = Number(u.input_tokens) || 0;
              const cached = Number(u.cached_input_tokens) || 0;
              const out = Number(u.output_tokens) || 0;
              if (inp > 0 || out > 0) {
                options?.onUsage?.({
                  inputTokens: inp,
                  outputTokens: out,
                  totalTokens: inp + out,
                  ...(u.cached_input_tokens != null ? { cachedInputTokens: cached } : {}),
                });
              }
            }
          } else if (evType === 'turn.failed' || evType === 'error') {
            const errObj = ev.error as { message?: string } | undefined;
            const msg = String(errObj?.message ?? ev.message ?? '').trim();
            if (msg) errorMsg = msg;
          } else if (evType === 'item.completed') {
            const item = ev.item as Record<string, unknown> | undefined;
            if (!item) return;
            if (item.type === 'agent_message' && typeof item.text === 'string') {
              lastText = item.text;
            } else if (item.type === 'error' && typeof item.message === 'string') {
              if (!/ignoring \d+ unrecognized configuration/i.test(item.message)) {
                errorMsg = item.message;
              }
            }
          }
        };

        child.stdout?.on('data', (chunk) => {
          if (settled) return;
          const ok = stdoutLines.push(String(chunk), processLine, () => !settled);
          if (!ok) {
            terminateChildProcess(child);
            finish(new Error(tr('Codex CLI 输出单行超过安全上限')));
          }
        });

        child.stderr?.on('data', (chunk) => {
          stderrBuf += String(chunk);
          if (stderrBuf.length > 32_000) stderrBuf = stderrBuf.slice(-32_000);
        });

        child.on('error', (err) => finish(err));
        child.on('close', (code) => {
          if (!settled) stdoutLines.flush(processLine);
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options?.signal?.removeEventListener('abort', onAbort);
          resolve({ lastText, errorMsg, stderr: stderrBuf.trim(), code });
        });

        child.stdin?.on('error', () => {
          /* process exited early */
        });
        child.stdin?.end(fullPrompt);
      },
    );

    if (options?.signal?.aborted) {
      throw makeAbortError();
    }

    if (result.code !== 0 || result.errorMsg) {
      const detail = result.errorMsg || result.stderr || tr('进程退出码 {0}', result.code ?? 'null');
      if (/not logged in|unauthorized|authentication|login/i.test(detail)) {
        throw new Error(tr('Codex CLI 未授权或登录失效，请在终端执行 codex login（{0}）', detail.slice(0, 300)));
      }
      throw new Error(tr('Codex CLI 执行失败：{0}', detail.slice(0, 300)));
    }

    let rawJson = '';
    try {
      rawJson = await readFile(outPath, 'utf8');
    } catch {
      rawJson = '';
    }
    if (!rawJson.trim()) {
      rawJson = result.lastText;
    }

    if (!rawJson.trim()) {
      const detail = result.stderr || tr('进程退出码 {0}', result.code ?? 'null');
      if (/not logged in|unauthorized|authentication|login/i.test(detail)) {
        throw new Error(tr('Codex CLI 未授权或登录失效，请在终端执行 codex login（{0}）', detail.slice(0, 300)));
      }
      throw new Error(tr('Codex CLI 未返回有效结果：{0}', detail.slice(0, 300)));
    }

    return parseModelJson<T>(rawJson);
  } finally {
    await Promise.all([unlink(schemaPath).catch(() => {}), unlink(outPath).catch(() => {})]);
  }
}

// ── Streaming `codex exec` Turn Runner ─────────────────────────────────────────

export interface CodexExecTurnParams {
  prompt: string;
  images?: Array<{ mimeType: string; data: string; name?: string }>;
  mcpUrl: string;
  model?: string;
  effort?: CodexEffortLevel;
  cliBin?: string;
  /** Resume an existing Codex CLI thread to preserve server-side prompt cache across turns/nudges. */
  resumeThreadId?: string;
  /** Persist this Codex thread (omit `--ephemeral`) so subsequent turns/nudges can resume it. */
  persistSession?: boolean;
  /** Opt-in live web search via Codex `--search` (keeps read-only sandbox and shell_tool disabled). */
  webSearch?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Optional hook receiving a `touch()` callback that resets the idle timer while MCP tools run. */
  registerActivityTouch?: (touch: () => void) => void;
  onThinkingDelta?: (delta: string) => void;
  onThinkingDone?: () => void;
  onTextDelta?: (delta: string) => void;
  onTextDone?: () => void;
  onUsage?: (usage: AgentTokenUsage) => void;
  onMcpToolCallFailed?: (tool: string, message: string) => void;
}

export interface CodexExecTurnResult {
  threadId?: string;
  text: string;
  usage?: AgentTokenUsage;
}

function extractReasoningText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text) return item.text;
  if (Array.isArray(item.summary)) {
    return item.summary
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object' && typeof (entry as { text?: unknown }).text === 'string') {
          return String((entry as { text: string }).text);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof item.summary === 'string') return item.summary;
  return '';
}

function extractMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string') return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return String((part as { text: string }).text);
        }
        return '';
      })
      .join('');
  }
  return '';
}

function computeDelta(seenMap: Map<string, string>, id: string, full: string): string {
  if (!full) return '';
  const prev = seenMap.get(id) ?? '';
  if (full === prev) return '';
  seenMap.set(id, full);
  if (prev && full.length > prev.length && full.startsWith(prev)) {
    return full.slice(prev.length);
  }
  return full;
}

export async function runCodexExecTurn(params: CodexExecTurnParams): Promise<CodexExecTurnResult> {
  if (params.signal?.aborted) {
    throw makeAbortError();
  }

  const bin = resolveStudioCodexBin(params.cliBin);
  if (!bin) {
    throw new Error(tr('未找到本机 codex 可执行文件，请在「设置 → 模型与服务」填写路径或安装 Codex CLI'));
  }

  const cfg = studioAgentSettings();
  const model = assertSafeCliModelName(params.model ?? (cfg.codexModel || undefined), 'Codex model');
  const effort = (assertSafeCliEffort(params.effort ?? cfg.codexEffort ?? '', 'Codex effort') ?? '') as CodexEffortLevel;
  const idleTimeoutMs = params.timeoutMs ?? 180_000;
  const wallTimeoutMs = Math.max(idleTimeoutMs, 45 * 60_000);

  const tempImagePaths: string[] = [];
  try {
    const codexWorkDir = cliWorkspacePath('aside-codex-workspace');
    await mkdir(codexWorkDir, { recursive: true });

    const mcpToml = `mcp_servers.studio={url=${JSON.stringify(params.mcpUrl)}, tool_timeout_sec=600, startup_timeout_sec=30, default_tools_approval_mode="approve"}`;
    const resumeId = params.resumeThreadId?.trim() || undefined;
    if (params.images?.length) {
      await mkdir(os.tmpdir(), { recursive: true });
      const suffix = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
      for (let i = 0; i < params.images.length; i += 1) {
        const img = params.images[i];
        if (!img?.data) continue;
        const mime = (img.mimeType || 'image/png').toLowerCase();
        const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : 'png';
        const filePath = path.join(os.tmpdir(), `aside-codex-img-${suffix}-${i}.${ext}`);
        tempImagePaths.push(filePath);
        await writeFile(filePath, Buffer.from(img.data, 'base64'), { mode: 0o600 });
      }
    }
    const imageArgs = tempImagePaths.flatMap((p) => ['-i', p]);
    const allowWebSearch = Boolean(params.webSearch);
    const args = resumeId
      ? buildCodexResumeArgs(resumeId, mcpToml, model, effort, tempImagePaths, { webSearch: allowWebSearch })
      : [
          ...baseCodexExecArgs(model, {
            ephemeral: !params.persistSession,
            effort,
            webSearch: allowWebSearch,
          }),
          '-c',
          mcpToml,
          ...imageArgs,
          '--json',
          '-',
        ];

    return await new Promise<CodexExecTurnResult>((resolve, reject) => {
    const child = spawnCliProcess(bin, args, {
      cwd: codexWorkDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildCliEnv(bin),
    });
    trackActiveCliProcess(child);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    const CODEX_MAX_STDOUT_BUF_BYTES = 32 * 1024 * 1024;
    const stdoutLines = new LineStreamBuffer(CODEX_MAX_STDOUT_BUF_BYTES);
    let stderrBuf = '';
    let settled = false;
    let threadId: string | undefined;
    let lastErrorMsg = '';
    let turnFailed = false;
    let lastAgentText = '';
    let totalUsage: AgentTokenUsage | undefined;

    const seenThinking = new Map<string, string>();
    const seenText = new Map<string, string>();

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      idleWatchdog.cancel();
      clearTimeout(wallTimer);
      params.signal?.removeEventListener('abort', onAbort);
      reject(err);
    };

    const idleWatchdog = new IdleActivityWatchdog(idleTimeoutMs, () => {
      terminateChildProcess(child);
      finishErr(new Error(tr('Codex CLI 长时间无响应超时（超过 {0} 秒）', Math.round(idleTimeoutMs / 1000))));
    });
    const touchActivity = () => {
      if (!settled) idleWatchdog.touch();
    };
    params.registerActivityTouch?.(touchActivity);

    const wallTimer = setTimeout(() => {
      terminateChildProcess(child);
      finishErr(new Error(tr('Codex CLI 超过最大运行时长上限（{0} 分钟）', Math.round(wallTimeoutMs / 60_000))));
    }, wallTimeoutMs);

    const onAbort = () => {
      terminateChildProcess(child);
      finishErr(makeAbortError());
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });
    if (params.signal?.aborted) {
      onAbort();
      return;
    }

    const handleEventLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('{')) return;
      touchActivity();
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const evType = String(ev.type || '');
      if (evType === 'thread.started' && typeof ev.thread_id === 'string') {
        threadId = ev.thread_id;
        return;
      }

      if (evType === 'turn.completed') {
        turnFailed = false;
        const u = ev.usage as
          | { input_tokens?: unknown; cached_input_tokens?: unknown; output_tokens?: unknown }
          | undefined;
        if (u) {
          const inp = Number(u.input_tokens) || 0;
          const cached = Number(u.cached_input_tokens) || 0;
          const out = Number(u.output_tokens) || 0;
          const usage: AgentTokenUsage = {
            inputTokens: inp,
            outputTokens: out,
            totalTokens: inp + out,
            ...(u.cached_input_tokens != null ? { cachedInputTokens: cached } : {}),
          };
          totalUsage = usage;
          params.onUsage?.(usage);
        }
        return;
      }

      if (evType === 'turn.failed') {
        turnFailed = true;
        const errObj = ev.error as { message?: string } | undefined;
        const msg = String(errObj?.message ?? ev.message ?? '').trim();
        if (msg) lastErrorMsg = msg;
        return;
      }

      if (evType === 'error') {
        const errObj = ev.error as { message?: string } | undefined;
        const msg = String(errObj?.message ?? ev.message ?? '').trim();
        if (msg) lastErrorMsg = msg;
        if (!/reconnecting|retrying/i.test(msg)) {
          turnFailed = true;
        }
        return;
      }

      if (evType === 'item.started' || evType === 'item.updated' || evType === 'item.completed') {
        const item = ev.item as Record<string, unknown> | undefined;
        if (!item) return;
        const itemType = String(item.type || '');
        // Key anonymous items by `itemType` (not `evType`) so started/updated/completed share one dedup slot!
        const itemId = String(item.id || `anon-${itemType || 'item'}`);

        if (itemType === 'reasoning') {
          const full = extractReasoningText(item);
          const delta = computeDelta(seenThinking, itemId, full);
          if (delta) params.onThinkingDelta?.(delta);
          if (evType === 'item.completed') params.onThinkingDone?.();
          return;
        }

        if (itemType === 'agent_message') {
          const full = extractMessageText(item);
          const delta = computeDelta(seenText, itemId, full);
          if (delta) params.onTextDelta?.(delta);
          if (full) lastAgentText = full;
          if (evType === 'item.completed') params.onTextDone?.();
          return;
        }

        if (itemType === 'mcp_tool_call' && evType === 'item.completed' && item.status === 'failed') {
          const toolName = String(item.tool || 'unknown');
          const errObj = item.error as { message?: string } | undefined;
          const msg = String(errObj?.message || tr('MCP 工具调用失败')).trim();
          params.onMcpToolCallFailed?.(toolName, msg);
          return;
        }

        if (itemType === 'error' && typeof item.message === 'string') {
          if (!/ignoring \d+ unrecognized configuration/i.test(item.message)) {
            lastErrorMsg = item.message;
          }
        }
      }
    };

    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      const ok = stdoutLines.push(String(chunk), handleEventLine, () => !settled);
      if (!ok) {
        terminateChildProcess(child);
        finishErr(new Error(tr('Codex CLI 输出单行超过安全上限')));
      }
    });

    child.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk);
      if (stderrBuf.length > 32_000) stderrBuf = stderrBuf.slice(-32_000);
    });

    child.on('error', (err) => finishErr(err));

    child.on('close', (code) => {
      if (!settled) stdoutLines.flush(handleEventLine);
      if (settled) return;
      settled = true;
      idleWatchdog.cancel();
      clearTimeout(wallTimer);
      params.signal?.removeEventListener('abort', onAbort);

      if (params.signal?.aborted) {
        reject(makeAbortError());
        return;
      }

      if (code !== 0 || turnFailed) {
        const detail = lastErrorMsg || stderrBuf.trim() || tr('Codex CLI 退出码 {0}', code ?? 'null');
        if (/not logged in|unauthorized|login/i.test(detail)) {
          reject(new Error(tr('Codex CLI 未授权或登录失效，请在终端执行 codex login（{0}）', detail)));
          return;
        }
        const err = new Error(tr('Codex CLI 执行失败：{0}', detail.slice(0, 400))) as Error & { isResumeError?: boolean };
        if (resumeId && /thread.*not found|session.*not found|cannot resume|invalid thread|no such thread|unknown thread/i.test(detail)) {
          err.isResumeError = true;
        }
        reject(err);
        return;
      }

      resolve({
        threadId,
        text: lastAgentText.trim(),
        usage: totalUsage,
      });
    });

    child.stdin?.on('error', () => {
      /* process exited early */
    });
    child.stdin?.end(params.prompt);
  });
  } finally {
    if (tempImagePaths.length > 0) {
      await Promise.all(tempImagePaths.map((p) => unlink(p).catch(() => {})));
    }
  }
}
