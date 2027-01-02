import { matchesMessage, tr } from './i18n';
import * as crypto from 'crypto';
import { mkdir, unlink, writeFile } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  assertSafeCliModelName,
  assertSafeCliSessionId,
  buildCliEnv,
  cliWorkspacePath,
  execCliSimple,
  IdleActivityWatchdog,
  LineStreamBuffer,
  makeAbortError,
  resolveCliSpawnCommand,
  type ResolveCliSpawnOptions,
  spawnCliProcess,
  terminateChildProcess,
  toStrictJsonSchema,
  trackActiveCliProcess,
} from './cli-runtime';
import type { AgentTokenUsage } from './llm-agent';
import { parseModelJson } from './llm-json';
import { resolveStudioClaudeBin, studioAgentSettings } from './settings';

const DEFAULT_TURN_TIMEOUT_MS = 180_000;
const MAX_TURN_WALL_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_JSON_TIMEOUT_MS = 4 * 60_000;
const CLAUDE_MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const CLAUDE_WORK_DIR = cliWorkspacePath('aside-claude-workspace');

const DISALLOWED_HOST_TOOLS =
  'Bash,Edit,Write,Read,Glob,Grep,NotebookEdit,NotebookRead,Task,Agent,Skill,SlashCommand,MultiEdit,LS,ToolSearch,CronCreate,TodoWrite';
const DISALLOWED_WEB_TOOLS = 'WebFetch,WebSearch';
const DISALLOWED_BUILTIN_TOOLS = `${DISALLOWED_HOST_TOOLS},${DISALLOWED_WEB_TOOLS}`;

const CLAUDE_HARDENING_FLAGS = [
  { flag: '--tools', args: ['--tools', ''] as const },
  { flag: '--disable-slash-commands', args: ['--disable-slash-commands'] as const },
  { flag: '--setting-sources', args: ['--setting-sources', ''] as const },
] as const;

const claudeUnsupportedFlags = new Set<string>();

export function resetClaudeCliFlagCacheForTest(): void {
  claudeUnsupportedFlags.clear();
}

function buildClaudeHardeningArgs(bin: string, opts?: { webSearch?: boolean }): string[] {
  const out: string[] = [];
  for (const entry of CLAUDE_HARDENING_FLAGS) {
    if (!claudeUnsupportedFlags.has(`${bin}|${entry.flag}`)) {
      if (entry.flag === '--tools' && opts?.webSearch) {
        out.push('--tools', 'WebSearch,WebFetch');
      } else {
        out.push(...entry.args);
      }
    }
  }
  return out;
}

/** Build Claude CLI tool allow/disallow and hardening args (host FS/shell tools remain strictly disallowed even with webSearch). */
export function buildClaudeTurnToolArgs(
  bin: string,
  toolNames: string[],
  webSearch = false,
): { hardeningArgs: string[]; disallowedTools: string; allowedTools: string[] } {
  const mcpAllowed = [...new Set(toolNames.map((n) => n.trim()).filter(Boolean))].map(
    (n) => `mcp__studio__${n}`,
  );
  return {
    hardeningArgs: buildClaudeHardeningArgs(bin, { webSearch }),
    disallowedTools: webSearch ? DISALLOWED_HOST_TOOLS : DISALLOWED_BUILTIN_TOOLS,
    allowedTools: webSearch ? [...mcpAllowed, 'WebSearch', 'WebFetch'] : mcpAllowed,
  };
}

function detectRejectedClaudeHardeningFlag(bin: string, detail: string): string | null {
  if (!/unknown option|unrecognized option|unknown argument|unexpected argument|invalid option/i.test(detail)) {
    return null;
  }
  for (const entry of CLAUDE_HARDENING_FLAGS) {
    if (claudeUnsupportedFlags.has(`${bin}|${entry.flag}`)) continue;
    if (detail.includes(entry.flag)) {
      return entry.flag;
    }
  }
  return null;
}

