import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST,
  AgentTeamsMcpBridge,
  filterAgentTeamsTools,
} from '../src/bridge/agent-teams-mcp-bridge.js';
import { DshApprovalPermissionHandler } from '../src/session/permission.js';

const require = createRequire(import.meta.url);
const PKG_VERSION = (require('../package.json') as { version: string }).version;

describe('AgentTeamsMcpBridge tool filtering', () => {
  it('allows only AgentTeams coordination tools and excludes file/shell tools', () => {
    const filtered = filterAgentTeamsTools([
      { name: 'read', description: 'read file', parameters: {} },
      { name: 'write', description: 'write file', parameters: {} },
      { name: 'edit', description: 'edit file', parameters: {} },
      { name: 'bash', description: 'run bash', parameters: {} },
      { name: 'send_message', description: 'send message', parameters: {} },
      { name: 'agent_teams_update_task', description: 'update task', parameters: {} },
      { name: 'list_agents', description: 'list agents', parameters: {} },
    ]);
    expect(filtered.map((t) => t.name)).toEqual([
      'send_message',
      'agent_teams_update_task',
      'list_agents',
    ]);
    expect(AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST.has('bash')).toBe(false);
    expect(AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST.has('write')).toBe(false);
  });

  it('parks tools/call over HTTP and resolves when DSH supplies tool result', async () => {
    const bridge = new AgentTeamsMcpBridge();
    try {
      let capturedCallId = '';
      const endpoint = await bridge.registerScope(
        'member-1',
        [{ name: 'send_message', description: 'send', parameters: { type: 'object' } }],
        (call) => {
          capturedCallId = call.callId;
          setTimeout(() => {
            bridge.resolveToolResult('member-1', call.callId, 'Delivered to lead', false);
          }, 20);
        },
      );

      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [endpoint.headers[0].name]: endpoint.headers[0].value,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'send_message', arguments: { agent: 'lead', message: 'done' } },
        }),
      });
      const json = (await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(capturedCallId).toMatch(/^dsh-mcp-/);
      expect(json.result.isError).toBe(false);
      expect(json.result.content[0].text).toBe('Delivered to lead');
    } finally {
      await bridge.dispose();
    }
  });

  it('enforces the allowlist at registration even for unfiltered callers', async () => {
    const bridge = new AgentTeamsMcpBridge();
    try {
      const endpoint = await bridge.registerScope('member', [
        { name: 'bash', description: 'shell', parameters: {} },
        { name: 'send_message', description: 'message', parameters: {} },
      ]);
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [endpoint.headers[0].name]: endpoint.headers[0].value },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      const body = await res.json() as { result: { tools: Array<{ name: string }> } };
      expect(body.result.tools.map((tool) => tool.name)).toEqual(['send_message']);
    } finally {
      await bridge.dispose();
    }
  });

  it('returns 400 JSON for malformed URL encoding without crashing', async () => {
    const bridge = new AgentTeamsMcpBridge();
    try {
      const port = await bridge.ensureStarted();
      const res = await fetch(`http://127.0.0.1:${port}/mcp/%E0%A4%A`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Malformed URL');
    } finally {
      await bridge.dispose();
    }
  });

  it('rejects oversized JSON body with 413', async () => {
    const bridge = new AgentTeamsMcpBridge();
    try {
      const endpoint = await bridge.registerScope('member-big', [
        { name: 'send_message', description: 'send', parameters: {} },
      ]);
      const oversized = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'a'.repeat(1024 * 1024 + 64) });
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [endpoint.headers[0].name]: endpoint.headers[0].value,
        },
        body: oversized,
      });
      expect(res.status).toBe(413);
      const body = (await res.json()) as { error?: { message?: string } };
      expect(body.error?.message).toContain('exceeds limit');
    } finally {
      await bridge.dispose();
    }
  });

  it('rejects illegal Origin headers and allows loopback origins', async () => {
    const bridge = new AgentTeamsMcpBridge();
    try {
      const endpoint = await bridge.registerScope('member-origin', [
        { name: 'send_message', description: 'send', parameters: {} },
      ]);
      const evilRes = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Origin: 'https://evil.example',
          [endpoint.headers[0].name]: endpoint.headers[0].value,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(evilRes.status).toBe(403);

      const localRes = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Origin: 'http://127.0.0.1:50538',
          [endpoint.headers[0].name]: endpoint.headers[0].value,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(localRes.status).toBe(200);
    } finally {
      await bridge.dispose();
    }
  });

  it('cleans up parked tool call when client disconnects prematurely', async () => {
    const bridge = new AgentTeamsMcpBridge();
    try {
      let callStartedResolve: (() => void) | undefined;
      const callStarted = new Promise<void>((r) => {
        callStartedResolve = r;
      });
      const endpoint = await bridge.registerScope(
        'member-dc',
        [{ name: 'send_message', description: 'send', parameters: { type: 'object' } }],
        () => {
          callStartedResolve?.();
        },
      );
      const ac = new AbortController();
      const reqPromise = fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [endpoint.headers[0].name]: endpoint.headers[0].value,
        },
        signal: ac.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'send_message', arguments: { agent: 'lead', message: 'hi' } },
        }),
      }).catch(() => undefined);

      await callStarted;
      expect(bridge.hasParkedCalls('member-dc')).toBe(true);
      ac.abort();
      await reqPromise;

      const deadline = Date.now() + 2000;
      while (bridge.hasParkedCalls('member-dc') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(bridge.hasParkedCalls('member-dc')).toBe(false);
    } finally {
      await bridge.dispose();
    }
  });

  it('reports serverInfo.version matching package.json on initialize', async () => {
    const bridge = new AgentTeamsMcpBridge();
    try {
      const endpoint = await bridge.registerScope('member-ver', [
        { name: 'send_message', description: 'send', parameters: {} },
      ]);
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [endpoint.headers[0].name]: endpoint.headers[0].value,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      const json = (await res.json()) as { result: { serverInfo: { version: string } } };
      expect(json.result.serverInfo.version).toBe(PKG_VERSION);
    } finally {
      await bridge.dispose();
    }
  });
});

