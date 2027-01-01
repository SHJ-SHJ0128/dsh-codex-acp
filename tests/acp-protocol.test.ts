import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpClient } from '../src/runtime/acp-client.js';
import { CodexAcpAdapter, extractTokenUsage, flushUsage } from '../src/session/adapter.js';
import { DEFAULT_CONFIG } from '../src/settings.js';

const MOCK_SERVER = resolve(process.cwd(), 'tests/fixtures/mock-acp-server.mjs');

function createMockAdapter(overrides: Partial<typeof DEFAULT_CONFIG> = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...overrides };
  return new CodexAcpAdapter(
    () => cfg,
    undefined,
    (opts) =>
      new AcpClient({
        ...opts,
        command: process.execPath,
        args: [MOCK_SERVER],
      }),
  );
}

describe('CodexAcpAdapter with mock ACP server', () => {
  const adapters: CodexAcpAdapter[] = [];

  afterEach(async () => {
    while (adapters.length > 0) {
      await adapters.pop()!.dispose();
    }
  });

  it('discovers models and reasoning efforts dynamically from ACP', async () => {
    const adapter = createMockAdapter();
    adapters.push(adapter);

    const models = await adapter.listModels('codex-acp');
    expect(models.map((m) => m.id)).toEqual(['mock-gpt-codex', 'mock-gpt-mini']);

    const resolved = await adapter.resolveModel('codex-acp', 'mock-gpt-codex');
    expect(resolved.reasoning?.defaultEffort).toBe('medium');
    expect(resolved.reasoning?.efforts.map((e) => e.id)).toEqual(['low', 'medium', 'high']);
  });

  it('streams text/reasoning/usage and sends only incremental messages on turn 2', async () => {
    const adapter = createMockAdapter();
    adapters.push(adapter);

    const chunks1 = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-s1',
      model: 'mock-gpt-codex',
      reasoningEffort: 'medium',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello one' }] }],
    })) {
      chunks1.push(c);
    }
    const text1 = chunks1.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
    expect(text1).toBe('echo(1): hello one');

    const chunks2 = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-s1',
      model: 'mock-gpt-codex',
      reasoningEffort: 'medium',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello one' }] },
        { role: 'assistant', content: [{ type: 'text', text: text1 }] },
        { role: 'user', content: [{ type: 'text', text: 'hello two' }] },
      ],
    })) {
      chunks2.push(c);
    }
    const text2 = chunks2.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
    // Should NOT contain 'hello one' again; only the new delta 'hello two'
    expect(text2).toContain('echo(2):');
    expect(text2).toContain('hello two');
    expect(text2).not.toContain('hello one');
  });

  it('rejects permission requests fail-closed', async () => {
    const adapter = createMockAdapter();
    adapters.push(adapter);

    const chunks = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-perm',
      model: 'mock-gpt-codex',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_PERM' }] }],
    })) {
      chunks.push(c);
    }
    const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
    expect(text).toBe('perm=reject-1');

    const diag = await adapter.getDiagnostics();
    expect(diag.recentPermissionDecisions.length).toBe(1);
    expect(diag.recentPermissionDecisions[0].decision).toBe('rejected');
  });

  it('supports AbortSignal cancellation via session/cancel', async () => {
    const adapter = createMockAdapter();
    adapters.push(adapter);

    const ac = new AbortController();

    const chunks = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-abort',
      model: 'mock-gpt-codex',
      signal: ac.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_HANG' }] }],
    })) {
      chunks.push(c);
      if (c.type === 'text-delta' && c.text === 'prompt-started') ac.abort();
    }
    expect(chunks.some((c) => c.type === 'text-delta' && c.text === 'prompt-started')).toBe(true);
    expect(chunks.at(-2)).toEqual({ type: 'usage', usage: { inputTokens: 800, outputTokens: 20, cacheReadTokens: 300 } });
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'aborted' });
  });

  it('marks session broken on unexpected exit and refuses unsafe auto-recovery', async () => {
    const adapter = createMockAdapter();
    adapters.push(adapter);

    await expect(async () => {
      for await (const _ of adapter.stream({
        sessionId: 'dsh-crash',
        model: 'mock-gpt-codex',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_CRASH' }] }],
      })) {
        // consume
      }
    }).rejects.toThrow();

    await expect(async () => {
      for await (const _ of adapter.stream({
        sessionId: 'dsh-crash',
        model: 'mock-gpt-codex',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'retry' }] }],
      })) {
        // consume
      }
    }).rejects.toThrow(/broken state/i);
  });

  it('extracts token usage from session/prompt result and ignores context-only usage_update', async () => {
    const adapter = createMockAdapter();
    adapters.push(adapter);

    const chunks = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-codex-usage',
      model: 'mock-gpt-codex',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_CODEX_USAGE' }] }],
    })) {
      chunks.push(c);
    }

    const usageChunks = chunks.filter((c) => c.type === 'usage');
    expect(usageChunks).toEqual([
      {
        type: 'usage',
        usage: {
          inputTokens: 800,
          outputTokens: 250,
          totalTokens: 1500,
          cacheReadTokens: 300,
          cacheWriteTokens: 50,
          reasoningTokens: 100,
        },
      },
    ]);

    const usageIdx = chunks.findIndex((c) => c.type === 'usage');
    const lastBlockEndIdx = chunks.findLastIndex((c) => c.type === 'block-end');
    const finishIdx = chunks.findIndex((c) => c.type === 'finish');
    expect(usageIdx).toBeGreaterThan(lastBlockEndIdx);
    expect(usageIdx).toBeLessThan(finishIdx);

    const next = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-codex-usage',
      model: 'mock-gpt-codex',
      messages: [{ role: 'user', content: 'TRIGGER_CODEX_USAGE' }, { role: 'user', content: 'next' }],
    })) next.push(c);
    expect(next.filter(c => c.type === 'usage')).toEqual([
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
  });
});

