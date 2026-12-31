import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpClient, type AcpClientOptions } from '../src/runtime/acp-client.js';
import { CodexAcpAdapter } from '../src/session/adapter.js';
import { DEFAULT_CONFIG } from '../src/settings.js';

const server = resolve(process.cwd(), 'tests/fixtures/mock-acp-server.mjs');
const tool = { name: 'send_message', description: 'Send a message', parameters: { type: 'object' } };

function createAdapter(promptTimeoutMs = 5000, cancelGraceMs = 10_000) {
  return new CodexAcpAdapter(
    () => ({ ...DEFAULT_CONFIG, promptTimeoutMs, cancelGraceMs }),
    undefined,
    (opts) => new AcpClient({ ...opts, command: process.execPath, args: [server] }),
  );
}

function options(sessionId: string, text: string, signal?: AbortSignal): GenerateOptions {
  return {
    sessionId,
    model: 'mock-gpt-codex',
    tools: [tool],
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    signal,
  };
}

async function collect(adapter: CodexAcpAdapter, opts: GenerateOptions): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of adapter.stream(opts)) chunks.push(chunk);
  return chunks;
}

function callId(chunks: StreamChunk[]): string {
  const call = chunks.find((c) => c.type === 'tool-call-delta');
  expect(call).toBeDefined();
  if (!call || call.type !== 'tool-call-delta') throw new Error('Missing tool call');
  expect(call.name).toBe('send_message');
  return call.id;
}

function resultOptions(initial: GenerateOptions, id: string, signal?: AbortSignal): GenerateOptions {
  return {
    ...initial,
    signal,
    messages: [
      ...initial.messages,
      { role: 'assistant', content: [{ type: 'tool-call', id, name: 'send_message', arguments: '{}' }] },
      { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'Delivered once' }] },
    ],
  };
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error('Timed out waiting for adapter state');
}