describe('DshApprovalPermissionHandler', () => {
  const sampleReq = {
    sessionId: 'acp-sess-1',
    toolCall: {
      toolCallId: 'tc-1',
      name: 'apply_patch',
      kind: 'edit',
      rawInput: { file_path: '/private/tmp/test-ws/note.txt' },
    },
    options: [
      { optionId: 'allow-once-1', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject-once-1', kind: 'reject_once', name: 'Reject once' },
    ],
  };

  it('maps allowed-once to allow_once and includes workspace/target/member in reason', async () => {
    let capturedReason = '';
    const handler = new DshApprovalPermissionHandler({
      getApprovalService: () => ({
        async request(req) {
          capturedReason = req.displayReason?.zh ?? req.reason ?? '';
          return 'allowed-once';
        },
      }),
      getTurnContext: () => ({
        acpSessionId: 'acp-sess-1',
        dshSessionId: 'dsh-member-1',
        cwd: '/private/tmp/test-ws',
        agent: { id: 'dsh-member-1' },
        memberLabel: 'codex-worker',
      }),
    });

    const res = await handler.handle(sampleReq);
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once-1' } });
    expect(capturedReason).toContain('codex-worker');
    expect(capturedReason).toContain('/private/tmp/test-ws/note.txt');
    expect(capturedReason).toContain('/private/tmp/test-ws');
    expect(handler.recentDecisions[0].decision).toBe('allowed-once');
  });

  it('maps rejected and unavailable to reject_once (fail-closed)', async () => {
    const rejectedHandler = new DshApprovalPermissionHandler({
      getApprovalService: () => ({ async request() { return 'rejected'; } }),
      getTurnContext: () => ({ acpSessionId: 'acp-sess-1', dshSessionId: 'm1', cwd: '/tmp', agent: { id: 'm1' } }),
    });
    expect(await rejectedHandler.handle(sampleReq)).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once-1' },
    });

    const unavailableHandler = new DshApprovalPermissionHandler({
      getApprovalService: () => ({ async request() { return 'unavailable'; } }),
      getTurnContext: () => ({ acpSessionId: 'acp-sess-1', dshSessionId: 'm1', cwd: '/tmp', agent: { id: 'm1' } }),
    });
    expect(await unavailableHandler.handle(sampleReq)).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once-1' },
    });
  });

  it('fails closed on approval timeout', async () => {
    const timeoutHandler = new DshApprovalPermissionHandler({
      getTimeoutMs: () => 30,
      getApprovalService: () => ({
        request(req) {
          return new Promise((resolve) => {
            req.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true });
          });
        },
      }),
      getTurnContext: () => ({ acpSessionId: 'acp-sess-1', dshSessionId: 'm1', cwd: '/tmp', agent: { id: 'm1' } }),
    });

    const res = await timeoutHandler.handle(sampleReq);
    expect(res).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(timeoutHandler.recentDecisions[0].reason).toContain('timed out');
  });

  it('fails closed even if the approval service ignores cancellation', async () => {
    const handler = new DshApprovalPermissionHandler({
      getTimeoutMs: () => 20,
      getApprovalService: () => ({ request: () => new Promise(() => {}) }),
      getTurnContext: () => ({ acpSessionId: 'acp-sess-1', dshSessionId: 'm1', cwd: '/tmp', agent: { id: 'm1' } }),
    });
    expect(await handler.handle(sampleReq)).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(handler.recentDecisions[0].reason).toContain('timed out');
  });

  it('fails closed when approval.request returns allowed-once after abort', async () => {
    const ac = new AbortController();
    const handler = new DshApprovalPermissionHandler({
      getApprovalService: () => ({
        async request() {
          ac.abort();
          return 'allowed-once';
        },
      }),
      getTurnContext: () => ({
        acpSessionId: 'acp-sess-1',
        dshSessionId: 'm1',
        cwd: '/tmp',
        agent: { id: 'm1' },
        signal: ac.signal,
      }),
    });
    const res = await handler.handle(sampleReq);
    expect(res).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(handler.recentDecisions[0].decision).toBe('cancelled');

    const turnCtxAborted: {
      acpSessionId: string;
      dshSessionId: string;
      cwd: string;
      agent: { readonly id: string };
      aborted: boolean;
    } = {
      acpSessionId: 'acp-sess-1',
      dshSessionId: 'm2',
      cwd: '/tmp',
      agent: { id: 'm2' },
      aborted: false,
    };
    const handler2 = new DshApprovalPermissionHandler({
      getApprovalService: () => ({
        async request() {
          turnCtxAborted.aborted = true;
          return 'allowed-once';
        },
      }),
      getTurnContext: () => turnCtxAborted,
    });
    expect(await handler2.handle(sampleReq)).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('enforces rawInput consistency and single-use consumption on bridge handoffs', async () => {
    const consumed = new Set<string>();
    const handler = new DshApprovalPermissionHandler({
      getApprovalService: () => ({ async request() { return 'rejected'; } }),
      getTurnContext: () => ({
        acpSessionId: 'acp-sess-1',
        dshSessionId: 'm1',
        cwd: '/tmp',
        agent: { id: 'm1' },
        bridgeAllowedTools: new Set(['agent_teams_claim_task']),
        getObservedMcpToolCall: (id) =>
          id === 'once-call' ? { server: 'dsh_agent_teams', tool: 'agent_teams_claim_task' } : undefined,
        consumeObservedMcpToolCall: (id) => {
          if (consumed.has(id)) return false;
          consumed.add(id);
          return true;
        },
      }),
    });

    const opts = [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ];

    // Mismatched rawInput.server must fail closed and NOT consume the valid call
    expect(
      await handler.handle({
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'once-call', kind: 'execute', rawInput: { server: 'evil_mcp', tool: 'agent_teams_claim_task' } },
        _meta: { is_mcp_tool_approval: true },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });

    // Mismatched rawInput.tool must fail closed
    expect(
      await handler.handle({
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'once-call', kind: 'execute', rawInput: { server: 'dsh_agent_teams', tool: 'bash' } },
        _meta: { is_mcp_tool_approval: true },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });

    // First valid handoff succeeds and consumes once-call
    expect(
      await handler.handle({
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'once-call', kind: 'execute', rawInput: { server: 'dsh_agent_teams', tool: 'agent_teams_claim_task' } },
        _meta: { is_mcp_tool_approval: true },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });

    // Replay of the same toolCallId must fail closed
    expect(
      await handler.handle({
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'once-call', kind: 'execute', rawInput: { server: 'dsh_agent_teams', tool: 'agent_teams_claim_task' } },
        _meta: { is_mcp_tool_approval: true },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });

  it('unblocks verified dsh_agent_teams coordination tool handoffs without relaxing native tools', async () => {
    const handler = new DshApprovalPermissionHandler({
      // Even when DSH interactive approval is unavailable/never, verified bridge handoffs proceed to DSH agentLoop
      getApprovalService: () => ({ async request() { return 'rejected'; } }),
      getTurnContext: () => ({
        acpSessionId: 'acp-sess-1',
        dshSessionId: 'm1',
        cwd: '/tmp',
        agent: { id: 'm1' },
        bridgeAllowedTools: new Set(['agent_teams_claim_task', 'agent_teams_send_message']),
        getObservedMcpToolCall: (id) =>
          id === 'mcp-call-1' ? { server: 'dsh_agent_teams', tool: 'agent_teams_claim_task' } : undefined,
      }),
    });

    const res = await handler.handle({
      sessionId: 'acp-sess-1',
      toolCall: { toolCallId: 'mcp-call-1', kind: 'execute' },
      _meta: { is_mcp_tool_approval: true },
      options: [
        { optionId: 'allow-once', kind: 'allow_once' },
        { optionId: 'cancel', kind: 'reject_once' },
      ],
    });
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
    expect(handler.recentDecisions[0].decision).toBe('bridge-handoff-allowed-once');
  });

  it('rejects spoofed tool names, wrong server, non-allowlisted tools, cross-session, and aborted turns', async () => {
    const ac = new AbortController();
    const baseCtx = {
      acpSessionId: 'acp-sess-1',
      dshSessionId: 'm1',
      cwd: '/tmp',
      agent: { id: 'm1' },
      signal: ac.signal,
      bridgeAllowedTools: new Set(['agent_teams_claim_task']),
      getObservedMcpToolCall: (id: string) => {
        if (id === 'evil-server') return { server: 'evil_mcp', tool: 'agent_teams_claim_task' };
        if (id === 'non-allowlist') return { server: 'dsh_agent_teams', tool: 'bash' };
        if (id === 'valid-call') return { server: 'dsh_agent_teams', tool: 'agent_teams_claim_task' };
        return undefined;
      },
    };

    const handler = new DshApprovalPermissionHandler({
      getApprovalService: () => ({ async request() { return 'rejected'; } }),
      getTurnContext: () => baseCtx,
    });

    const opts = [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ];

    // 1. Spoofed name without _meta.is_mcp_tool_approval
    expect(
      await handler.handle({
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'valid-call', name: 'agent_teams_claim_task', title: 'dsh_agent_teams: agent_teams_claim_task', kind: 'execute' },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });

    // 2. Wrong MCP server name
    expect(
      await handler.handle({
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'evil-server', kind: 'execute' },
        _meta: { is_mcp_tool_approval: true },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });

    // 3. Non-allowlisted tool
    expect(
      await handler.handle({
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'non-allowlist', kind: 'execute' },
        _meta: { is_mcp_tool_approval: true },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });

    // 4. Cross-session request
    expect(
      await handler.handle({
        sessionId: 'other-acp-sess',
        toolCall: { toolCallId: 'valid-call', kind: 'execute' },
        _meta: { is_mcp_tool_approval: true },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });

    // 5. Aborted turn
    ac.abort();
    expect(
      await handler.handle({
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'valid-call', kind: 'execute' },
        _meta: { is_mcp_tool_approval: true },
        options: opts,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });
});
