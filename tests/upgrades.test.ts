import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildStatusSnapshot,
  classifyBinarySourceLabel,
  formatStatusMarkdown,
  friendlyErrorHint,
  parseQuotaSummary,
} from '../src/diagnostics/status.js';
import { MCP_BRIDGE_SERVER_NAME } from '../src/bridge/agent-teams-mcp-bridge.js';
import { AcpClient } from '../src/runtime/acp-client.js';
import { redactEmails, redactForDiagnostics, redactHomePath } from '../src/runtime/redact.js';
import { buildIncrementalPromptParts, CodexAcpAdapter } from '../src/session/adapter.js';
import { parseCatalogFromSessionSetup } from '../src/session/catalog.js';
import { DEFAULT_CONFIG } from '../src/settings.js';

const MOCK_SERVER = resolve(process.cwd(), 'tests/fixtures/mock-acp-server.mjs');

describe('diagnostics, quota parsing, and redaction', () => {
  it('parses real codex-acp quota/status pools and meters', () => {
    const parsed = parseQuotaSummary({
      available: true,
      updatedAt: 1700000000000,
      data: {
        pools: [
          {
            poolId: 'codex',
            state: 'available',
            meters: [
              {
                meterId: 'primary',
                label: '5h limit',
                usedPercent: 59,
                window: 'PT5H',
                resetsAt: '2027-01-01T21:06:09.000Z',
              },
              {
                meterId: 'secondary',
                label: 'Weekly limit',
                usedPercent: 9,
                window: 'P7D',
                resetsAt: '2027-01-08T16:06:09.000Z',
              },
            ],
          },
          {
            poolId: 'credits',
            label: 'Credits',
            state: 'exhausted',
            meters: [{ meterId: 'balance', remaining: 0, unit: 'credits', status: 'exceeded' }],
          },
        ],
      },
    });

    expect(parsed.available).toBe(true);
    expect(parsed.parsed).toBe(true);
    expect(parsed.pools).toHaveLength(2);
    expect(parsed.pools[0].meters[0].remainingPercent).toBe(41);
    expect(parsed.pools[0].meters[0].windowLabel).toBe('5 小时窗口');
    expect(parsed.pools[0].meters[1].remainingPercent).toBe(91);
    expect(parsed.pools[0].meters[1].windowLabel).toBe('每周窗口');
    expect(parsed.pools[1].meters[0].remaining).toBe(0);
    expect(parsed.pools[1].meters[0].status).toBe('exceeded');
  });

  it('falls back safely with redacted summary on unrecognized quota schema', () => {
    const parsed = parseQuotaSummary({
      available: true,
      data: { note: 'owner user@example.com token=secret123 sk-proj-1234567890abcdef' },
    });
    expect(parsed.available).toBe(true);
    expect(parsed.parsed).toBe(false);
    expect(parsed.rawSummary).toContain('[REDACTED_EMAIL]');
    expect(parsed.rawSummary).toContain('[REDACTED]');
    expect(parsed.rawSummary).not.toContain('user@example.com');
    expect(parsed.rawSummary).not.toContain('secret123');
    expect(parsed.rawSummary).not.toContain('sk-proj-1234567890abcdef');
  });

  it('redacts home paths, emails, and builds issue-safe diagnostics', () => {
    expect(redactHomePath('/Users/alice/project/file.ts')).toBe('~/project/file.ts');
    expect(redactHomePath('/home/bob/.codex/auth.json')).toBe('~/.codex/auth.json');
    expect(redactEmails('contact alice@example.org now')).toBe('contact [REDACTED_EMAIL] now');
    expect(redactForDiagnostics('/Users/alice Bearer tok123 alice@example.org')).toBe(
      '~ Bearer [REDACTED] [REDACTED_EMAIL]',
    );

    expect(classifyBinarySourceLabel('path')).toBe('系统');
    expect(classifyBinarySourceLabel('default')).toBe('系统');
    expect(classifyBinarySourceLabel('bundled')).toBe('内置回退');
    expect(classifyBinarySourceLabel('custom')).toBe('自定义');

    expect(friendlyErrorHint('Codex authentication required')).toContain('codex login');
    expect(friendlyErrorHint('HTTP 401 Unauthorized')).toContain('codex login');
    expect(friendlyErrorHint('Unable to parse Codex CLI version from "/bin/codex"')).toContain('升级');
    expect(friendlyErrorHint('Codex CLI version 0.1.0 is below minimum required 0.166.0')).toContain('升级');
    expect(friendlyErrorHint('protocol version mismatch')).toBeUndefined();
    expect(friendlyErrorHint('connect failed on port 14012')).toBeUndefined();
    expect(friendlyErrorHint('ACP session is in broken state')).toContain('重置会话');

    const snap = buildStatusSnapshot({
      connected: true,
      codexProbe: {
        configuredPath: '/opt/homebrew/bin/codex',
        realPath: '/Users/alice/bin/codex',
        version: '0.166.0',
        rawVersionOutput: 'codex 0.166.0',
        source: 'path',
      },
      codexAcpProbe: {
        configuredPath: '/opt/homebrew/bin/codex-acp',
        realPath: '/Users/alice/app/node_modules/@agentclientprotocol/codex-acp/dist/index.js',
        version: '2.18.0',
        rawVersionOutput: '2.18.0',
        source: 'bundled',
      },
      quota: { available: false, reason: 'auth required for alice@example.org' },
      activeSessions: 1,
      sessions: [
        {
          dshSessionId: 'dsh-secret-1',
          acpSessionIdRedacted: 'acp-12...abcd',
          model: 'gpt-test',
          syncedMessageCount: 2,
          broken: false,
          inFlight: false,
        },
      ],
      recentPermissionDecisions: [],
    });

    expect(snap.diagnosticText).not.toContain('alice');
    expect(snap.diagnosticText).not.toContain('dsh-secret-1');
    expect(snap.codex?.sourceLabel).toBe('系统');
    expect(snap.codexAcp?.sourceLabel).toBe('内置回退');
    expect(snap.hint).toContain('codex login');
    expect(formatStatusMarkdown(snap)).toContain('内置回退');
  });
});

