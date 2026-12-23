import type { AcpPermissionRequest, AcpPermissionResponse } from '../runtime/acp-client.js';
import { redactSensitiveText } from '../runtime/redact.js';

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

export interface PermissionContextInfo {
  dshSessionId: string;
  cwd: string;
  agent?: { readonly id: string };
  memberLabel?: string;
  signal?: AbortSignal;
}

export interface PermissionDecisionRecord {
  timestamp: number;
  acpSessionId: string;
  dshSessionId?: string;
  toolName: string;
  toolKind: string;
  target?: string;
  decision: 'allowed-once' | 'rejected' | 'cancelled';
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

/**
 * Bridges Codex ACP `session/request_permission` to DSH `ctx.approval.request`.
 * Always fails closed (reject/cancel) when approval is unavailable, timed out,
 * cancelled, or rejected. Never silently approves.
 */
export class DshApprovalPermissionHandler {
  private readonly records: PermissionDecisionRecord[] = [];

  constructor(private readonly options: ApprovalBridgeOptions = {}) {}

  async handle(request: AcpPermissionRequest): Promise<AcpPermissionResponse> {
    const toolName = request.toolCall?.name ?? request.toolCall?.title ?? 'codex-native-tool';
    const toolKind = request.toolCall?.kind ?? 'unknown';
    const target = extractTargetSummary(request);
    const turnCtx = this.options.getTurnContext?.(request.sessionId);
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
    if (turnCtx.signal?.aborted) ac.abort();

    const memberDesc = turnCtx.memberLabel ? `${turnCtx.memberLabel} (${turnCtx.dshSessionId})` : turnCtx.dshSessionId;
    const targetDesc = target ?? '(unspecified)';
    const enReason = `Codex ACP member: ${memberDesc} | Action: ${toolName} (${toolKind}) | Target: ${targetDesc} | Workspace: ${turnCtx.cwd} | Permission: allow_once`;
    const zhReason = `Codex ACP 成员: ${memberDesc} | 操作: ${toolName} (${toolKind}) | 目标: ${targetDesc} | 工作区: ${turnCtx.cwd} | 请求权限: 允许一次`;

    try {
      const outcome = await Promise.race([
        approval.request({
          agent: turnCtx.agent,
          toolName: `codex_acp:${toolName}`,
          reason: enReason,
          displayReason: { en: enReason, zh: zhReason },
          signal: ac.signal,
        }),
        new Promise<DshApprovalOutcome>((resolve) => {
          if (ac.signal.aborted) resolve('cancelled');
          else ac.signal.addEventListener('abort', () => resolve('cancelled'), { once: true });
        }),
      ]);

      if (outcome === 'allowed-once' && !ac.signal.aborted) {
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
        reason: `DSH approval error (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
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
