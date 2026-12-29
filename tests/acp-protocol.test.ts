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