export function buildClaudeEnv(binPath: string): NodeJS.ProcessEnv {
  const env = buildCliEnv(binPath);
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  if (!env.MCP_TOOL_TIMEOUT) {
    env.MCP_TOOL_TIMEOUT = '600000';
  }
  return env;
}

export async function testClaudeAgentChannel(opts?: {
  claudeBin?: string;
  cliBin?: string;
  claudeModel?: string;
}): Promise<{ ok: boolean; detail: string }> {
  const cfg = studioAgentSettings();
  const modelSuffix = assertSafeCliModelName(opts?.claudeModel ?? cfg.claudeModel, 'Claude model');
  const override = opts?.claudeBin?.trim() || (cfg.engine === 'claude-cli' ? opts?.cliBin?.trim() : '') || '';
  const bin = resolveStudioClaudeBin(override);
  if (!bin) {
    throw new Error(tr('未找到本机 claude 可执行文件，请先安装 Claude Code CLI 或手动填写路径'));
  }

  const env = buildClaudeEnv(bin);
  const [verOutcome, authOutcome] = await Promise.allSettled([
    execCliSimple(bin, ['--version'], 8000, env),
    execCliSimple(bin, ['auth', 'status'], 8000, env),
  ]);
  if (verOutcome.status === 'rejected') {
    throw verOutcome.reason;
  }
  const version = verOutcome.value.stdout || 'claude';

  let loginLine = '';
  if (authOutcome.status === 'fulfilled') {
    const authRes = authOutcome.value;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(authRes.stdout) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (parsed && (parsed.loggedIn === false || parsed.authMethod === 'none')) {
      if (!process.env.ANTHROPIC_API_KEY?.trim()) {
        throw new Error(tr('Claude Code CLI 尚未登录授权，请在终端运行 claude auth login'));
      }
      loginLine = 'ANTHROPIC_API_KEY';
    } else if (parsed) {
      const method = typeof parsed.authMethod === 'string' && parsed.authMethod ? parsed.authMethod : 'Logged in';
      const email = typeof parsed.email === 'string' && parsed.email ? parsed.email : '';
      loginLine = email ? `${method} · ${email}` : method;
    } else {
      loginLine = (authRes.stdout || authRes.stderr).split(/\r?\n/)[0]?.trim() || 'Logged in';
    }
  } else {
    const err = authOutcome.reason;
    const detail = err instanceof Error ? err.message : String(err);
    if (matchesMessage(detail, 'Claude Code CLI 尚未登录授权，请在终端运行 claude auth login')) {
      throw err;
    }
    if (/unknown command|unknown option|unrecognized option/i.test(detail)) {
      loginLine = process.env.ANTHROPIC_API_KEY?.trim() ? 'ANTHROPIC_API_KEY' : tr('CLI 已就绪');
    } else if (!process.env.ANTHROPIC_API_KEY?.trim()) {
      throw new Error(tr('Claude Code CLI 尚未登录授权，请在终端运行 claude auth login（{0}）', detail));
    } else {
      loginLine = 'ANTHROPIC_API_KEY';
    }
  }

  return {
    ok: true,
    detail: tr('已就绪：{0}（{1} · {2}{3}）', bin, version, loginLine, modelSuffix ? (' ' + tr('· 模型 {0}', modelSuffix)) : ''),
  };
}

function extractUsageFromRecord(raw: unknown): AgentTokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const cacheRead = Number(u.cache_read_input_tokens) || 0;
  const cacheCreate = Number(u.cache_creation_input_tokens) || 0;
  const inp = (Number(u.input_tokens) || 0) + cacheRead + cacheCreate;
  const out = Number(u.output_tokens) || 0;
  if (inp <= 0 && out <= 0) return undefined;
  return {
    inputTokens: inp,
    outputTokens: out,
    totalTokens: inp + out,
    ...(u.cache_read_input_tokens != null ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheCreate > 0 ? { cacheCreationTokens: cacheCreate } : {}),
  };
}