describe('multimodal image support', () => {
  const setupPayload = {
    configOptions: [
      {
        id: 'model',
        category: 'model',
        options: [{ value: 'gpt-codex', name: 'GPT Codex' }],
      },
    ],
  };

  it('declares image inputModality only when supportsImage is true', () => {
    const textOnly = parseCatalogFromSessionSetup(setupPayload);
    expect(textOnly.models[0].inputModalities).toEqual(['text']);

    const disabled = parseCatalogFromSessionSetup(setupPayload, { supportsImage: false });
    expect(disabled.models[0].inputModalities).toEqual(['text']);

    const enabled = parseCatalogFromSessionSetup(setupPayload, { supportsImage: true });
    expect(enabled.models[0].inputModalities).toEqual(['text', 'image']);
  });

  it('converts retained images to ACP image blocks preserving order', async () => {
    const rawBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const parts = await buildIncrementalPromptParts(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this:' },
            {
              type: 'image',
              attachment: {
                attachmentId: 'att-1',
                mediaType: 'image/png',
                bytes: rawBytes.byteLength,
                width: 10,
                height: 10,
                name: 'shot.png',
              },
            },
            { type: 'text', text: 'What is shown?' },
          ],
        },
      ],
      0,
      {
        supportsImage: true,
        readImageAttachment: async (ref) => ({ ref, data: rawBytes }),
      },
    );

    expect(parts).toEqual([
      { type: 'text', text: 'Look at this:' },
      { type: 'image', data: Buffer.from(rawBytes).toString('base64'), mimeType: 'image/png' },
      { type: 'text', text: 'What is shown?' },
    ]);
  });

  it('emits placeholder text for offloaded images without reading bytes', async () => {
    let readCalls = 0;
    const parts = await buildIncrementalPromptParts(
      [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              offloaded: true,
              attachment: {
                attachmentId: 'att-off',
                mediaType: 'image/png',
                bytes: 500,
                width: 100,
                height: 100,
                name: 'old.png',
              },
            },
          ],
        },
      ],
      0,
      {
        supportsImage: true,
        readImageAttachment: async (ref) => {
          readCalls += 1;
          return { ref, data: new Uint8Array([1]) };
        },
        resolveImageHostPath: () => '/tmp/dsh/old.png',
      },
    );

    expect(readCalls).toBe(0);
    expect(parts).toEqual([
      { type: 'text', text: '[Offloaded image: old.png (read-only path: /tmp/dsh/old.png)]' },
    ]);
  });

  it('degrades gracefully when unsupported, oversized, bad mime, or reader throws', async () => {
    const baseRef = {
      attachmentId: 'att-err',
      mediaType: 'image/png',
      bytes: 16,
      width: 1,
      height: 1,
      name: 'pic.png',
    };

    const unsupported = await buildIncrementalPromptParts(
      [{ role: 'user', content: [{ type: 'image', attachment: baseRef }] }],
      0,
      { supportsImage: false },
    );
    expect((unsupported[0] as { text: string }).text).toContain('does not support image input');

    const oversized = await buildIncrementalPromptParts(
      [{ role: 'user', content: [{ type: 'image', attachment: { ...baseRef, bytes: 999 } }] }],
      0,
      { supportsImage: true, maxImageBytes: 100, readImageAttachment: async (ref) => ({ ref, data: new Uint8Array([1]) }) },
    );
    expect((oversized[0] as { text: string }).text).toContain('exceeds max size');

    const badMime = await buildIncrementalPromptParts(
      [{ role: 'user', content: [{ type: 'image', attachment: { ...baseRef, mediaType: 'text/plain' } }] }],
      0,
      { supportsImage: true, readImageAttachment: async (ref) => ({ ref, data: new Uint8Array([1]) }) },
    );
    expect((badMime[0] as { text: string }).text).toContain('unsupported media type');

    const failed = await buildIncrementalPromptParts(
      [{ role: 'user', content: [{ type: 'image', attachment: baseRef }] }],
      0,
      {
        supportsImage: true,
        readImageAttachment: async () => {
          throw new Error('disk read failed Bearer secret-tok');
        },
      },
    );
    expect((failed[0] as { text: string }).text).toContain('Image unavailable: pic.png');
    expect((failed[0] as { text: string }).text).not.toContain('secret-tok');
  });
});

