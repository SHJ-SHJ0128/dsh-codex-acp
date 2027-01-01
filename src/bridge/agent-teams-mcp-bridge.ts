import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';

const require = createRequire(import.meta.url);
const PKG_VERSION: string = (() => {
  try {
    const pkg = require('../../package.json') as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/**
 * Strict allowlist of DSH coordination tools exposed to Codex ACP members.
 * File, shell, web, and subagent execution tools are EXCLUDED so Codex native
 * tools remain the sole executor for development operations (preventing duplicate
 * execution and permission bypass).
 */
export const AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST = new Set([
  'send_message',
  'list_agents',
  'agent_teams_status',
  'agent_teams_list_tasks',
  'agent_teams_get_task',
  'agent_teams_claim_task',
  'agent_teams_update_task',
  'agent_teams_send_message',
  'agent_teams_create_task',
]);

export const MCP_BRIDGE_SERVER_NAME = 'dsh_agent_teams';

export function filterAgentTeamsTools(tools: readonly ToolSchema[] | undefined): ToolSchema[] {
  if (!Array.isArray(tools)) return [];
  return tools.filter((t) => AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST.has(t.name));
}

export interface ParkedToolCall {
  callId: string;
  toolName: string;
  argumentsJson: string;
  resolve: (resultText: string, isError?: boolean) => void;
  reject: (err: Error) => void;
}

interface ScopeState {
  token: string;
  tools: ToolSchema[];
  parked: Map<string, ParkedToolCall>;
  onToolCall?: (call: ParkedToolCall) => void;
}

const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB
const JSON_BODY_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

class HttpBodyError extends Error {
  constructor(
    readonly statusCode: number,
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpBodyError';
  }
}

function isAllowedOrigin(originHeader: string | string[] | undefined): boolean {
  if (originHeader === undefined) return true;
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
  timeoutMs = JSON_BODY_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Drain remaining payload without buffering so the HTTP error response can flush cleanly.
      req.resume();
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new HttpBodyError(408, -32000, `Request body timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onData = (c: Buffer) => {
      totalBytes += c.length;
      if (totalBytes > maxBytes) {
        fail(new HttpBodyError(413, -32000, `Request body exceeds limit of ${maxBytes} bytes`));
        return;
      }
      chunks.push(c);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    };

    const onError = (err: Error) => {
      fail(err);
    };

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
  });
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Localhost-only (127.0.0.1) HTTP MCP bridge for AgentTeams coordination tools.
 * Parks incoming `tools/call` requests until DSH `agentLoop` executes the tool
 * once and supplies the `ToolResultMessage` on the next `stream()` call.
 */
export class AgentTeamsMcpBridge {
  private server: Server | null = null;
  private port: number | null = null;
  private readonly scopes = new Map<string, ScopeState>();
  private callSeq = 1;

  async ensureStarted(): Promise<number> {
    if (this.port !== null) return this.port;
    const server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind AgentTeamsMcpBridge on 127.0.0.1');
    }
    this.server = server;
    this.port = addr.port;
    return this.port;
  }

  async registerScope(
    dshSessionId: string,
    tools: ToolSchema[],
    onToolCall?: (call: ParkedToolCall) => void,
  ): Promise<{ url: string; headers: Array<{ name: string; value: string }> }> {
    const port = await this.ensureStarted();
    let scope = this.scopes.get(dshSessionId);
    if (!scope) {
      scope = {
        token: randomBytes(24).toString('hex'),
        tools: filterAgentTeamsTools(tools),
        parked: new Map(),
        onToolCall,
      };
      this.scopes.set(dshSessionId, scope);
    } else {
      scope.tools = filterAgentTeamsTools(tools);
      scope.onToolCall = onToolCall;
    }
    return {
      url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(dshSessionId)}`,
      headers: [{ name: 'Authorization', value: `Bearer ${scope.token}` }],
    };
  }

  resolveToolResult(dshSessionId: string, callId: string, resultText: string, isError = false): boolean {
    const scope = this.scopes.get(dshSessionId);
    const parked = scope?.parked.get(callId);
    if (!parked) return false;
    scope!.parked.delete(callId);
    parked.resolve(resultText, isError);
    return true;
  }

  hasParkedCalls(dshSessionId: string): boolean {
    const scope = this.scopes.get(dshSessionId);
    return Boolean(scope && scope.parked.size > 0);
  }

  parkedCallIds(dshSessionId: string): string[] {
    return [...(this.scopes.get(dshSessionId)?.parked.keys() ?? [])];
  }

  rejectParkedCalls(dshSessionId: string, reason: string): void {
    const scope = this.scopes.get(dshSessionId);
    if (!scope) return;
    for (const parked of scope.parked.values()) parked.reject(new Error(reason));
    scope.parked.clear();
  }

  clearScope(dshSessionId: string, reason = 'Scope closed'): void {
    const scope = this.scopes.get(dshSessionId);
    if (!scope) return;
    this.rejectParkedCalls(dshSessionId, reason);
    this.scopes.delete(dshSessionId);
  }

  async dispose(): Promise<void> {
    for (const key of [...this.scopes.keys()]) {
      this.clearScope(key, 'AgentTeamsMcpBridge disposed');
    }
    if (this.server) {
      const s = this.server;
      this.server = null;
      this.port = null;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
      }

      if (!isAllowedOrigin(req.headers.origin)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden origin' }));
        return;
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const match = /^\/mcp\/([^/]+)$/.exec(url.pathname);
      if (!match) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }

      let dshSessionId: string;
      try {
        dshSessionId = decodeURIComponent(match[1]);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Malformed URL encoding' }));
        return;
      }

      const scope = this.scopes.get(dshSessionId);
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';

      if (!scope || !token || !tokensEqual(token, scope.token)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (err instanceof HttpBodyError) {
          res.once('finish', () => req.destroy());
          res.writeHead(err.statusCode, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: err.rpcCode, message: err.message }, id: null }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
        return;
      }

      const id = body.id;
      const method = body.method;
      const params = (body.params && typeof body.params === 'object' ? body.params : {}) as Record<string, unknown>;

      if (method === 'notifications/initialized' || id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      if (method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: MCP_BRIDGE_SERVER_NAME, version: PKG_VERSION },
            },
          }),
        );
        return;
      }

      if (method === 'ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
        return;
      }

      if (method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              tools: scope.tools.map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.parameters,
              })),
            },
          }),
        );
        return;
      }

      if (method === 'tools/call') {
        const toolName = typeof params.name === 'string' ? params.name : '';
        const allowed = scope.tools.find((t) => t.name === toolName);
        if (!allowed) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: `Tool "${toolName}" is not permitted on ${MCP_BRIDGE_SERVER_NAME}` }],
              },
            }),
          );
          return;
        }

        const callId = `dsh-mcp-${this.callSeq++}`;
        const argumentsJson = JSON.stringify(params.arguments ?? {});

        await new Promise<void>((done) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            res.off('close', onClose);
            done();
          };
          const onClose = () => {
            // Only treat close as client disconnect when the response did not finish normally.
            if (!res.writableEnded) {
              scope.parked.delete(callId);
            }
            finish();
          };
          res.once('close', onClose);

          const parked: ParkedToolCall = {
            callId,
            toolName,
            argumentsJson,
            resolve: (resultText, isError = false) => {
              if (!res.writableEnded && !res.destroyed) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      isError,
                      content: [{ type: 'text', text: resultText }],
                    },
                  }),
                );
              }
              finish();
            },
            reject: (err) => {
              if (!res.writableEnded && !res.destroyed) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      isError: true,
                      content: [{ type: 'text', text: err.message }],
                    },
                  }),
                );
              }
              finish();
            },
          };
          scope.parked.set(callId, parked);
          scope.onToolCall?.(parked);
        });
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${String(method)}` } }));
    } catch {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal Server Error' }));
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  }
}