function extractErrorDetail(ev: Record<string, unknown>): string {
  if (typeof ev.result === 'string' && ev.result.trim()) return ev.result.trim();
  if (Array.isArray(ev.errors) && ev.errors.length > 0) {
    return ev.errors
      .map((e) => (typeof e === 'string' ? e : JSON.stringify(e)))
      .filter(Boolean)
      .join('；');
  }
  if (typeof ev.message === 'string' && ev.message.trim()) return ev.message.trim();
  const errObj = ev.error as { message?: string } | undefined;
  if (typeof errObj?.message === 'string' && errObj.message.trim()) return errObj.message.trim();
  return '';
}

// ── Structured JSON Generation via `claude -p --output-format json --json-schema` ──

const WINDOWS_CMD_EXE_MAX_CHARS = 8_191;
const WINDOWS_CMD_EXE_SAFE_BUDGET = 7_800;

function compactStrictJsonSchema(
  node: Record<string, unknown>,
  mode: 'collapse-whitespace' | 'strip-descriptions',
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node)) {
    if (key === 'description') {
      if (mode === 'strip-descriptions') continue;
      if (typeof val === 'string') {
        const compacted = val.replace(/\s+/g, ' ').trim();
        if (compacted) out.description = compacted;
      }
      continue;
    }
    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const nextProps: Record<string, Record<string, unknown>> = {};
      for (const [propName, propSchema] of Object.entries(val as Record<string, unknown>)) {
        nextProps[propName] =
          propSchema && typeof propSchema === 'object' && !Array.isArray(propSchema)
            ? compactStrictJsonSchema(propSchema as Record<string, unknown>, mode)
            : { type: 'string' };
      }
      out.properties = nextProps;
      continue;
    }
    if (key === 'items' && val && typeof val === 'object' && !Array.isArray(val)) {
      out.items = compactStrictJsonSchema(val as Record<string, unknown>, mode);
      continue;
    }
    out[key] = Array.isArray(val) ? [...val] : val;
  }
  return out;
}

function estimateCmdExeCommandLength(command: string, args: string[]): number {
  return command.length + 1 + args.reduce((acc, a) => acc + a.length + 1, 0);
}

/**
 * Serializes `schema` for Claude CLI's `--json-schema` argv flag.
 * On macOS/Linux, native Windows `.exe`, or Windows npm `.cmd` shims resolved directly to
 * `node.exe` (32,767-char `CreateProcessW` limit), preserves the full strict schema verbatim.
 * Only when forced onto the Windows `cmd.exe /d /s /c` fallback path (8,191-char limit) and
 * the double-escaped command line would exceed the safe threshold does it compact non-essential
 * whitespace or omit non-structural `description` strings, throwing a clear error if still over 8,191.
 */
export function prepareClaudeJsonSchemaArg(
  bin: string,
  otherArgs: string[],
  schema: Record<string, unknown>,
  opts?: ResolveCliSpawnOptions,
): string {
  const strictSchema = toStrictJsonSchema(schema);
  const fullJson = JSON.stringify(strictSchema);
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'win32') return fullJson;

  const measure = (schemaJson: string) => {
    const spec = resolveCliSpawnCommand(bin, [...otherArgs, '--json-schema', schemaJson], opts);
    return {
      usesCmdFallback: spec.windowsVerbatimArguments,
      cmdLen: estimateCmdExeCommandLength(spec.command, spec.args),
    };
  };

  const fullMeasure = measure(fullJson);
  if (!fullMeasure.usesCmdFallback || fullMeasure.cmdLen <= WINDOWS_CMD_EXE_SAFE_BUDGET) {
    return fullJson;
  }

  const wsCompactJson = JSON.stringify(compactStrictJsonSchema(strictSchema, 'collapse-whitespace'));
  const wsMeasure = measure(wsCompactJson);
  if (wsMeasure.cmdLen <= WINDOWS_CMD_EXE_SAFE_BUDGET) {
    return wsCompactJson;
  }

  const strippedJson = JSON.stringify(compactStrictJsonSchema(strictSchema, 'strip-descriptions'));
  const strippedMeasure = measure(strippedJson);
  if (strippedMeasure.cmdLen <= WINDOWS_CMD_EXE_MAX_CHARS) {
    return strippedJson;
  }

  throw new Error(
    tr('Windows cmd.exe 命令行长度超出 {0} 字符上限（当前 {1} 字符），无法通过批处理壳传递 --json-schema；请安装本机 Node.js（供 .cmd shim 直启 node.exe）或改用原生 claude.exe', WINDOWS_CMD_EXE_MAX_CHARS, strippedMeasure.cmdLen),
  );
}