describe('CodexAcpAdapter MCP integration', () => {
  const adapters: CodexAcpAdapter[] = [];
  afterEach(async () => {
    while (adapters.length) await adapters.pop()!.dispose();
  });

  it('parks the real HTTP MCP call and returns the tool result within the same ACP prompt', async () => {
    const adapter = createAdapter();
    adapters.push(adapter);
    const initial = options('mcp-resume', 'TRIGGER_MCP');
    const first = await collect(adapter, initial);
    expect(first.at(-1)).toEqual({ type: 'finish', reason: 'tool-calls' });
    const sessionId = adapter.getAcpSessionId('mcp-resume');
    const second = await collect(adapter, resultOptions(initial, callId(first)));
    expect(second.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')).toBe('mcp:Delivered once');
    expect(first.filter(c => c.type === 'usage')).toEqual([
      { type: 'usage', usage: { inputTokens: 800, outputTokens: 20, cacheReadTokens: 300 } },
    ]);
    expect(second.filter(c => c.type === 'usage')).toEqual([
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 5, cacheReadTokens: 0 } },
    ]);
    expect(second.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
    expect(adapter.getAcpSessionId('mcp-resume')).toBe(sessionId);
  });

  it('retains the original MCP token after cancelling a parked turn', async () => {
    const adapter = createAdapter();
    adapters.push(adapter);
    const controller = new AbortController();
    const initial = options('mcp-retry', 'TRIGGER_MCP', controller.signal);
    const first = await collect(adapter, initial);
    callId(first);
    const sessionId = adapter.getAcpSessionId('mcp-retry');
    controller.abort();
    await waitUntil(async () => !(await adapter.getDiagnostics()).sessions[0]?.inFlight);
    const retry: GenerateOptions = {
      ...options('mcp-retry', 'TRIGGER_MCP'),
      messages: [...initial.messages, { role: 'user', content: 'TRIGGER_MCP again' }],
    };
    const next = await collect(adapter, retry);
    const completed = await collect(adapter, resultOptions(retry, callId(next)));
    expect(completed.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')).toBe('mcp:Delivered once');
    expect(adapter.getAcpSessionId('mcp-retry')).toBe(sessionId);
  });

  it('honours a new abort signal after the parked call resumes', async () => {
    const adapter = createAdapter();
    adapters.push(adapter);
    const initial = options('mcp-cancel-resume', 'TRIGGER_MCP_WAIT');
    const first = await collect(adapter, initial);
    const controller = new AbortController();
    const pending = collect(adapter, resultOptions(initial, callId(first), controller.signal));
    setTimeout(() => controller.abort(), 100);
    const chunks = await pending;
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'aborted' });
    expect((await adapter.getDiagnostics()).sessions[0].inFlight).toBe(false);
  });

  it('rejects a mismatched tool result instead of pretending to resume', async () => {
    const adapter = createAdapter();
    adapters.push(adapter);
    const initial = options('mcp-bad-result', 'TRIGGER_MCP');
    const first = await collect(adapter, initial);
    callId(first);
    await expect(collect(adapter, resultOptions(initial, 'wrong-id'))).rejects.toThrow();
    expect((await adapter.getDiagnostics()).sessions[0].broken).toBe(true);
  });

  it('marks the session broken if ACP does not acknowledge cancellation', async () => {
    const adapter = createAdapter(5000, 100);
    adapters.push(adapter);
    const initial = options('mcp-unacknowledged-cancel', 'TRIGGER_MCP_IGNORE_CANCEL');
    const first = await collect(adapter, initial);
    const controller = new AbortController();
    const pending = collect(adapter, resultOptions(initial, callId(first), controller.signal));
    setTimeout(() => controller.abort(), 100);
    expect((await pending).at(-1)).toEqual({ type: 'finish', reason: 'aborted' });
    const session = (await adapter.getDiagnostics()).sessions[0];
    expect(session.broken).toBe(true);
    expect(session.inFlight).toBe(false);
  });

  it('expires an abandoned parked call and frees the in-flight state', async () => {
    const adapter = createAdapter(200);
    adapters.push(adapter);
    const initial = options('mcp-expiry', 'TRIGGER_MCP');
    const first = await collect(adapter, initial);
    callId(first);
    await waitUntil(async () => Boolean((await adapter.getDiagnostics()).sessions[0]?.broken));
    const session = (await adapter.getDiagnostics()).sessions[0];
    expect(session.inFlight).toBe(false);
    await expect(collect(adapter, resultOptions(initial, callId(first)))).rejects.toThrow(/broken/i);
  });

  it('uses unified launch spec for JS codexAcpPath and dynamic package version in initialize', async () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as { version: string };
    const jsAcpPath = '/opt/tools/codex-acp/dist/index.js';
    const extraArgs = ['--custom-flag'];
    let capturedOpts: AcpClientOptions | undefined;
    let capturedInitParams: Record<string, unknown> | undefined;

    const adapter = new CodexAcpAdapter(
      () => ({
        ...DEFAULT_CONFIG,
        codexAcpPath: jsAcpPath,
        extraArgs,
      }),
      undefined,
      (opts) => {
        capturedOpts = opts;
        const client = new AcpClient({ ...opts, command: process.execPath, args: [server] });
        const origRequest = client.request.bind(client);
        client.request = (method, params, reqOpts) => {
          if (method === 'initialize' && params && typeof params === 'object') {
            capturedInitParams = params as Record<string, unknown>;
          }
          return origRequest(method, params, reqOpts);
        };
        return client;
      },
    );
    adapters.push(adapter);

    const models = await adapter.listModels('codex-acp');
    expect(models.length).toBeGreaterThan(0);

    expect(capturedOpts?.command).toBe(process.execPath);
    expect(capturedOpts?.args).toEqual([jsAcpPath, ...extraArgs]);
    expect(capturedOpts?.env.CODEX_PATH).toBe(DEFAULT_CONFIG.codexPath);
    expect(capturedOpts?.env.INITIAL_AGENT_MODE).toBe(DEFAULT_CONFIG.initialAgentMode);
    expect(capturedOpts?.env.NO_BROWSER).toBe('1');
    if (process.versions.electron) {
      expect(capturedOpts?.env.ELECTRON_RUN_AS_NODE).toBe('1');
    } else {
      expect(capturedOpts?.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    }

    const clientInfo = capturedInitParams?.clientInfo as { name?: string; version?: string } | undefined;
    expect(clientInfo).toEqual({ name: 'dsh-codex-acp', version: pkg.version });
  });
});