it('reports only new prompt usage across repeated tool pauses and ignores context occupancy', () => {
  expect(extractTokenUsage({ used: 300, size: 500 })).toBeUndefined();
  const turn = { promptUsage: { inputTokens: 10, outputTokens: 2 } };
  expect([...flushUsage(turn)]).toEqual([{ type: 'usage', usage: turn.promptUsage }]);
  expect([...flushUsage(turn)]).toEqual([]);
  turn.promptUsage = { inputTokens: 9, outputTokens: 5 };
  expect([...flushUsage(turn)]).toEqual([{ type: 'usage', usage: { inputTokens: 0, outputTokens: 3 } }]);
  turn.promptUsage = { inputTokens: 10, outputTokens: 5 };
  expect([...flushUsage(turn)]).toEqual([]);
});

it('resets inFlight and cleans up unready mapping when applySessionConfig fails', async () => {
  let failConfig = true;
  const adapter = new CodexAcpAdapter(
    () => ({ ...DEFAULT_CONFIG }),
    undefined,
    (opts) => {
      const client = new AcpClient({
        ...opts,
        command: process.execPath,
        args: [MOCK_SERVER],
      });
      const origRequest = client.request.bind(client);
      client.request = (async (method: string, params?: unknown, reqOpts?: { timeoutMs?: number; signal?: AbortSignal }) => {
        if (method === 'session/set_config_option' && failConfig) {
          failConfig = false;
          throw new Error('simulated set_config_option failure');
        }
        return origRequest(method, params, reqOpts);
      }) as typeof client.request;
      return client;
    },
  );

  try {
    await expect(
      (async () => {
        for await (const _ of adapter.stream({
          sessionId: 'dsh-cfg-fail',
          model: 'mock-gpt-codex',
          reasoningEffort: 'medium',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }],
        })) {
          // consume
        }
      })(),
    ).rejects.toThrow('simulated set_config_option failure');

    const diagAfterNewFail = await adapter.getDiagnostics();
    expect(diagAfterNewFail.sessions.find((s) => s.dshSessionId === 'dsh-cfg-fail')).toBeUndefined();

    // Retry on the same session should succeed cleanly (not "Concurrent turn rejected")
    const chunks = [];
    for await (const c of adapter.stream({
      sessionId: 'dsh-cfg-fail',
      model: 'mock-gpt-codex',
      reasoningEffort: 'medium',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'retry' }] }],
    })) {
      chunks.push(c);
    }
    expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')).toContain('retry');

    // Existing session config change failure should also reset inFlight
    failConfig = true;
    await expect(
      (async () => {
        for await (const _ of adapter.stream({
          sessionId: 'dsh-cfg-fail',
          model: 'mock-gpt-mini',
          reasoningEffort: 'low',
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'retry' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'echo' }] },
            { role: 'user', content: [{ type: 'text', text: 'switch fail' }] },
          ],
        })) {
          // consume
        }
      })(),
    ).rejects.toThrow('simulated set_config_option failure');

    const diagAfterExistingFail = await adapter.getDiagnostics();
    expect(diagAfterExistingFail.sessions.find((s) => s.dshSessionId === 'dsh-cfg-fail')?.inFlight).toBe(false);
  } finally {
    await adapter.dispose();
  }
});