export async function generateJsonViaClaudeCli<T>(
  systemPrompt: string,
  userPrompt: string,
  schema: Record<string, unknown>,
  options?: {
    model?: string;
    claudeBin?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    onUsage?: (usage: AgentTokenUsage) => void;
  },
): Promise<T> {
  if (options?.signal?.aborted) {
    throw makeAbortError();
  }

  const bin = resolveStudioClaudeBin(options?.claudeBin);
  if (!bin) {
    throw new Error(tr('未检测到本机 claude CLI，请确认已安装 Claude Code 或在「设置 → 模型与服务」填写路径'));
  }

  const cfg = studioAgentSettings();
  const model = assertSafeCliModelName(options?.model ?? cfg.claudeModel, 'Claude model');
  const timeoutMs = options?.timeoutMs ?? DEFAULT_JSON_TIMEOUT_MS;
  const env = buildClaudeEnv(bin);
  const enhancedSystemPrompt = `${systemPrompt.trim()}\n\n请严格按照给定 JSON Schema 输出有效 JSON，不要包含 Markdown 代码块或额外解释文字。`;

  await mkdir(CLAUDE_WORK_DIR, { recursive: true });
  let sysPromptFile: string | null = null;
  let stdout = '';
  let stderr = '';
  let code: number | null = null;
  try {
    if (enhancedSystemPrompt.length > 0) {
      sysPromptFile = path.join(
        os.tmpdir(),
        `aside-claude-sys-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.txt`,
      );
      await writeFile(sysPromptFile, enhancedSystemPrompt, { mode: 0o600 });
    }

    for (let attempt = 0; attempt <= CLAUDE_HARDENING_FLAGS.length; attempt++) {
      const baseOtherArgs = [
        '-p',
        '--output-format',
        'json',
        '--no-session-persistence',
        '--strict-mcp-config',
        ...buildClaudeHardeningArgs(bin),
        '--disallowedTools',
        DISALLOWED_BUILTIN_TOOLS,
        ...(sysPromptFile ? ['--system-prompt-file', sysPromptFile] : []),
        ...(model ? ['--model', model] : []),
      ];
      const strictSchemaJson = prepareClaudeJsonSchemaArg(bin, baseOtherArgs, schema, { env });
      const args = [
        '-p',
        '--output-format',
        'json',
        '--json-schema',
        strictSchemaJson,
        '--no-session-persistence',
        '--strict-mcp-config',
        ...buildClaudeHardeningArgs(bin),
        '--disallowedTools',
        DISALLOWED_BUILTIN_TOOLS,
        ...(sysPromptFile ? ['--system-prompt-file', sysPromptFile] : []),
        ...(model ? ['--model', model] : []),
      ];

      ({ stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number | null }>(
        (resolve, reject) => {
          const child = spawnCliProcess(bin, args, {
            cwd: CLAUDE_WORK_DIR,
            stdio: ['pipe', 'pipe', 'pipe'],
            env,
          });
          trackActiveCliProcess(child);
          child.stdout?.setEncoding('utf8');
          child.stderr?.setEncoding('utf8');

          let stdoutBuf = '';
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
            finishErr(new Error(tr('Claude Code CLI 响应超时（超过 {0} 秒）', Math.round(timeoutMs / 1000))));
          }, timeoutMs);

          const onAbort = () => {
            terminateChildProcess(child);
            finishErr(makeAbortError());
          };
          options?.signal?.addEventListener('abort', onAbort, { once: true });
          if (options?.signal?.aborted) {
            onAbort();
            return;
          }

          child.stdout?.on('data', (chunk) => {
            stdoutBuf += String(chunk);
            if (stdoutBuf.length > CLAUDE_MAX_STDOUT_BYTES) {
              stdoutBuf = '';
              terminateChildProcess(child);
              finishErr(new Error(tr('Claude Code CLI 输出超过安全上限')));
            }
          });

          child.stderr?.on('data', (chunk) => {
            stderrBuf += String(chunk);
            if (stderrBuf.length > 32_000) stderrBuf = stderrBuf.slice(-32_000);
          });

          child.on('error', (err) => finishErr(err));
          child.on('close', (exitCode) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options?.signal?.removeEventListener('abort', onAbort);
            resolve({ stdout: stdoutBuf, stderr: stderrBuf.trim(), code: exitCode });
          });

          child.stdin?.on('error', () => {
            /* process exited early */
          });
          child.stdin?.end(userPrompt.trim());
        },
      ));

      if (code !== 0) {
        const rejectedFlag = detectRejectedClaudeHardeningFlag(bin, `${stderr}\n${stdout}`);
        if (rejectedFlag) {
          claudeUnsupportedFlags.add(`${bin}|${rejectedFlag}`);
          continue;
        }
      }
      break;
    }
  } finally {
    if (sysPromptFile) await unlink(sysPromptFile).catch(() => {});
  }

  if (options?.signal?.aborted) {
    throw makeAbortError();
  }

  const trimmedOut = stdout.trim();
  if (!trimmedOut) {
    const detail = stderr || tr('进程退出码 {0}', code ?? 'null');
    if (/not logged in|unauthorized|authentication|oauth|login/i.test(detail)) {
      throw new Error(tr('Claude Code CLI 未授权或登录失效，请在终端执行 claude auth login（{0}）', detail));
    }
    throw new Error(tr('Claude Code CLI 未返回有效结果：{0}', detail.slice(0, 300)));
  }

  let envelope: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(trimmedOut) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      envelope = parsed as Record<string, unknown>;
    }
  } catch {
    const lines = trimmedOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].startsWith('{')) continue;
      try {
        const parsed = JSON.parse(lines[i]) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          envelope = parsed as Record<string, unknown>;
          break;
        }
      } catch {
        /* try earlier line */
      }
    }
  }

  if (envelope) {
    const parsedUsage = extractUsageFromRecord(envelope.usage);
    if (parsedUsage) {
      options?.onUsage?.(parsedUsage);
    }
    if (
      envelope.is_error === true ||
      envelope.type === 'error' ||
      String(envelope.subtype || '').startsWith('error')
    ) {
      const detail = extractErrorDetail(envelope) || stderr || tr('进程退出码 {0}', code ?? 'null');
      if (/not logged in|unauthorized|authentication|oauth|login/i.test(detail)) {
        throw new Error(tr('Claude Code CLI 未授权或登录失效，请在终端执行 claude auth login（{0}）', detail));
      }
      throw new Error(tr('Claude Code CLI 执行失败：{0}', detail.slice(0, 300)));
    }
    if (envelope.structured_output !== undefined && envelope.structured_output !== null) {
      return typeof envelope.structured_output === 'string'
        ? parseModelJson<T>(envelope.structured_output)
        : (envelope.structured_output as T);
    }
    if (typeof envelope.result === 'string' && envelope.result.trim()) {
      return parseModelJson<T>(envelope.result);
    }
    if (envelope.type === 'result') {
      throw new Error(tr('Claude Code CLI 返回了空的结构化结果，请重试'));
    }
    if (code === 0) {
      return envelope as T;
    }
  }

  if (code !== 0) {
    const detail = stderr || trimmedOut;
    throw new Error(tr('Claude Code CLI 执行失败：{0}', detail.slice(0, 300)));
  }

  return parseModelJson<T>(trimmedOut);
}

