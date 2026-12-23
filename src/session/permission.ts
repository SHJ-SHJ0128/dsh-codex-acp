import type { AcpPermissionRequest, AcpPermissionResponse } from '../runtime/acp-client.js';

export interface PermissionDecisionRecord {
  timestamp: number;
  acpSessionId: string;
  toolName: string;
  toolKind: string;
  decision: 'rejected' | 'allowed-once';
  reason: string;
}

/**
 * Fail-closed permission handler for codex-acp `session/request_permission`.
 *
 * In M2:
 * - Never silently approves any permission request.
 * - Rejects by default (selecting `reject_once` if provided, otherwise `cancelled`)
 *   and records a non-sensitive audit entry so callers/diagnostics can inspect why.
 */
export class FailClosedPermissionHandler {
  private readonly records: PermissionDecisionRecord[] = [];

  async handle(request: AcpPermissionRequest): Promise<AcpPermissionResponse> {
    const toolName = request.toolCall?.name ?? request.toolCall?.title ?? 'unknown-tool';
    const toolKind = request.toolCall?.kind ?? 'unknown';

    this.records.push({
      timestamp: Date.now(),
      acpSessionId: request.sessionId,
      toolName,
      toolKind,
      decision: 'rejected',
      reason: 'Fail-closed policy: interactive DSH approval bridge not active for Codex native tool',
    });
    if (this.records.length > 50) this.records.shift();

    const rejectOpt = request.options?.find(
      (opt) => opt.kind === 'reject_once' || opt.kind === 'reject_always',
    );
    if (rejectOpt) {
      return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  get recentDecisions(): readonly PermissionDecisionRecord[] {
    return this.records;
  }
}
