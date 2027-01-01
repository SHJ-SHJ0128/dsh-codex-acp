import { AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST, MCP_BRIDGE_SERVER_NAME } from '../bridge/agent-teams-mcp-bridge.js';
import type { AcpPermissionRequest, AcpPermissionResponse } from '../runtime/acp-client.js';
import { redactSensitiveText, sanitizeErrorMessage } from '../runtime/redact.js';

export type DshApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

export interface DshApprovalServiceLike {
  request(req: {
    agent: { readonly id: string };
    toolName: string;
    reason?: string;
    displayReason?: { readonly en: string; readonly [locale: string]: string };
    signal?: AbortSignal;
  }): Promise<DshApprovalOutcome>;
}

export interface ObservedMcpToolCall {
  server: string;
  tool: string;
}

export interface PermissionContextInfo {
  acpSessionId: string;
  dshSessionId: string;
  cwd: string;
  aborted?: boolean;
  agent?: { readonly id: string };
  memberLabel?: string;
  signal?: AbortSignal;
  bridgeAllowedTools?: ReadonlySet<string>;
  getObservedMcpToolCall?: (toolCallId: string) => ObservedMcpToolCall | undefined;
  consumeObservedMcpToolCall?: (toolCallId: string) => boolean;
}

export interface PermissionDecisionRecord {
  timestamp: number;
  acpSessionId: string;
  dshSessionId?: string;
  toolName: string;
  toolKind: string;
  target?: string;
  decision: 'allowed-once' | 'bridge-handoff-allowed-once' | 'rejected' | 'cancelled';
  reason: string;
}

export interface ApprovalBridgeOptions {
  getApprovalService?: () => DshApprovalServiceLike | undefined;
  getTurnContext?: (acpSessionId: string) => PermissionContextInfo | undefined;
  getTimeoutMs?: () => number;
}

function extractTargetSummary(request: AcpPermissionRequest): string | undefined {
  const input = request.toolCall?.rawInput;
  if (input && typeof input === 'object') {
    const rec = input as Record<string, unknown>;
    const candidate =
      rec.file_path ?? rec.path ?? rec.target_file ?? rec.command ?? rec.cmd ?? rec.url;
    if (typeof candidate === 'string' && candidate.trim()) {
      return redactSensitiveText(candidate.trim().slice(0, 240));
    }
    if (Array.isArray(rec.command) && rec.command.every((c) => typeof c === 'string')) {
      return redactSensitiveText(rec.command.join(' ').slice(0, 240));
    }
    if (Array.isArray(rec.changes) && rec.changes.length > 0) {
      const first = rec.changes[0] as Record<string, unknown> | undefined;
      if (first && typeof first.path === 'string') {
        return redactSensitiveText(first.path.slice(0, 240));
      }
    }
  }
  if (typeof request.toolCall?.title === 'string' && request.toolCall.title.trim()) {
    return redactSensitiveText(request.toolCall.title.trim().slice(0, 240));
  }
  return undefined;
}

