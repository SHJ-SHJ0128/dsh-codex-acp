import { describe, expect, it } from 'vitest';
import {
  AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST,
  AgentTeamsMcpBridge,
  filterAgentTeamsTools,
} from '../src/bridge/agent-teams-mcp-bridge.js';
import { DshApprovalPermissionHandler } from '../src/session/permission.js';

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
      getTurnContext: () => ({ dshSessionId: 'm1', cwd: '/tmp', agent: { id: 'm1' } }),
    });
    expect(await rejectedHandler.handle(sampleReq)).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once-1' },
    });

    const unavailableHandler = new DshApprovalPermissionHandler({
      getApprovalService: () => ({ async request() { return 'unavailable'; } }),
      getTurnContext: () => ({ dshSessionId: 'm1', cwd: '/tmp', agent: { id: 'm1' } }),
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
      getTurnContext: () => ({ dshSessionId: 'm1', cwd: '/tmp', agent: { id: 'm1' } }),
    });

    const res = await timeoutHandler.handle(sampleReq);
    expect(res).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(timeoutHandler.recentDecisions[0].reason).toContain('timed out');
  });

  it('fails closed even if the approval service ignores cancellation', async () => {
    const handler = new DshApprovalPermissionHandler({
      getTimeoutMs: () => 20,
      getApprovalService: () => ({ request: () => new Promise(() => {}) }),
      getTurnContext: () => ({ dshSessionId: 'm1', cwd: '/tmp', agent: { id: 'm1' } }),
    });
    expect(await handler.handle(sampleReq)).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(handler.recentDecisions[0].reason).toContain('timed out');
  });
});
