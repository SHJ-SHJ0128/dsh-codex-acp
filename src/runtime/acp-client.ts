import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { redactSensitiveText, sanitizeErrorMessage } from './redact.js';

export interface JsonRpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: {
    toolCallId?: string;
    title?: string;
    name?: string;
    kind?: string;
    rawInput?: unknown;
  };
  options: AcpPermissionOption[];
  _meta?: unknown;
}

export interface AcpPermissionResponse {
  outcome:
    | { outcome: 'selected'; optionId: string }
    | { outcome: 'cancelled' };
}

export interface AcpClientOptions {
  command: string;
  args?: string[];
  env: Record<string, string>;
  cwd?: string;
  requestTimeoutMs?: number;
  cancelGraceMs?: number;
  onSessionUpdate?: (params: Record<string, unknown>) => void;
  onQuotaUpdate?: (params: Record<string, unknown>) => void;
  onPermissionRequest?: (params: AcpPermissionRequest) => Promise<AcpPermissionResponse>;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  onLog?: (level: 'info' | 'warn', message: string) => void;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(err: JsonRpcErrorShape) {
    super(redactSensitiveText(err.message));
    this.name = 'AcpRpcError';
    this.code = err.code;
    this.data = err.data;
  }
}

export class AcpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutRl: ReadlineInterface | null = null;
  private stderrRl: ReadlineInterface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly stderrTail: string[] = [];
  private disposed = false;
  private exited = false;
  private exitPromise: Promise<void> | null = null;

  constructor(private readonly options: AcpClientOptions) {}

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get isAlive(): boolean {
    return this.proc !== null && !this.exited && !this.disposed;
  }

  get recentStderr(): string {
    return this.stderrTail.join('\n');
  }

  start(): void {
    if (this.proc) return;
    if (this.disposed) {
      throw new Error('AcpClient has already been disposed');
    }

    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd ?? process.cwd(),
      env: this.options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = child;

    this.exitPromise = new Promise<void>((resolve) => {
      child.once('exit', (code, signal) => {
        this.exited = true;
        this.closeReadlines();
        this.rejectAllPending(new Error(`codex-acp exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`));
        this.options.onExit?.({ code, signal });
        resolve();
      });
    });

    child.stdin.on('error', (err) => {
      const msg = sanitizeErrorMessage(err);
      this.options.onLog?.('warn', `codex-acp stdin error: ${msg}`);
      this.rejectAllPending(new Error(`codex-acp stdin error: ${msg}`));
    });

    child.on('error', (err) => {
      this.options.onLog?.('warn', `codex-acp process error: ${sanitizeErrorMessage(err)}`);
      this.rejectAllPending(err);
    });

    const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.stdoutRl = stdoutRl;
    stdoutRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.handleLine(trimmed);
    });

    const stderrRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
    this.stderrRl = stderrRl;
    stderrRl.on('line', (line) => {
      const redacted = redactSensitiveText(line);
      this.stderrTail.push(redacted);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
      this.options.onLog?.('info', `[codex-acp stderr] ${redacted}`);
    });
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (!this.proc || this.exited || this.disposed) {
      throw new Error(`Cannot send ACP request "${method}": process is not running`);
    }
    if (opts?.signal?.aborted) {
      throw new Error(`ACP request "${method}" aborted before send`);
    }

    const id = this.nextId++;
    const timeoutMs = opts?.timeoutMs ?? this.options.requestTimeoutMs ?? 30_000;

    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (onAbort && opts?.signal) {
          opts.signal.removeEventListener('abort', onAbort);
        }
      };

      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs) : undefined;

      if (opts?.signal) {
        onAbort = () => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          cleanup();
          reject(new Error(`ACP request "${method}" aborted`));
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        method,
        resolve: (val) => {
          cleanup();
          resolve(val as T);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
      });

      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      const stdin = this.proc?.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable || stdin.writableEnded) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          cleanup();
          reject(new Error(`Cannot send ACP request "${method}": stdin is not writable`));
        }
        return;
      }
      try {
        stdin.write(`${payload}\n`, 'utf8', (err) => {
          if (err) {
            const entry = this.pending.get(id);
            if (entry) {
              this.pending.delete(id);
              clearTimeout(entry.timer);
              cleanup();
              reject(err);
            }
          }
        });
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  notify(method: string, params?: unknown): void {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    this.writeRaw(payload);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      await this.exitPromise;
      return;
    }
    this.disposed = true;
    const proc = this.proc;
    if (!proc || this.exited) {
      this.closeReadlines();
      this.rejectAllPending(new Error('AcpClient disposed'));
      return;
    }

    const graceMs = this.options.cancelGraceMs ?? 5_000;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }

    const exitedInGrace = await Promise.race([
      this.exitPromise!.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), graceMs)),
    ]);

    if (!exitedInGrace && !this.exited) {
      // Signal the direct child process (detached process groups are avoided here
      // to preserve host/test signal semantics and avoid breaking existing lifecycle tests).
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      const exitedAfterTerm = await Promise.race([
        this.exitPromise!.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 2000)),
      ]);
      if (!exitedAfterTerm && !this.exited) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        await this.exitPromise;
      }
    }

    this.closeReadlines();
    this.rejectAllPending(new Error('AcpClient disposed'));
  }

  private closeReadlines(): void {
    if (this.stdoutRl) {
      this.stdoutRl.close();
      this.stdoutRl = null;
    }
    if (this.stderrRl) {
      this.stderrRl.close();
      this.stderrRl = null;
    }
  }

  private writeRaw(payload: string): boolean {
    const stdin = this.proc?.stdin;
    if (!stdin || this.exited || this.disposed || stdin.destroyed || !stdin.writable || stdin.writableEnded) {
      return false;
    }
    try {
      stdin.write(`${payload}\n`, 'utf8', (err) => {
        if (err) {
          this.options.onLog?.('warn', `codex-acp stdin write failed: ${sanitizeErrorMessage(err)}`);
        }
      });
      return true;
    } catch (err) {
      this.options.onLog?.('warn', `codex-acp stdin write threw: ${sanitizeErrorMessage(err)}`);
      return false;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.options.onLog?.('warn', `Invalid JSON-RPC line from codex-acp: ${redactSensitiveText(line.slice(0, 200))}`);
      return;
    }

    // Response to our request
    if (typeof msg.id === 'number' && !('method' in msg)) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error && typeof msg.error === 'object') {
        entry.reject(new AcpRpcError(msg.error as JsonRpcErrorShape));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Incoming request from agent (e.g. session/request_permission)
    if (('id' in msg) && typeof msg.method === 'string') {
      void this.handleIncomingRequest(msg.id as number | string, msg.method, msg.params);
      return;
    }

    // Notification
    if (typeof msg.method === 'string') {
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
      if (msg.method === 'session/update') {
        this.options.onSessionUpdate?.(params);
      } else if (msg.method === 'quota/status_update') {
        this.options.onQuotaUpdate?.(params);
      }
    }
  }

  private async handleIncomingRequest(id: number | string, method: string, params: unknown): Promise<void> {
    if (method === 'session/request_permission') {
      let response: AcpPermissionResponse = { outcome: { outcome: 'cancelled' } };
      try {
        if (this.options.onPermissionRequest) {
          response = await this.options.onPermissionRequest(params as AcpPermissionRequest);
        } else {
          // Fail-closed: pick explicit reject option if present, else cancelled
          const req = params as AcpPermissionRequest;
          const rejectOpt = req?.options?.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');
          response = rejectOpt
            ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
            : { outcome: { outcome: 'cancelled' } };
        }
      } catch (err) {
        this.options.onLog?.('warn', `Permission handler failed closed: ${sanitizeErrorMessage(err)}`);
        response = { outcome: { outcome: 'cancelled' } };
      }
      this.sendResponse(id, response);
      return;
    }

    this.sendError(id, -32601, `Method not supported by DSH Codex ACP client: ${method}`);
  }

  private sendResponse(id: number | string, result: unknown): void {
    this.writeRaw(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  private sendError(id: number | string, code: number, message: string): void {
    this.writeRaw(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
  }
}