function pickRejectResponse(request: AcpPermissionRequest): AcpPermissionResponse {
  const rejectOpt = request.options?.find(
    (opt) => opt.kind === 'reject_once' || opt.kind === 'reject_always',
  );
  if (rejectOpt) {
    return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Verifies whether a `session/request_permission` is a genuine, active-turn
 * handoff for our own `dsh_agent_teams` MCP coordination bridge (which DSH's
 * `agentLoop` executes once under DSH's own policies).
 *
 * Requires ALL 6 conditions to hold; never relies on spoofable tool names alone.
 */
export function verifyBridgeMcpHandoff(
  request: AcpPermissionRequest,
  turnCtx: PermissionContextInfo | undefined,
): { verified: true; tool: string; allowOnceOptionId: string } | { verified: false } {
  if (!turnCtx || turnCtx.aborted || turnCtx.signal?.aborted) {
    return { verified: false };
  }
  if (request.sessionId !== turnCtx.acpSessionId) {
    return { verified: false };
  }
  if (!turnCtx.bridgeAllowedTools || turnCtx.bridgeAllowedTools.size === 0) {
    return { verified: false };
  }
  if (!isRecord(request._meta) || request._meta.is_mcp_tool_approval !== true) {
    return { verified: false };
  }
  const toolCallId = request.toolCall?.toolCallId;
  if (typeof toolCallId !== 'string' || !toolCallId) {
    return { verified: false };
  }
  const observed = turnCtx.getObservedMcpToolCall?.(toolCallId);
  if (!observed || observed.server !== MCP_BRIDGE_SERVER_NAME) {
    return { verified: false };
  }
  if (
    !AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST.has(observed.tool) ||
    !turnCtx.bridgeAllowedTools.has(observed.tool)
  ) {
    return { verified: false };
  }
  if (isRecord(request.toolCall?.rawInput)) {
    const rawInput = request.toolCall.rawInput;
    if (typeof rawInput.server === 'string' && rawInput.server !== observed.server) {
      return { verified: false };
    }
    if (typeof rawInput.tool === 'string' && rawInput.tool !== observed.tool) {
      return { verified: false };
    }
  }
  const allowOnceOpt = request.options?.find((opt) => opt.kind === 'allow_once');
  if (!allowOnceOpt) {
    return { verified: false };
  }
  if (turnCtx.consumeObservedMcpToolCall && !turnCtx.consumeObservedMcpToolCall(toolCallId)) {
    return { verified: false };
  }
  return { verified: true, tool: observed.tool, allowOnceOptionId: allowOnceOpt.optionId };
}

/**
 * Bridges Codex ACP `session/request_permission` to DSH `ctx.approval.request`.
 * Always fails closed (reject/cancel) when approval is unavailable, timed out,
 * cancelled, or rejected. Never silently approves native tools.
 *
 * Exception: verified `dsh_agent_teams` MCP coordination tool handoffs are
 * unblocked with `allow_once` at the ACP transport layer so DSH's own
 * `agentLoop` can perform the authoritative policy check and single execution.
 */
export class DshApprovalPermissionHandler {
  private readonly records: PermissionDecisionRecord[] = [];

  constructor(private readonly options: ApprovalBridgeOptions = {}) {}

  async handle(request: AcpPermissionRequest): Promise<AcpPermissionResponse> {
    const toolName = request.toolCall?.name ?? request.toolCall?.title ?? 'codex-native-tool';
    const toolKind = request.toolCall?.kind ?? 'unknown';
    const target = extractTargetSummary(request);
    const turnCtx = this.options.getTurnContext?.(request.sessionId);

    const bridgeHandoff = verifyBridgeMcpHandoff(request, turnCtx);
    if (bridgeHandoff.verified) {
      this.record({
        timestamp: Date.now(),
        acpSessionId: request.sessionId,
        dshSessionId: turnCtx!.dshSessionId,
        toolName: bridgeHandoff.tool,
        toolKind,
        target,
        decision: 'bridge-handoff-allowed-once',
        reason: `Verified ${MCP_BRIDGE_SERVER_NAME} coordination tool handoff to DSH agentLoop`,
      });
      return { outcome: { outcome: 'selected', optionId: bridgeHandoff.allowOnceOptionId } };
    }

    const approval = this.options.getApprovalService?.();

    if (!approval || !turnCtx?.agent) {
      this.record({
        timestamp: Date.now(),
        acpSessionId: request.sessionId,
        dshSessionId: turnCtx?.dshSessionId,
        toolName,
        toolKind,
        target,
        decision: 'rejected',
        reason: !approval
          ? 'Fail-closed: DSH approval service unavailable'
          : 'Fail-closed: live DSH Agent turn context unavailable',
      });
      return pickRejectResponse(request);
    }

    const allowOnceOpt = request.options?.find((opt) => opt.kind === 'allow_once');
    if (!allowOnceOpt) {
      this.record({
        timestamp: Date.now(),
        acpSessionId: request.sessionId,
        dshSessionId: turnCtx.dshSessionId,
        toolName,
        toolKind,
        target,
        decision: 'rejected',
        reason: 'Fail-closed: upstream offered no allow_once option',
      });
      return pickRejectResponse(request);
    }

    const timeoutMs = this.options.getTimeoutMs?.() ?? 120_000;
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);

    const onTurnAbort = () => ac.abort();
    turnCtx.signal?.addEventListener('abort', onTurnAbort, { once: true });

    const memberDesc = turnCtx.memberLabel ? `${turnCtx.memberLabel} (${turnCtx.dshSessionId})` : turnCtx.dshSessionId;
    const targetDesc = target ?? '(unspecified)';
    const enReason = `Codex ACP member: ${memberDesc} | Action: ${toolName} (${toolKind}) | Target: ${targetDesc} | Workspace: ${turnCtx.cwd} | Permission: allow_once`;
    const zhReason = `Codex ACP 成员: ${memberDesc} | 操作: ${toolName} (${toolKind}) | 目标: ${targetDesc} | 工作区: ${turnCtx.cwd} | 请求权限: 允许一次`;

    try {
      const outcome = await new Promise<DshApprovalOutcome>((resolve, reject) => {
        const onAbort = () => resolve('cancelled');
        if (ac.signal.aborted) {
          resolve('cancelled');
          return;
        }
        ac.signal.addEventListener('abort', onAbort, { once: true });
        approval
          .request({
            agent: turnCtx.agent!,
            toolName: `codex_acp:${toolName}`,
            reason: enReason,
            displayReason: { en: enReason, zh: zhReason },
            signal: ac.signal,
          })
          .then(
            (res) => {
              ac.signal.removeEventListener('abort', onAbort);
              resolve(res);
            },
            (err) => {
              ac.signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
      });

      if (outcome === 'allowed-once') {
        if (ac.signal.aborted || turnCtx.aborted) {
          this.record({
            timestamp: Date.now(),
            acpSessionId: request.sessionId,
            dshSessionId: turnCtx.dshSessionId,
            toolName,
            toolKind,
            target,
            decision: 'cancelled',
            reason: timedOut
              ? `Approval timed out after ${timeoutMs}ms (late allowed-once ignored)`
              : 'Turn aborted before allowed-once could be honored (fail-closed)',
          });
          return { outcome: { outcome: 'cancelled' } };
        }
        this.record({
          timestamp: Date.now(),
          acpSessionId: request.sessionId,
          dshSessionId: turnCtx.dshSessionId,
          toolName,
          toolKind,
          target,
          decision: 'allowed-once',
          reason: 'User approved once via DSH approval service',
        });
        return { outcome: { outcome: 'selected', optionId: allowOnceOpt.optionId } };
      }

      const decision = outcome === 'cancelled' ? 'cancelled' : 'rejected';
      this.record({
        timestamp: Date.now(),
        acpSessionId: request.sessionId,
        dshSessionId: turnCtx.dshSessionId,
        toolName,
        toolKind,
        target,
        decision,
        reason: timedOut ? `Approval timed out after ${timeoutMs}ms` : `DSH approval outcome: ${outcome}`,
      });
      return outcome === 'cancelled' ? { outcome: { outcome: 'cancelled' } } : pickRejectResponse(request);
    } catch (err) {
      this.record({
        timestamp: Date.now(),
        acpSessionId: request.sessionId,
        dshSessionId: turnCtx.dshSessionId,
        toolName,
        toolKind,
        target,
        decision: 'rejected',
        reason: `DSH approval error (fail-closed): ${sanitizeErrorMessage(err)}`,
      });
      return pickRejectResponse(request);
    } finally {
      clearTimeout(timer);
      turnCtx.signal?.removeEventListener('abort', onTurnAbort);
    }
  }

  get recentDecisions(): readonly PermissionDecisionRecord[] {
    return this.records;
  }

  private record(entry: PermissionDecisionRecord): void {
    this.records.push(entry);
    if (this.records.length > 50) this.records.shift();
  }
}

export { DshApprovalPermissionHandler as FailClosedPermissionHandler };