describe('native tool progress, quota refresh, reconnect, and resetSession', () => {
  const adapters: CodexAcpAdapter[] = [];

  afterEach(async () => {
    while (adapters.length > 0) {
      await adapters.pop()!.dispose();
    }
  });

  it('surfaces redacted native tool progress in reasoning without interfering with MCP bridge calls', async () => {
    let onSessionUpdate: ((params: Record<string, unknown>) => void) | undefined;
    const adapter = new CodexAcpAdapter(
      () => ({ ...DEFAULT_CONFIG }),
      undefined,
      (opts) => {
        onSessionUpdate = opts.onSessionUpdate;
        const client = new AcpClient({ ...opts, command: process.execPath, args: [MOCK_SERVER] });
        const origReq = client.request.bind(client);
        client.request = (async (method: string, params?: unknown, reqOpts?: { timeoutMs?: number; signal?: AbortSignal }) => {
          if (method === 'session/prompt') {
            const sid = (params as { sessionId: string }).sessionId;
            queueMicrotask(() => {
              // Native tool call (should emit redacted progress in reasoning block)
              onSessionUpdate?.({
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'native-1',
                  title: 'Run curl Bearer secret-xyz',
                  status: 'in_progress',
                },
              });
              // Duplicate update (should be deduped)
              onSessionUpdate?.({
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'native-1',
                  status: 'in_progress',
                },
              });
              // Completion update (should preserve title)
              onSessionUpdate?.({
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'native-1',
                  status: 'completed',
                },
              });
              // AgentTeams MCP bridge tool call (must NOT emit native progress)
              onSessionUpdate?.({
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'mcp-1',
                  title: 'send_message',
                  rawInput: { server: MCP_BRIDGE_SERVER_NAME, tool: 'send_message' },
                  status: 'in_progress',
                },
              });
            });
          }
          return origReq(method, params, reqOpts);
        }) as typeof client.request;
        return client;
      },
    );
    adapters.push(adapter);

    const chunks = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-progress-test',
      model: 'mock-gpt-codex',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) {
      chunks.push(c);
    }

    const reasoning = chunks
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('');
    expect(reasoning).toContain('[工具] 运行中：Run curl Bearer [REDACTED]');
    expect(reasoning).toContain('[工具] 已完成：Run curl Bearer [REDACTED]');
    expect(reasoning).not.toContain('secret-xyz');
    expect(reasoning).not.toContain('send_message');
    expect(reasoning.match(/运行中：Run curl/g)?.length).toBe(1);
    expect(chunks.some((c) => c.type === 'tool-call-delta')).toBe(false);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('recovers a broken session via explicit resetSession and refuses in-flight reset', async () => {
    let closedSessions: string[] = [];
    let activeClient: AcpClient | undefined;
    const adapter = new CodexAcpAdapter(
      () => ({ ...DEFAULT_CONFIG }),
      undefined,
      (opts) => {
        activeClient = new AcpClient({ ...opts, command: process.execPath, args: [MOCK_SERVER] });
        const origReq = activeClient.request.bind(activeClient);
        activeClient.request = (async (method: string, params?: unknown, reqOpts?: { timeoutMs?: number; signal?: AbortSignal }) => {
          if (method === 'session/close') {
            closedSessions.push((params as { sessionId: string }).sessionId);
          }
          return origReq(method, params, reqOpts);
        }) as typeof activeClient.request;
        return activeClient;
      },
    );
    adapters.push(adapter);

    // Missing session reset is a safe no-op
    expect(await adapter.resetSession('dsh-missing')).toEqual({ reset: true, previousState: 'missing' });

    // Establish a session first
    for await (const _ of adapter.stream({
      sessionId: 'dsh-reset-me',
      model: 'mock-gpt-codex',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }],
    })) {
      // consume
    }
    const firstAcpId = adapter.getAcpSessionId('dsh-reset-me');
    expect(firstAcpId).toBeTruthy();

    // Force in-flight guard check
    const store = (adapter as unknown as { sessionStore: { markInFlight: (id: string, v: boolean) => void; markBroken: (id: string, r: string) => void } }).sessionStore;
    store.markInFlight('dsh-reset-me', true);
    await expect(adapter.resetSession('dsh-reset-me')).rejects.toThrow(/in-flight/i);
    await expect(adapter.reconnect()).rejects.toThrow(/in-flight/i);

    // Mark broken -> stream must refuse silent recovery
    store.markBroken('dsh-reset-me', 'simulated crash');
    await expect(
      (async () => {
        for await (const _ of adapter.stream({
          sessionId: 'dsh-reset-me',
          model: 'mock-gpt-codex',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }],
        })) {
          // consume
        }
      })(),
    ).rejects.toThrow(/broken state/i);

    // Explicit resetSession clears broken state and closes previous ACP session best-effort
    const resetRes = await adapter.resetSession('dsh-reset-me');
    expect(resetRes).toEqual({ reset: true, previousState: 'broken' });
    expect(closedSessions).toContain(firstAcpId);

    // Next stream starts a brand-new ACP session cleanly
    const chunks = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-reset-me',
      model: 'mock-gpt-codex',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'fresh start' }] }],
    })) {
      chunks.push(c);
    }
    const secondAcpId = adapter.getAcpSessionId('dsh-reset-me');
    expect(secondAcpId).toBeTruthy();
    expect(secondAcpId).not.toBe(firstAcpId);
    expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')).toContain('fresh start');

    // refreshQuota works and stamps updatedAt
    const quota = await adapter.refreshQuota();
    expect(quota.available).toBe(true);
    expect(typeof quota.updatedAt).toBe('number');
  });

  it('captures promptCapabilities.image from initialize and surfaces image modality in catalog', async () => {
    const adapter = new CodexAcpAdapter(
      () => ({ ...DEFAULT_CONFIG }),
      undefined,
      (opts) => {
        const client = new AcpClient({ ...opts, command: process.execPath, args: [MOCK_SERVER] });
        const origReq = client.request.bind(client);
        client.request = (async (method: string, params?: unknown, reqOpts?: { timeoutMs?: number; signal?: AbortSignal }) => {
          const res = await origReq(method, params, reqOpts);
          if (method === 'initialize') {
            return {
              ...(res as Record<string, unknown>),
              agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } },
            };
          }
          return res;
        }) as typeof client.request;
        return client;
      },
    );
    adapters.push(adapter);

    const models = await adapter.listModels('codex-acp');
    expect(models.length).toBeGreaterThan(0);
    expect(models[0].inputModalities).toEqual(['text', 'image']);
    const diag = await adapter.getDiagnostics();
    expect(diag.promptCapabilities).toEqual({ image: true, embeddedContext: true });
  });

  it('aborts cleanly after buildIncrementalPromptParts without calling session/prompt', async () => {
    const ac = new AbortController();
    let promptCalled = false;
    const adapter = new CodexAcpAdapter(
      () => ({ ...DEFAULT_CONFIG }),
      undefined,
      (opts) => {
        const client = new AcpClient({ ...opts, command: process.execPath, args: [MOCK_SERVER] });
        const origReq = client.request.bind(client);
        client.request = (async (method: string, params?: unknown, reqOpts?: { timeoutMs?: number; signal?: AbortSignal }) => {
          const res = await origReq(method, params, reqOpts);
          if (method === 'initialize') {
            return { ...(res as Record<string, unknown>), agentCapabilities: { promptCapabilities: { image: true } } };
          }
          if (method === 'session/prompt') promptCalled = true;
          return res;
        }) as typeof client.request;
        return client;
      },
      {
        readImageAttachment: async (ref) => {
          ac.abort();
          return { ref, data: new Uint8Array([137, 80, 78, 71]) };
        },
      },
    );
    adapters.push(adapter);

    const chunks = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-abort-after-img',
      model: 'mock-gpt-codex',
      signal: ac.signal,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              attachment: { attachmentId: 'att-a', mediaType: 'image/png', bytes: 4, width: 1, height: 1, name: 'a.png' },
            },
          ],
        },
      ],
    })) {
      chunks.push(c);
    }

    expect(promptCalled).toBe(false);
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'aborted' });
    const diag = await adapter.getDiagnostics();
    expect(diag.sessions.find((s) => s.dshSessionId === 'dsh-abort-after-img')?.inFlight).toBe(false);
  });

  it('inserts a leading newline when native tool progress follows reasoning without trailing newline', async () => {
    let onSessionUpdate: ((params: Record<string, unknown>) => void) | undefined;
    const adapter = new CodexAcpAdapter(
      () => ({ ...DEFAULT_CONFIG }),
      undefined,
      (opts) => {
        onSessionUpdate = opts.onSessionUpdate;
        const client = new AcpClient({ ...opts, command: process.execPath, args: [MOCK_SERVER] });
        const origReq = client.request.bind(client);
        client.request = (async (method: string, params?: unknown, reqOpts?: { timeoutMs?: number; signal?: AbortSignal }) => {
          if (method === 'session/prompt') {
            const sid = (params as { sessionId: string }).sessionId;
            queueMicrotask(() => {
              onSessionUpdate?.({
                sessionId: sid,
                update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'checking files' } },
              });
              onSessionUpdate?.({
                sessionId: sid,
                update: { sessionUpdate: 'tool_call', toolCallId: 't-nl', title: 'ls', status: 'in_progress' },
              });
            });
          }
          return origReq(method, params, reqOpts);
        }) as typeof client.request;
        return client;
      },
    );
    adapters.push(adapter);

    const chunks = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-newline-test',
      model: 'mock-gpt-codex',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      chunks.push(c);
    }

    const reasoning = chunks
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('');
    expect(reasoning).toContain('checking files\n> [工具] 运行中：ls\n');
  });
});
