import { tr } from './i18n';
import * as crypto from 'crypto';
import { once } from 'events';
import * as http from 'http';
import { makeAbortError, normalizeSchemaType } from './cli-runtime';
import type { AgentToolCall, AgentToolResultItem, AgentToolSpec, ToolParamSchema } from './llm-agent';

// ── MCP Tool Schema Helper ─────────────────────────────────────────────────────

function normalizeMcpToolSchema(node: ToolParamSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: normalizeSchemaType(node.type),
  };
  if (node.description) out.description = node.description;
  if (node.enum) out.enum = [...node.enum];
  if (node.items) out.items = normalizeMcpToolSchema(node.items);
  if (node.properties) {
    const props: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(node.properties)) {
      props[k] = normalizeMcpToolSchema(v);
    }
    out.properties = props;
  }
  if (node.required) out.required = [...node.required];
  return out;
}

// ── Loopback Streamable HTTP MCP Server for Studio Tools ───────────────────────

export interface StudioMcpServerHandle {
  readonly url: string;
  readonly callCount: number;
  waitForDiscovery(signal?: AbortSignal, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export class StudioMcpConnectionError extends Error {
  constructor(detail: string) {
    super(tr('studio MCP 连接失败（{0}）。请检查 agy 版本及本机代理是否允许访问 127.0.0.1，然后在创作坊引擎中重新检查连接。', detail));
  }
}

const MCP_READONLY_TOOLS = new Set([
  'get_deck_status',
  'read_brief',
  'read_style_spec',
  'get_layout_template',
  'read_slide',
  'read_slide_scripts',
  'inspect_deck_styles',
  'audit_deck_copy',
  'read_template_spec',
  'list_design_sources',
  'inspect_design_source',
  'inspect_uploaded_media',
  'search_asset_library',
  'inspect_library_assets',
  'extract_deck_playbook',
  'view_slide_screenshot',
  'read_wiki_page',
  'read_raw_source',
  'search_wiki',
]);

export function isReadOnlyStudioTool(name: string): boolean {
  return MCP_READONLY_TOOLS.has(name);
}

export async function startStudioMcpServer(
  tools: AgentToolSpec[],
  onToolCall: (call: AgentToolCall, callSignal: AbortSignal) => Promise<AgentToolResultItem>,
): Promise<StudioMcpServerHandle> {
  const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024;
  const secretPath = `/mcp/${crypto.randomBytes(24).toString('hex')}`;
  const toolListPayload = tools.map((t) => ({
    name: t.name,
    description: t.description,
    annotations: {
      readOnlyHint: isReadOnlyStudioTool(t.name),
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: normalizeMcpToolSchema(t.parameters),
  }));

  // Serialize mutating tool executions so concurrent MCP writes never interleave on StudioProject/TurnRecorder.
  // Pure read-only status/inspection tools bypass the queue so they never deadlock behind long batch calls.
  let callQueue: Promise<unknown> = Promise.resolve();
  const enqueueCall = <R>(fn: () => Promise<R>): Promise<R> => {
    const next = callQueue.then(fn, fn);
    callQueue = next.catch(() => {});
    return next;
  };

  let callSeq = 0;
  let initialized = false;
  let discovered = false;

  const server = http.createServer((req, res) => {
    // Reject cross-origin browser requests and DNS-rebinding Host headers.
    if (req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    const addr = server.address();
    const expectedPort = addr && typeof addr === 'object' ? addr.port : 0;
    const hostHeader = String(req.headers.host || '').toLowerCase();
    if (
      expectedPort > 0 &&
      hostHeader !== `127.0.0.1:${expectedPort}` &&
      hostHeader !== `localhost:${expectedPort}` &&
      hostHeader !== `[::1]:${expectedPort}`
    ) {
      res.writeHead(403).end();
      return;
    }

    const reqPath = (req.url || '').split('?')[0];
    if (reqPath !== secretPath) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'GET' || req.method === 'DELETE') {
      res.writeHead(405).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    const chunks: Buffer[] = [];
    let bodyBytes = 0;
    let bodyTooLarge = false;
    req.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    req.on('data', (chunk) => {
      if (bodyTooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bodyBytes += buf.length;
      if (bodyBytes > MAX_MCP_BODY_BYTES) {
        bodyTooLarge = true;
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (bodyTooLarge) return;
      const body = Buffer.concat(chunks, bodyBytes).toString('utf8');
      if (!body.trim()) {
        res.writeHead(202).end();
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          }),
        );
        return;
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request' },
          }),
        );
        return;
      }

      const msg = parsed as {
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      };

      // JSON-RPC notifications have no id
      if (msg.id === undefined || msg.id === null) {
        res.writeHead(202).end();
        return;
      }

      const sendOk = (result: unknown) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      };

      const sendErr = (code: number, message: string) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message } }));
      };

      const method = msg.method || '';
      if (method === 'initialize') {
        res.once('finish', () => { initialized = true; });
        const clientProto =
          typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18';
        sendOk({
          protocolVersion: clientProto,
          capabilities: { tools: {} },
          serverInfo: { name: 'aside-studio', version: '1.0.0' },
        });
        return;
      }

      if (method === 'ping') {
        sendOk({});
        return;
      }

      if (method === 'tools/list') {
        // Require discovery on this specific secret URL. A listening socket, ping or ACP sessionId
        // alone does not prove that the CLI received the tools for this session.
        if (initialized && toolListPayload.length > 0 && !discovered) {
          res.once('finish', () => {
            discovered = true;
            server.emit('studio-discovered');
          });
        }
        sendOk({ tools: toolListPayload });
        return;
      }

      if (method === 'tools/call') {
        const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
        const rawArgs = msg.params?.arguments;
        const args =
          rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        callSeq += 1;
        const callId = `studio-mcp-${callSeq}`;

        // Abort the in-flight tool call immediately if the MCP HTTP client disconnects/times out
        // so timed-out batch calls never linger as zombies blocking `callQueue`.
        const callCtrl = new AbortController();
        const onConnClose = () => {
          if (!res.writableEnded && !callCtrl.signal.aborted) {
            callCtrl.abort();
          }
        };
        res.once('close', onConnClose);

        const exec = () => {
          if (callCtrl.signal.aborted) {
            return Promise.reject(makeAbortError());
          }
          return onToolCall({ id: callId, name: toolName, args }, callCtrl.signal);
        };
        const pendingCall = isReadOnlyStudioTool(toolName) ? exec() : enqueueCall(exec);

        void pendingCall
          .then((toolRes) => {
            res.removeListener('close', onConnClose);
            const content: Array<Record<string, unknown>> = [
              { type: 'text', text: JSON.stringify(toolRes.output) },
            ];
            if (toolRes.image?.data && toolRes.image?.mimeType) {
              content.push({
                type: 'image',
                data: toolRes.image.data,
                mimeType: toolRes.image.mimeType,
              });
            }
            for (const extra of toolRes.extraImages ?? []) {
              if (extra?.data && extra?.mimeType) {
                content.push({
                  type: 'image',
                  data: extra.data,
                  mimeType: extra.mimeType,
                });
              }
            }
            sendOk({ content, isError: false });
          })
          .catch((err) => {
            res.removeListener('close', onConnClose);
            const errMsg = err instanceof Error ? err.message : String(err);
            sendOk({
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: errMsg }) }],
              isError: true,
            });
          });
        return;
      }

      sendErr(-32601, `Method not found: ${method}`);
    });
  });

  // Raise keep-alive timeout well above Node 22's 5s default so LLM thinking pauses between
  // consecutive MCP tool calls never race with server socket close (`ECONNRESET`).
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error(tr('无法监听本地 MCP 回环端口'));
  }

  return {
    url: `http://127.0.0.1:${addr.port}${secretPath}`,
    get callCount() { return callSeq; },
    async waitForDiscovery(signal, timeoutMs = 3_000) {
      if (signal?.aborted) throw makeAbortError(signal);
      if (discovered) return;
      const deadline = AbortSignal.timeout(timeoutMs);
      try {
        await once(server, 'studio-discovered', {
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
      } catch (err) {
        if (signal?.aborted) throw makeAbortError(signal);
        if (!deadline.aborted) throw err;
        throw new StudioMcpConnectionError(initialized ? tr('未完成 tools/list 工具发现') : tr('未收到 initialize 握手'));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 1000);
        forceTimer.unref?.();
        server.closeAllConnections?.();
        server.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
      }),
  };
}
