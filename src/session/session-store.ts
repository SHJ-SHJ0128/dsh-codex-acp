export interface SessionMapping {
  readonly dshSessionId: string;
  acpSessionId: string;
  model: string;
  reasoningEffort?: string;
  /** Number of DSH messages already sent to this ACP session (incremental watermark). */
  syncedMessageCount: number;
  /** Set to true if ACP connection broke mid-turn and state cannot be confirmed. */
  broken: boolean;
  brokenReason?: string;
  inFlight: boolean;
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionMapping>();

  get(dshSessionId: string): SessionMapping | undefined {
    return this.sessions.get(dshSessionId);
  }

  set(mapping: SessionMapping): void {
    this.sessions.set(mapping.dshSessionId, mapping);
  }

  markInFlight(dshSessionId: string, inFlight: boolean): void {
    const entry = this.sessions.get(dshSessionId);
    if (entry) entry.inFlight = inFlight;
  }

  markBroken(dshSessionId: string, reason: string): void {
    const entry = this.sessions.get(dshSessionId);
    if (entry) {
      entry.broken = true;
      entry.brokenReason = reason;
      entry.inFlight = false;
    }
  }

  markAllBroken(reason: string): void {
    for (const entry of this.sessions.values()) {
      entry.broken = true;
      entry.brokenReason = reason;
      entry.inFlight = false;
    }
  }

  delete(dshSessionId: string): void {
    this.sessions.delete(dshSessionId);
  }

  clear(): void {
    this.sessions.clear();
  }

  list(): readonly SessionMapping[] {
    return [...this.sessions.values()];
  }
}