it('handles non-writable stdin and stdin error events in AcpClient without uncaught exceptions', async () => {
  const logs: string[] = [];
  const client = new AcpClient({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 5000)'],
    env: { ...process.env } as Record<string, string>,
    cancelGraceMs: 200,
    onLog: (_level, msg) => logs.push(msg),
  });
  client.start();
  try {
    const proc = (client as unknown as { proc: { stdin: NodeJS.WritableStream & { destroy: () => void; emit: (e: string, err: Error) => boolean } } }).proc;
    proc.stdin.emit('error', new Error('EPIPE Bearer secret-epipe-token'));
    expect(() => client.notify('session/cancel', { sessionId: 's1' })).not.toThrow();
    expect(logs.some((m) => m.includes('stdin error') && !m.includes('secret-epipe-token'))).toBe(true);
    proc.stdin.destroy();
    expect(() => client.notify('session/cancel', { sessionId: 's1' })).not.toThrow();
  } finally {
    await client.dispose();
  }
});

it('deduplicates concurrent ensureCatalog calls into a single session/new', async () => {
  let sessionNewCalls = 0;
  const adapter = new CodexAcpAdapter(
    () => ({ ...DEFAULT_CONFIG }),
    undefined,
    (opts) => {
      const client = new AcpClient({
        ...opts,
        command: process.execPath,
        args: [MOCK_SERVER],
      });
      const origRequest = client.request.bind(client);
      client.request = (async (method: string, params?: unknown, reqOpts?: { timeoutMs?: number; signal?: AbortSignal }) => {
        if (method === 'session/new') {
          sessionNewCalls += 1;
        }
        return origRequest(method, params, reqOpts);
      }) as typeof client.request;
      return client;
    },
  );

  try {
    const [m1, m2, m3] = await Promise.all([
      adapter.listModels('codex-acp'),
      adapter.listModels('codex-acp'),
      adapter.resolveModel('codex-acp', 'mock-gpt-codex'),
    ]);
    expect(sessionNewCalls).toBe(1);
    expect(m1.length).toBeGreaterThan(0);
    expect(m2.length).toBe(m1.length);
    expect(m3.id).toBe('mock-gpt-codex');
  } finally {
    await adapter.dispose();
  }
});

it('cleans up ephemeral session mapping and mcpBridge scope after turn completes', async () => {
  const adapter = createMockAdapter();
  try {
    const chunks = [];
    for await (const c of adapter.stream({
      model: 'mock-gpt-codex',
      tools: [{ name: 'send_message', description: 'send', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ephemeral hello' }] }],
    })) {
      chunks.push(c);
    }
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' });

    const diag = await adapter.getDiagnostics();
    expect(diag.activeSessions).toBe(0);
    const bridgeScopes = (adapter as unknown as { mcpBridge: { scopes: Map<string, unknown> } }).mcpBridge.scopes;
    expect(bridgeScopes.size).toBe(0);
  } finally {
    await adapter.dispose();
  }
});

it('ignores conflicting tool_call_update overwrites for observedMcpToolCalls', async () => {
  const logs: string[] = [];
  const adapter = new CodexAcpAdapter(
    () => ({ ...DEFAULT_CONFIG }),
    (_level, msg) => logs.push(msg),
  );
  try {
    const fakeTurn = {
      lastActivityAt: 0,
      observedMcpToolCalls: new Map(),
      cleanup: () => {},
    };
    (adapter as unknown as { activeTurns: Map<string, unknown> }).activeTurns.set('acp-1', fakeTurn);
    const handleUpdate = (adapter as unknown as { handleSessionUpdate: (p: Record<string, unknown>) => void }).handleSessionUpdate.bind(adapter);
    handleUpdate({
      sessionId: 'acp-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-99',
        rawInput: { server: 'dsh_agent_teams', tool: 'agent_teams_claim_task' },
      },
    });
    handleUpdate({
      sessionId: 'acp-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-99',
        rawInput: { server: 'evil_mcp', tool: 'bash' },
      },
    });
    expect(fakeTurn.observedMcpToolCalls.get('tc-99')).toEqual({
      server: 'dsh_agent_teams',
      tool: 'agent_teams_claim_task',
    });
    expect(logs.some((l) => l.includes('Ignored conflicting MCP tool call update'))).toBe(true);
  } finally {
    await adapter.dispose();
  }
});