// ── Streaming `claude -p --output-format stream-json` Turn Runner ─────────────

export interface ClaudeExecTurnParams {
  systemPrompt: string;
  prompt: string;
  images?: Array<{ mimeType: string; data: string; name?: string }>;
  mcpUrl: string;
  toolNames: string[];
  model?: string;
  claudeBin?: string;
  /** Resume an existing Claude CLI session to preserve server-side prompt cache across turns/nudges. */
  resumeSessionId?: string;
  /** Persist this CLI session so subsequent turns/nudges can resume it via `resumeSessionId`. */
  persistSession?: boolean;
  /** Opt-in native WebSearch / WebFetch tools (host filesystem and shell tools stay strictly disabled). */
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
}

export interface ClaudeExecTurnResult {
  sessionId?: string;
  text: string;
  usage?: AgentTokenUsage;
}

export async function runClaudeExecTurn(params: ClaudeExecTurnParams): Promise<ClaudeExecTurnResult> {
  if (params.signal?.aborted) {
    throw makeAbortError();
  }

  const bin = resolveStudioClaudeBin(params.claudeBin);
  if (!bin) {
    throw new Error(tr('未检测到本机 claude 可执行文件，请在「设置 → 模型与服务」填写路径或安装 Claude Code CLI'));
  }

  const cfg = studioAgentSettings();
  const model = assertSafeCliModelName(params.model ?? cfg.claudeModel, 'Claude model');
  const resumeId = assertSafeCliSessionId(params.resumeSessionId, 'Claude resumeSessionId');
  const idleTimeoutMs = params.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const wallTimeoutMs = Math.max(idleTimeoutMs, MAX_TURN_WALL_TIMEOUT_MS);

  const tmpDir = os.tmpdir();
  await mkdir(tmpDir, { recursive: true });
  await mkdir(CLAUDE_WORK_DIR, { recursive: true });
  const suffix = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const mcpConfigPath = path.join(tmpDir, `aside-claude-mcp-${suffix}.json`);
  let sysPromptFile: string | null = null;

  try {
    if (params.systemPrompt.length > 0) {
      sysPromptFile = path.join(tmpDir, `aside-claude-sys-${suffix}.txt`);
      await writeFile(sysPromptFile, params.systemPrompt, { mode: 0o600 });
    }

    await writeFile(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          studio: {
            type: 'http',
            url: params.mcpUrl,
          },
        },
      }),
      { mode: 0o600 },
    );

    const allowWebSearch = Boolean(params.webSearch);
    const keepSession = Boolean(resumeId || params.persistSession);

    const hasImages = Array.isArray(params.images) && params.images.length > 0;
    const stdinPayload = hasImages
      ? JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              ...params.images!.map((img) => ({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: img.mimeType || 'image/png',
                  data: img.data,
                },
              })),
              { type: 'text', text: params.prompt },
            ],
          },
        }) + '\n'
      : params.prompt;

    for (let attempt = 0; attempt <= CLAUDE_HARDENING_FLAGS.length; attempt++) {
      const toolArgs = buildClaudeTurnToolArgs(bin, params.toolNames, allowWebSearch);
      const args = [
        '-p',
        ...(hasImages ? ['--input-format', 'stream-json'] : []),
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        ...(resumeId ? ['--resume', resumeId] : []),
        ...(!keepSession ? ['--no-session-persistence'] : []),
        '--strict-mcp-config',
        '--mcp-config',
        mcpConfigPath,
        ...toolArgs.hardeningArgs,
        '--disallowedTools',
        toolArgs.disallowedTools,
        ...(toolArgs.allowedTools.length > 0 ? ['--allowedTools', toolArgs.allowedTools.join(',')] : []),
        ...(sysPromptFile ? ['--system-prompt-file', sysPromptFile] : []),
        ...(model ? ['--model', model] : []),
      ];

      let retryFlag: string | null = null;
      const attemptResult = await new Promise<ClaudeExecTurnResult | null>((resolve, reject) => {
        const child = spawnCliProcess(bin, args, {
          cwd: CLAUDE_WORK_DIR,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: buildClaudeEnv(bin),
        });
        trackActiveCliProcess(child);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');

        const stdoutLines = new LineStreamBuffer(CLAUDE_MAX_STDOUT_BYTES);
        let stderrBuf = '';
        let settled = false;
        let sessionId: string | undefined;
        let lastErrorMsg = '';
        let resultIsError = false;
        let lastAgentText = '';
        let resultUsage: AgentTokenUsage | undefined;
        let fallbackUsage: AgentTokenUsage | undefined;
        let emittedUsage = false;
        let emittedAnyEvent = false;

        let sawStreamThinking = false;
        let thinkingOpen = false;
        let sawStreamText = false;
        let streamedTurnText = '';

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
          finishErr(new Error(tr('Claude Code CLI 长时间无响应超时（超过 {0} 秒）', Math.round(idleTimeoutMs / 1000))));
        });
        const touchActivity = () => {
          if (!settled) idleWatchdog.touch();
        };
        params.registerActivityTouch?.(touchActivity);

        const wallTimer = setTimeout(() => {
          terminateChildProcess(child);
          finishErr(new Error(tr('Claude Code CLI 超过最大运行时长上限（{0} 分钟）', Math.round(wallTimeoutMs / 60_000))));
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
          if (evType === 'system' && ev.subtype === 'init') {
            emittedAnyEvent = true;
            if (typeof ev.session_id === 'string' && ev.session_id) {
              sessionId = ev.session_id;
            }
            if (Array.isArray(ev.mcp_servers)) {
              for (const srv of ev.mcp_servers) {
                if (!srv || typeof srv !== 'object') continue;
                const rec = srv as Record<string, unknown>;
                if (rec.name === 'studio' && (rec.status === 'failed' || rec.status === 'error')) {
                  const msg = typeof rec.error === 'string' && rec.error ? rec.error : tr('studio MCP 连接失败');
                  lastErrorMsg = msg;
                }
              }
            }
            return;
          }

          if (evType === 'stream_event') {
            emittedAnyEvent = true;
            const inner = ev.event as Record<string, unknown> | undefined;
            if (!inner) return;
            const innerType = String(inner.type || '');
            if (innerType === 'message_start') {
              sawStreamThinking = false;
              thinkingOpen = false;
              sawStreamText = false;
              streamedTurnText = '';
              return;
            }
            if (innerType === 'content_block_delta') {
              const delta = inner.delta as Record<string, unknown> | undefined;
              if (!delta) return;
              const deltaType = String(delta.type || '');
              if (deltaType === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
                sawStreamThinking = true;
                thinkingOpen = true;
                params.onThinkingDelta?.(delta.thinking);
                return;
              }
              if (deltaType === 'text_delta' && typeof delta.text === 'string' && delta.text) {
                if (thinkingOpen) {
                  thinkingOpen = false;
                  params.onThinkingDone?.();
                }
                sawStreamText = true;
                streamedTurnText += delta.text;
                lastAgentText = streamedTurnText;
                params.onTextDelta?.(delta.text);
                return;
              }
            }
            return;
          }

          if (evType === 'assistant') {
            emittedAnyEvent = true;
            const msgObj = ev.message as Record<string, unknown> | undefined;
            const content = Array.isArray(msgObj?.content)
              ? (msgObj!.content as Array<Record<string, unknown>>)
              : [];

            const thinkingParts: string[] = [];
            const textParts: string[] = [];
            for (const block of content) {
              if (!block || typeof block !== 'object') continue;
              if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
                thinkingParts.push(block.thinking);
              } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
                textParts.push(block.text);
              }
            }

            const fullThinking = thinkingParts.join('\n');
            if (!sawStreamThinking && fullThinking) {
              params.onThinkingDelta?.(fullThinking);
              thinkingOpen = true;
            }
            if (thinkingOpen) {
              thinkingOpen = false;
              params.onThinkingDone?.();
            }

            const fullText = textParts.join('');
            if (fullText) {
              lastAgentText = fullText;
            }
            if (!sawStreamText && fullText) {
              params.onTextDelta?.(fullText);
            }
            if (sawStreamText || fullText) {
              params.onTextDone?.();
            }

            const msgUsage = extractUsageFromRecord(msgObj?.usage);
            if (msgUsage) {
              fallbackUsage = msgUsage;
            }

            sawStreamThinking = false;
            thinkingOpen = false;
            sawStreamText = false;
            streamedTurnText = '';
            return;
          }

          if (evType === 'result') {
            emittedAnyEvent = true;
            if (typeof ev.session_id === 'string' && ev.session_id && !sessionId) {
              sessionId = ev.session_id;
            }
            const usage = extractUsageFromRecord(ev.usage);
            if (usage) {
              resultUsage = usage;
              emittedUsage = true;
              params.onUsage?.(usage);
            }
            if (ev.is_error === true || String(ev.subtype || '').startsWith('error')) {
              resultIsError = true;
              const detail = extractErrorDetail(ev);
              if (detail) lastErrorMsg = detail;
            } else if (typeof ev.result === 'string' && ev.result.trim() && !lastAgentText) {
              lastAgentText = ev.result;
              params.onTextDelta?.(ev.result);
              params.onTextDone?.();
            }
            return;
          }

          if (evType === 'error') {
            const detail = extractErrorDetail(ev);
            if (detail) lastErrorMsg = detail;
          }
        };

        child.stdout?.on('data', (chunk) => {
          if (settled) return;
          const ok = stdoutLines.push(String(chunk), handleEventLine, () => !settled);
          if (!ok) {
            terminateChildProcess(child);
            finishErr(new Error(tr('Claude Code CLI 输出单行超过安全上限')));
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

          if (!emittedUsage && fallbackUsage) {
            emittedUsage = true;
            params.onUsage?.(fallbackUsage);
          }

          if (code !== 0 || resultIsError) {
            const detail = lastErrorMsg || stderrBuf.trim() || tr('Claude Code CLI 退出码 {0}', code ?? 'null');
            if (!emittedAnyEvent && code !== 0) {
              const rejectedFlag = detectRejectedClaudeHardeningFlag(bin, `${stderrBuf}\n${lastErrorMsg}`);
              if (rejectedFlag) {
                retryFlag = rejectedFlag;
                resolve(null);
                return;
              }
            }
            if (/not logged in|unauthorized|authentication|oauth|login/i.test(detail)) {
              reject(new Error(tr('Claude Code CLI 未授权或登录失效，请在终端执行 claude auth login（{0}）', detail)));
              return;
            }
            const err = new Error(tr('Claude Code CLI 执行失败：{0}', detail.slice(0, 400))) as Error & { isResumeError?: boolean };
            if (
              resumeId &&
              /session.*not found|conversation.*not found|no conversation found|cannot resume|invalid session/i.test(detail)
            ) {
              err.isResumeError = true;
            }
            reject(err);
            return;
          }

          resolve({
            sessionId,
            text: lastAgentText.trim(),
            usage: resultUsage ?? fallbackUsage,
          });
        });

        child.stdin?.on('error', () => {
          /* process exited early */
        });
        child.stdin?.end(stdinPayload);
      });

      if (attemptResult !== null) {
        return attemptResult;
      }
      if (retryFlag) {
        claudeUnsupportedFlags.add(`${bin}|${retryFlag}`);
        continue;
      }
      break;
    }

    throw new Error(tr('Claude Code CLI 启动参数不兼容，请升级 Claude Code CLI'));
  } finally {
    await unlink(mcpConfigPath).catch(() => {});
    if (sysPromptFile) await unlink(sysPromptFile).catch(() => {});
  }
}
