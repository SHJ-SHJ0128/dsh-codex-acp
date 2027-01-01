import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type {
  ContentBlock,
  GenerateOptions,
  ImageAttachmentRef,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  Message,
  PreparedAdapterCall,
  StreamChunk,
  StoredImageAttachment,
  TokenUsage,
} from '@deepseek-ai/dsh-llm';
import {
  AgentTeamsMcpBridge,
  filterAgentTeamsTools,
  MCP_BRIDGE_SERVER_NAME,
  type ParkedToolCall,
} from '../bridge/agent-teams-mcp-bridge.js';
import { AcpClient, type AcpPermissionRequest, type AcpPermissionResponse } from '../runtime/acp-client.js';
import {
  collectProcessTreeEvidence,
  DEFAULT_CODEX_ACP_PATH,
  DEFAULT_CODEX_PATH,
  probeCodexBinary,
  probeExecutable,
  resolveLaunchSpec,
  type BinaryProbeResult,
  type ProcessTreeEvidence,
} from '../runtime/binary-probe.js';
import { buildSanitizedEnv, redactSensitiveText, sanitizeErrorMessage } from '../runtime/redact.js';
import type { CodexAcpPluginConfig } from '../settings.js';
import {
  CODEX_ACP_PROVIDER_ID,
  parseCatalogFromSessionSetup,
  resolveModelFromCatalog,
  type AcpSessionSetupPayload,
  type DiscoveredCatalog,
} from './catalog.js';
import {
  DshApprovalPermissionHandler,
  type DshApprovalServiceLike,
  type ObservedMcpToolCall,
  type PermissionContextInfo,
} from './permission.js';
import { SessionStore } from './session-store.js';

const require = createRequire(import.meta.url);
const PKG_VERSION: string = (() => {
  try {
    const pkg = require('../../package.json') as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const CATALOG_TTL_MS = 10 * 60 * 1000;
export const MAX_PROMPT_IMAGE_BYTES = 10 * 1024 * 1024;

export type AcpPromptContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string; uri?: string };

export interface AcpPromptCapabilities {
  image?: boolean;
  embeddedContext?: boolean;
}

export interface CodexAcpQuotaState {
  available: boolean;
  data?: unknown;
  reason?: string;
  updatedAt?: number;
}

export interface CodexAcpDiagnostics {
  connected: boolean;
  acpPid?: number;
  codexProbe?: BinaryProbeResult;
  codexAcpProbe?: BinaryProbeResult;
  processTree?: ProcessTreeEvidence;
  agentInfo?: { name?: string; version?: string };
  promptCapabilities?: AcpPromptCapabilities;
  quota: CodexAcpQuotaState;
  lastError?: string;
  activeSessions: number;
  sessions: Array<{
    dshSessionId: string;
    acpSessionIdRedacted: string;
    model: string;
    syncedMessageCount: number;
    broken: boolean;
    brokenReason?: string;
    inFlight: boolean;
  }>;
  recentPermissionDecisions: ReturnType<DshApprovalPermissionHandler['recentDecisions']['slice']>;
}

export interface CodexAcpAdapterHostHooks {
  getApprovalService?: () => DshApprovalServiceLike | undefined;
  resolveAgent?: (dshSessionId: string) => { readonly id: string } | undefined;
  resolveCwd?: (dshSessionId: string) => string | undefined;
  resolveMemberLabel?: (dshSessionId: string) => string | undefined;
  readImageAttachment?: (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>;
  resolveImageHostPath?: (ref: ImageAttachmentRef) => string | undefined;
}

interface ActiveTurnState {
  acpSessionId: string;
  dshSessionId: string;
  cwd: string;
  signal?: AbortSignal;
  queue: StreamChunk[];
  notifyQueue: (() => void) | null;
  openBlockIndex: number | null;
  openBlockType: 'text' | 'reasoning' | null;
  openBlockText: string;
  nextBlockIndex: number;
  lastActivityAt: number;
  turnDone: boolean;
  turnError: Error | null;
  aborted: boolean;
  promptUsage?: TokenUsage;
  reportedUsage?: TokenUsage;
  pausedForToolCall: boolean;
  bridgeAllowedTools: Set<string>;
  observedMcpToolCalls: Map<string, ObservedMcpToolCall>;
  consumedMcpToolCalls: Set<string>;
  nativeToolProgress: Map<string, { title: string; status: string }>;
  promptPromise: Promise<void>;
  inactivityTimer: NodeJS.Timeout;
  bindSignal: (signal?: AbortSignal) => void;
  fail: (err: Error) => void;
  cleanup: () => void;
}

function readNonNegativeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function extractTokenUsage(raw: unknown, previous?: TokenUsage): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return previous;
  const rec = raw as Record<string, unknown>;
  const inputTokens = readNonNegativeTokenCount(rec.inputTokens);
  const outputTokens = readNonNegativeTokenCount(rec.outputTokens);
  const totalTokens = readNonNegativeTokenCount(rec.totalTokens);
  const cacheReadTokens = readNonNegativeTokenCount(rec.cacheReadTokens ?? rec.cachedReadTokens);
  const cacheWriteTokens = readNonNegativeTokenCount(rec.cacheWriteTokens ?? rec.cachedWriteTokens);
  const reasoningTokens = readNonNegativeTokenCount(rec.reasoningTokens ?? rec.thoughtTokens);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return previous;
  }

  return {
    ...previous,
    inputTokens: inputTokens ?? previous?.inputTokens ?? 0,
    outputTokens: outputTokens ?? previous?.outputTokens ?? 0,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

// ACP snapshots span the entire prompt, including any DSH tool-result resumes.
export function* flushUsage(turn: Pick<ActiveTurnState, 'promptUsage' | 'reportedUsage'>): Generator<StreamChunk> {
  const current = turn.promptUsage;
  if (!current) return;
  const delta = { ...current };
  const reported = turn.reportedUsage;
  if (reported) {
    for (const key of Object.keys(current) as (keyof TokenUsage)[]) {
      const previous = reported[key] ?? 0;
      delta[key] = Math.max(0, current[key]! - previous);
      reported[key] = previous + delta[key]!;
    }
    if (!Object.values(delta).some(Boolean)) return;
  }
  turn.reportedUsage ??= { ...current };
  yield { type: 'usage', usage: delta };
}

function redactSessionId(id: string): string {
  if (id.length <= 10) return `${id.slice(0, 3)}***`;
  return `${id.slice(0, 6)}...${id.slice(-4)}`;
}

function extractTextFromMessage(msg: Message): string {
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return '';
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'tool-call' && typeof block.name === 'string') {
      parts.push(`[Tool Call ${block.name}]`);
    }
  }
  return parts.join('\n');
}

function formatNativeToolStatus(status: string): string {
  switch (status) {
    case 'pending':
      return '准备中';
    case 'in_progress':
      return '运行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    default:
      return '执行中';
  }
}

export interface BuildPromptPartsOptions {
  supportsImage?: boolean;
  maxImageBytes?: number;
  signal?: AbortSignal;
  readImageAttachment?: (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>;
  resolveImageHostPath?: (ref: ImageAttachmentRef) => string | undefined;
}

function imageDisplayLabel(ref?: ImageAttachmentRef): string {
  if (ref && typeof ref.name === 'string' && ref.name.trim()) return ref.name.trim();
  if (ref && typeof ref.attachmentId === 'string' && ref.attachmentId.trim()) return ref.attachmentId.trim();
  return 'image';
}

export async function buildIncrementalPromptParts(
  messages: Message[],
  syncedCount: number,
  options: BuildPromptPartsOptions = {},
): Promise<AcpPromptContentBlock[]> {
  const delta = messages.slice(syncedCount);
  const nonSystem = delta.filter((m) => m.role !== 'system' && m.role !== 'assistant');
  const supportsImage = options.supportsImage === true;
  const maxImageBytes = options.maxImageBytes ?? MAX_PROMPT_IMAGE_BYTES;
  const parts: AcpPromptContentBlock[] = [];
  let pendingTextChunks: string[] = [];

  const flushText = () => {
    const joined = pendingTextChunks.filter((t) => t.trim().length > 0).join('\n\n');
    pendingTextChunks = [];
    if (joined) parts.push({ type: 'text', text: joined });
  };

  for (const m of nonSystem) {
    if (m.role === 'tool') {
      const body = extractTextFromMessage(m);
      if (body.trim().length > 0) {
        pendingTextChunks.push(`[Tool Result (${m.toolCallId ?? 'unknown'})${m.isError ? ' ERROR' : ''}]:\n${body}`);
      }
      continue;
    }
    if (m.role === 'developer') {
      const body = extractTextFromMessage(m);
      if (body.trim().length > 0) {
        pendingTextChunks.push(`[Developer]:\n${body}`);
      }
      continue;
    }
    if (typeof m.content === 'string') {
      if (m.content.trim().length > 0) pendingTextChunks.push(m.content);
      continue;
    }
    if (!Array.isArray(m.content)) continue;

    const inlineTexts: string[] = [];
    const flushInline = () => {
      const joined = inlineTexts.join('\n');
      inlineTexts.length = 0;
      if (joined.trim().length > 0) pendingTextChunks.push(joined);
    };

    for (const block of m.content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        inlineTexts.push(block.text);
      } else if (block.type === 'tool-call' && typeof block.name === 'string') {
        inlineTexts.push(`[Tool Call ${block.name}]`);
      } else if (block.type === 'image') {
        const ref = block.attachment;
        const label = imageDisplayLabel(ref);
        if (block.offloaded === true) {
          let hostPath: string | undefined;
          if (ref && options.resolveImageHostPath) {
            try {
              hostPath = options.resolveImageHostPath(ref);
            } catch {
              hostPath = undefined;
            }
          }
          inlineTexts.push(
            hostPath
              ? `[Offloaded image: ${label} (read-only path: ${hostPath})]`
              : `[Offloaded image: ${label}]`,
          );
          continue;
        }
        if (!supportsImage) {
          inlineTexts.push(`[Image omitted: ${label} (current ACP agent does not support image input)]`);
          continue;
        }
        if (!ref || !options.readImageAttachment) {
          inlineTexts.push(`[Image unavailable: ${label} (attachment reader not available)]`);
          continue;
        }
        if (typeof ref.bytes === 'number' && ref.bytes > maxImageBytes) {
          inlineTexts.push(`[Image omitted: ${label} exceeds max size (${maxImageBytes} bytes)]`);
          continue;
        }
        const declaredMime = typeof ref.mediaType === 'string' ? ref.mediaType.trim() : '';
        if (!/^image\/[\w.+-]+$/i.test(declaredMime)) {
          inlineTexts.push(`[Image omitted: ${label} has unsupported media type (${declaredMime || 'unknown'})]`);
          continue;
        }
        try {
          const stored = await options.readImageAttachment(ref, options.signal);
          const bytes = stored?.data;
          if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
            inlineTexts.push(`[Image unavailable: ${label} (empty image data)]`);
            continue;
          }
          if (bytes.byteLength > maxImageBytes) {
            inlineTexts.push(`[Image omitted: ${label} exceeds max size (${maxImageBytes} bytes)]`);
            continue;
          }
          const effectiveMime = stored.ref?.mediaType && /^image\/[\w.+-]+$/i.test(stored.ref.mediaType)
            ? stored.ref.mediaType
            : declaredMime;
          flushInline();
          flushText();
          parts.push({
            type: 'image',
            data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
            mimeType: effectiveMime,
          });
        } catch (err) {
          inlineTexts.push(`[Image unavailable: ${label} (${sanitizeErrorMessage(err, 160)})]`);
        }
      }
    }
    flushInline();
  }
  flushText();

  return parts;
}

export class CodexAcpAdapter {
  private client: AcpClient | null = null;
  private initPromise: Promise<void> | null = null;
  private catalog: DiscoveredCatalog | null = null;
  private catalogFetchedAt = 0;
  private catalogFingerprint = '';
  private catalogPromise: Promise<DiscoveredCatalog> | null = null;
  private codexProbe?: BinaryProbeResult;
  private codexAcpProbe?: BinaryProbeResult;
  private agentInfo?: { name?: string; version?: string };
  private promptCapabilities?: AcpPromptCapabilities;
  private lastError?: string;
  private lastErrorFromCatalog = false;
  private latestQuota: CodexAcpQuotaState = {
    available: false,
    reason: 'Not queried yet',
  };
  private readonly sessionStore = new SessionStore();
  private readonly mcpBridge = new AgentTeamsMcpBridge();
  private readonly activeTurns = new Map<string, ActiveTurnState>();
  private readonly permissionHandler: DshApprovalPermissionHandler;
  private disposed = false;

  constructor(
    private readonly getConfig: () => CodexAcpPluginConfig,
    private readonly onLog?: (level: 'info' | 'warn', message: string) => void,
    private readonly clientFactory?: (opts: ConstructorParameters<typeof AcpClient>[0]) => AcpClient,
    private readonly hostHooks: CodexAcpAdapterHostHooks = {},
  ) {
    this.permissionHandler = new DshApprovalPermissionHandler({
      getApprovalService: () => this.hostHooks.getApprovalService?.(),
      getTurnContext: (acpSessionId): PermissionContextInfo | undefined => {
        const turn = this.activeTurns.get(acpSessionId);
        if (!turn) return undefined;
        return {
          acpSessionId: turn.acpSessionId,
          dshSessionId: turn.dshSessionId,
          cwd: turn.cwd,
          aborted: turn.aborted,
          agent: this.hostHooks.resolveAgent?.(turn.dshSessionId),
          memberLabel: this.hostHooks.resolveMemberLabel?.(turn.dshSessionId),
          signal: turn.signal,
          bridgeAllowedTools: turn.bridgeAllowedTools,
          getObservedMcpToolCall: (toolCallId) => turn.observedMcpToolCalls.get(toolCallId),
          consumeObservedMcpToolCall: (toolCallId) => {
            if (turn.consumedMcpToolCalls.has(toolCallId)) return false;
            turn.consumedMcpToolCalls.add(toolCallId);
            return true;
          },
        };
      },
      getTimeoutMs: () => this.getConfig().approvalTimeoutMs,
    });
  }

  providerInfo(provider: string): LlmProviderInfo {
    return {
      id: provider || CODEX_ACP_PROVIDER_ID,
      name: 'Codex ACP (Local CLI)',
    };
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const catalog = await this.ensureCatalog();
    return catalog.models;
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const catalog = await this.ensureCatalog();
    const resolved = resolveModelFromCatalog(catalog, model);
    return { ...resolved, provider: provider || CODEX_ACP_PROVIDER_ID };
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal);
    return {
      model: resolved,
      stream: (options) => this.stream(options),
    };
  }

  async refreshCatalog(): Promise<DiscoveredCatalog> {
    this.catalog = null;
    this.catalogFetchedAt = 0;
    this.catalogPromise = null;
    return this.ensureCatalog();
  }

  async refreshQuota(): Promise<CodexAcpQuotaState> {
    try {
      await this.ensureConnected();
      const quota = await this.client!.request('quota/status', {}, { timeoutMs: 5000 });
      const now = Date.now();
      this.latestQuota = quota
        ? { available: true, data: quota, updatedAt: now }
        : { available: false, reason: 'Empty quota response', updatedAt: now };
      return this.latestQuota;
    } catch (err) {
      const reason = sanitizeErrorMessage(err);
      this.lastError = reason;
      this.latestQuota = { available: false, reason, updatedAt: Date.now() };
      return this.latestQuota;
    }
  }

  async reconnect(): Promise<void> {
    if (this.disposed) {
      throw new Error('CodexAcpAdapter is disposed');
    }
    const active = this.sessionStore.list().find((s) => s.inFlight);
    if (active) {
      throw new Error(`Cannot reconnect while session "${active.dshSessionId}" has an in-flight turn`);
    }
    this.sessionStore.markAllBroken('Reconnected to codex-acp; reset session to continue');
    if (this.client) {
      const oldClient = this.client;
      this.client = null;
      await oldClient.dispose();
    }
    this.catalog = null;
    this.catalogFetchedAt = 0;
    this.catalogPromise = null;
    this.promptCapabilities = undefined;
    this.lastError = undefined;
    await this.ensureConnected();
    await this.refreshCatalog();
  }

  async resetSession(dshSessionId: string): Promise<{ reset: boolean; previousState: 'broken' | 'idle' | 'missing' }> {
    const existing = this.sessionStore.get(dshSessionId);
    if (existing?.inFlight) {
      throw new Error(
        `Cannot reset session "${dshSessionId}" while a turn is in-flight; abort or wait for it to finish first`,
      );
    }
    const previousState: 'broken' | 'idle' | 'missing' = !existing
      ? 'missing'
      : existing.broken
        ? 'broken'
        : 'idle';
    const previousAcpSessionId = existing?.acpSessionId;
    this.sessionStore.delete(dshSessionId);
    this.mcpBridge.clearScope(dshSessionId, 'Session reset by user');
    if (previousAcpSessionId && this.client?.isAlive) {
      try {
        await this.client.request('session/close', { sessionId: previousAcpSessionId }, { timeoutMs: 5000 });
      } catch {
        // best-effort close
      }
    }
    return { reset: true, previousState };
  }

  getAcpSessionId(dshSessionId: string): string | undefined {
    return this.sessionStore.get(dshSessionId)?.acpSessionId;
  }

  async getDiagnostics(): Promise<CodexAcpDiagnostics> {
    const pid = this.client?.pid;
    const rawProcessTree = pid && this.client?.isAlive ? await collectProcessTreeEvidence(pid) : undefined;
    const processTree = rawProcessTree
      ? {
          ...rawProcessTree,
          processes: rawProcessTree.processes.map((p) => ({
            ...p,
            command: redactSensitiveText(p.command),
          })),
        }
      : undefined;
    const list = this.sessionStore.list();
    return {
      connected: Boolean(this.client?.isAlive),
      ...(pid !== undefined ? { acpPid: pid } : {}),
      ...(this.codexProbe ? { codexProbe: this.codexProbe } : {}),
      ...(this.codexAcpProbe ? { codexAcpProbe: this.codexAcpProbe } : {}),
      ...(processTree ? { processTree } : {}),
      ...(this.agentInfo ? { agentInfo: this.agentInfo } : {}),
      ...(this.promptCapabilities ? { promptCapabilities: this.promptCapabilities } : {}),
      quota: this.latestQuota,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      activeSessions: list.length,
      sessions: list.map((s) => ({
        dshSessionId: s.dshSessionId,
        acpSessionIdRedacted: redactSessionId(s.acpSessionId),
        model: s.model,
        syncedMessageCount: s.syncedMessageCount,
        broken: s.broken,
        ...(s.brokenReason ? { brokenReason: sanitizeErrorMessage(s.brokenReason, 240) } : {}),
        inFlight: s.inFlight,
      })),
      recentPermissionDecisions: this.permissionHandler.recentDecisions.slice(-10),
    };
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.disposed) {
      throw new Error('CodexAcpAdapter is disposed');
    }

    const config = this.getConfig();
    const dshSessionId = options.sessionId ?? `ephemeral-${randomUUID()}`;
    const existing = this.sessionStore.get(dshSessionId);

    // Check if this stream() call is resuming an in-flight ACP turn with parked AgentTeams tool results
    if (existing && this.mcpBridge.hasParkedCalls(dshSessionId)) {
      const turn = this.activeTurns.get(existing.acpSessionId);
      if (turn) {
        yield* this.resumeParkedTurn(turn, options);
        return;
      }
    }

    if (existing?.inFlight) {
      throw new Error(`Concurrent turn rejected for DSH session "${dshSessionId}"`);
    }
    if (existing?.broken) {
      throw new Error(
        `ACP session for "${dshSessionId}" is in broken state (${existing.brokenReason ?? 'disconnected'}); refusing unsafe auto-recovery`,
      );
    }

    if (options.signal?.aborted) {
      yield { type: 'finish', reason: 'aborted' };
      return;
    }

    await this.ensureConnected();
    const client = this.client!;
    const cwd = this.hostHooks.resolveCwd?.(dshSessionId) ?? process.cwd();
    const agentTeamsTools = filterAgentTeamsTools(options.tools);

    let mapping = existing;
    let isNewMapping = false;
    if (!mapping || options.messages.length < mapping.syncedMessageCount) {
      isNewMapping = true;
      const mcpServers: Array<Record<string, unknown>> = [];
      if (agentTeamsTools.length > 0) {
        const endpoint = await this.mcpBridge.registerScope(dshSessionId, agentTeamsTools, (call) => {
          const turn = this.activeTurns.get(mapping!.acpSessionId);
          if (turn) {
            this.handleParkedToolCall(turn, call);
          }
        });
        mcpServers.push({
          type: 'http',
          name: MCP_BRIDGE_SERVER_NAME,
          url: endpoint.url,
          headers: endpoint.headers,
        });
      }

      let setup: AcpSessionSetupPayload & { sessionId: string };
      try {
        setup = await client.request<AcpSessionSetupPayload & { sessionId: string }>(
          'session/new',
          { cwd, mcpServers },
          { timeoutMs: config.handshakeTimeoutMs, signal: options.signal },
        );
        if (!setup?.sessionId) {
          throw new Error('codex-acp session/new did not return a sessionId');
        }
      } catch (err) {
        this.mcpBridge.clearScope(dshSessionId, 'Session creation failed');
        throw err;
      }
      mapping = {
        dshSessionId,
        acpSessionId: setup.sessionId,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        syncedMessageCount: 0,
        broken: false,
        inFlight: true,
      };
      this.sessionStore.set(mapping);

      try {
        await this.applySessionConfig(client, mapping, options.model, options.reasoningEffort, config.requestTimeoutMs, options.signal);
      } catch (err) {
        mapping.inFlight = false;
        if (mapping.syncedMessageCount === 0) {
          this.sessionStore.delete(dshSessionId);
          this.mcpBridge.clearScope(dshSessionId, 'Session configuration failed');
        }
        throw err;
      }
    } else {
      mapping.inFlight = true;
      try {
        if (agentTeamsTools.length > 0) {
          await this.mcpBridge.registerScope(dshSessionId, agentTeamsTools, (call) => {
            const turn = this.activeTurns.get(mapping!.acpSessionId);
            if (turn) {
              this.handleParkedToolCall(turn, call);
            }
          });
        }
        if (mapping.model !== options.model || mapping.reasoningEffort !== options.reasoningEffort) {
          await this.applySessionConfig(client, mapping, options.model, options.reasoningEffort, config.requestTimeoutMs, options.signal);
        }
      } catch (err) {
        mapping.inFlight = false;
        throw err;
      }
    }

    let promptParts: AcpPromptContentBlock[];
    try {
      promptParts = await buildIncrementalPromptParts(options.messages, mapping.syncedMessageCount, {
        supportsImage: this.promptCapabilities?.image === true,
        signal: options.signal,
        readImageAttachment: this.hostHooks.readImageAttachment,
        resolveImageHostPath: this.hostHooks.resolveImageHostPath,
      });
    } catch (err) {
      mapping.inFlight = false;
      if (isNewMapping && mapping.syncedMessageCount === 0) {
        this.sessionStore.delete(dshSessionId);
        this.mcpBridge.clearScope(dshSessionId, 'Prompt assembly failed');
      }
      throw err;
    }
    if (options.signal?.aborted) {
      mapping.inFlight = false;
      this.cleanupEphemeralSession(dshSessionId);
      yield { type: 'finish', reason: 'aborted' };
      return;
    }
    if (promptParts.length === 0) {
      mapping.inFlight = false;
      this.cleanupEphemeralSession(dshSessionId);
      yield { type: 'finish', reason: 'stop' };
      return;
    }

    const turn = this.createTurnState(
      client,
      mapping.acpSessionId,
      dshSessionId,
      cwd,
      promptParts,
      config.promptTimeoutMs,
      agentTeamsTools.map((t) => t.name),
    );
    this.activeTurns.set(mapping.acpSessionId, turn);
    turn.bindSignal(options.signal);

    yield* this.consumeTurn(turn, mapping, options.messages.length);
  }

  private createTurnState(
    client: AcpClient,
    acpSessionId: string,
    dshSessionId: string,
    cwd: string,
    promptParts: AcpPromptContentBlock[],
    promptTimeoutMs: number,
    bridgeAllowedToolNames: readonly string[],
  ): ActiveTurnState {
    const turn: ActiveTurnState = {
      acpSessionId,
      dshSessionId,
      cwd,
      signal: undefined,
      queue: [],
      notifyQueue: null,
      openBlockIndex: null,
      openBlockType: null,
      openBlockText: '',
      nextBlockIndex: 0,
      lastActivityAt: Date.now(),
      turnDone: false,
      turnError: null,
      aborted: false,
      pausedForToolCall: false,
      bridgeAllowedTools: new Set(bridgeAllowedToolNames),
      observedMcpToolCalls: new Map(),
      consumedMcpToolCalls: new Set(),
      nativeToolProgress: new Map(),
      promptPromise: Promise.resolve(),
      inactivityTimer: undefined as unknown as NodeJS.Timeout,
      bindSignal: () => {},
      fail: () => {},
      cleanup: () => {},
    };

    const wake = () => {
      const fn = turn.notifyQueue;
      turn.notifyQueue = null;
      fn?.();
    };

    const rpcAbort = new AbortController();
    let cancelTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (turn.aborted || turn.turnDone) return;
      turn.aborted = true;
      client.notify('session/cancel', { sessionId: acpSessionId });
      this.mcpBridge.rejectParkedCalls(dshSessionId, 'Turn aborted');
      cancelTimer = setTimeout(() => {
        this.sessionStore.markBroken(dshSessionId, 'ACP did not acknowledge cancellation');
        rpcAbort.abort();
      }, this.getConfig().cancelGraceMs);
      wake();
    };
    turn.bindSignal = (signal) => {
      turn.signal?.removeEventListener('abort', onAbort);
      turn.signal = signal;
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    };

    turn.fail = (err) => {
      turn.turnError = err;
      this.sessionStore.markBroken(dshSessionId, err.message);
      client.notify('session/cancel', { sessionId: acpSessionId });
      this.mcpBridge.rejectParkedCalls(dshSessionId, err.message);
      rpcAbort.abort();
      turn.turnDone = true;
      wake();
    };

    turn.inactivityTimer = setInterval(() => {
      if (Date.now() - turn.lastActivityAt > promptTimeoutMs) {
        const phase = turn.pausedForToolCall ? 'waiting for a tool result' : 'of inactivity';
        turn.fail(new Error(`Codex ACP prompt timed out after ${promptTimeoutMs}ms ${phase}`));
      }
    }, 1000);

    turn.cleanup = () => {
      clearInterval(turn.inactivityTimer);
      clearTimeout(cancelTimer);
      turn.signal?.removeEventListener('abort', onAbort);
    };

    turn.promptPromise = client
      .request<{ stopReason?: string; usage?: unknown }>(
        'session/prompt',
        { sessionId: acpSessionId, prompt: promptParts },
        // The inactivity and parked-turn timer above bounds this request.
        { timeoutMs: 0, signal: rpcAbort.signal },
      )
      .then((res) => {
        if (res?.stopReason === 'cancelled') turn.aborted = true;
        turn.promptUsage = extractTokenUsage(res?.usage, turn.promptUsage);
        turn.turnDone = true;
      })
      .catch((err) => {
        turn.turnError ??= err instanceof Error ? err : new Error(String(err));
        if (!turn.aborted) {
          this.sessionStore.markBroken(dshSessionId, turn.turnError.message);
        }
        turn.turnDone = true;
      })
      .finally(() => {
        if (turn.pausedForToolCall) {
          if (!turn.aborted && !turn.turnError) {
            turn.turnError = new Error('ACP turn ended before the parked tool call was resolved');
            this.sessionStore.markBroken(dshSessionId, turn.turnError.message);
          }
          this.mcpBridge.rejectParkedCalls(dshSessionId, turn.turnError?.message ?? 'Turn aborted');
          this.sessionStore.markInFlight(dshSessionId, false);
          this.activeTurns.delete(acpSessionId);
          turn.cleanup();
        }
        wake();
      });

    return turn;
  }

  private pushTurnChunk(turn: ActiveTurnState, chunk: StreamChunk): void {
    turn.queue.push(chunk);
    const fn = turn.notifyQueue;
    turn.notifyQueue = null;
    fn?.();
  }

  private closeOpenBlock(turn: ActiveTurnState): void {
    if (turn.openBlockIndex !== null && turn.openBlockType !== null) {
      const block: ContentBlock = { type: turn.openBlockType, text: turn.openBlockText };
      this.pushTurnChunk(turn, { type: 'block-end', index: turn.openBlockIndex, block });
      turn.openBlockIndex = null;
      turn.openBlockType = null;
      turn.openBlockText = '';
    }
  }

  private handleParkedToolCall(turn: ActiveTurnState, call: ParkedToolCall): void {
    turn.lastActivityAt = Date.now();
    this.closeOpenBlock(turn);
    const idx = turn.nextBlockIndex++;
    this.pushTurnChunk(turn, { type: 'block-start', index: idx, blockType: 'tool-call' });
    this.pushTurnChunk(turn, {
      type: 'tool-call-delta',
      index: idx,
      id: call.callId,
      name: call.toolName,
      argumentsDelta: call.argumentsJson,
    });
    this.pushTurnChunk(turn, {
      type: 'block-end',
      index: idx,
      block: { type: 'tool-call', id: call.callId, name: call.toolName, arguments: call.argumentsJson },
    });
    turn.pausedForToolCall = true;
    const fn = turn.notifyQueue;
    turn.notifyQueue = null;
    fn?.();
  }

  private async *resumeParkedTurn(turn: ActiveTurnState, options: GenerateOptions): AsyncIterable<StreamChunk> {
    const mapping = this.sessionStore.get(turn.dshSessionId)!;
    turn.bindSignal(options.signal);
    if (turn.aborted) {
      turn.pausedForToolCall = false;
      yield* this.consumeTurn(turn, mapping, options.messages.length);
      return;
    }
    const delta = options.messages.slice(mapping.syncedMessageCount);
    const results = delta.filter((msg) => msg.role === 'tool');
    const parkedIds = this.mcpBridge.parkedCallIds(turn.dshSessionId);
    const resultIds = results.map((msg) => msg.toolCallId);
    if (results.length !== parkedIds.length || new Set(resultIds).size !== parkedIds.length ||
        resultIds.some((id) => !id || !parkedIds.includes(id))) {
      turn.pausedForToolCall = false;
      turn.fail(new Error('Tool results do not match the parked ACP tool calls'));
      yield* this.consumeTurn(turn, mapping, options.messages.length);
      return;
    }
    for (const msg of results) {
      if (!this.mcpBridge.resolveToolResult(turn.dshSessionId, msg.toolCallId!, extractTextFromMessage(msg), msg.isError === true)) {
        turn.pausedForToolCall = false;
        turn.fail(new Error('A parked ACP tool call could not be resolved'));
        yield* this.consumeTurn(turn, mapping, options.messages.length);
        return;
      }
    }
    turn.pausedForToolCall = false;
    turn.lastActivityAt = Date.now();
    yield* this.consumeTurn(turn, mapping, options.messages.length);
  }

  private async *consumeTurn(
    turn: ActiveTurnState,
    mapping: { syncedMessageCount: number; inFlight: boolean },
    messageCount: number,
  ): AsyncIterable<StreamChunk> {
    try {
      while (!turn.turnDone || turn.queue.length > 0) {
        if (turn.queue.length > 0) {
          yield turn.queue.shift()!;
          continue;
        }
        if (turn.pausedForToolCall) {
          mapping.syncedMessageCount = messageCount;
          yield* flushUsage(turn);
          yield { type: 'finish', reason: 'tool-calls' };
          return;
        }
        if (turn.aborted) break;
        await new Promise<void>((resolve) => {
          turn.notifyQueue = resolve;
        });
      }

      await turn.promptPromise;
      this.closeOpenBlock(turn);
      while (turn.queue.length > 0) {
        yield turn.queue.shift()!;
      }
      yield* flushUsage(turn);

      if (turn.aborted) {
        mapping.inFlight = false;
        this.activeTurns.delete(turn.acpSessionId);
        turn.cleanup();
        this.cleanupEphemeralSession(turn.dshSessionId);
        yield { type: 'finish', reason: 'aborted' };
        return;
      }
      if (turn.turnError) {
        throw turn.turnError;
      }

      mapping.syncedMessageCount = messageCount;
      mapping.inFlight = false;
      this.activeTurns.delete(turn.acpSessionId);
      turn.cleanup();
      this.cleanupEphemeralSession(turn.dshSessionId);
      yield { type: 'finish', reason: 'stop' };
    } catch (err) {
      mapping.inFlight = false;
      this.activeTurns.delete(turn.acpSessionId);
      turn.cleanup();
      this.cleanupEphemeralSession(turn.dshSessionId);
      throw err;
    }
  }

  private cleanupEphemeralSession(dshSessionId: string): void {
    if (!dshSessionId.startsWith('ephemeral-')) return;
    this.mcpBridge.clearScope(dshSessionId, 'Ephemeral session ended');
    this.sessionStore.delete(dshSessionId);
  }

  private computeCatalogFingerprint(config: CodexAcpPluginConfig): string {
    return JSON.stringify({
      codexPath: config.codexPath,
      codexAcpPath: config.codexAcpPath,
      extraArgs: config.extraArgs,
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const turn of this.activeTurns.values()) {
      turn.cleanup();
    }
    this.activeTurns.clear();
    await this.mcpBridge.dispose();
    if (this.client) {
      await this.client.dispose();
      this.client = null;
    }
    this.sessionStore.clear();
  }

  private async ensureCatalog(): Promise<DiscoveredCatalog> {
    const config = this.getConfig();
    const fingerprint = this.computeCatalogFingerprint(config);
    if (
      this.catalog &&
      this.catalogFingerprint === fingerprint &&
      Date.now() - this.catalogFetchedAt < CATALOG_TTL_MS
    ) {
      return this.catalog;
    }
    if (this.catalogPromise && this.catalogFingerprint === fingerprint) {
      return this.catalogPromise;
    }

    this.catalog = null;
    this.catalogFingerprint = fingerprint;
    const pending = (async () => {
      try {
        await this.ensureConnected();
        const setup = await this.client!.request<AcpSessionSetupPayload & { sessionId?: string }>(
          'session/new',
          { cwd: process.cwd(), mcpServers: [] },
          { timeoutMs: config.handshakeTimeoutMs },
        );
        const parsed = parseCatalogFromSessionSetup(setup, {
          supportsImage: this.promptCapabilities?.image === true,
        });
        if (this.catalogFingerprint === fingerprint) {
          this.catalog = parsed;
          this.catalogFetchedAt = Date.now();
        }
        if (this.lastErrorFromCatalog) {
          this.lastError = undefined;
          this.lastErrorFromCatalog = false;
        }

        if (setup?.sessionId) {
          try {
            await this.client!.request('session/close', { sessionId: setup.sessionId }, { timeoutMs: 5000 });
          } catch {
            // best-effort close of temporary discovery session
          }
        }
        return parsed;
      } catch (err) {
        this.lastError = sanitizeErrorMessage(err);
        this.lastErrorFromCatalog = true;
        throw err;
      }
    })();

    this.catalogPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.catalogPromise === pending) {
        this.catalogPromise = null;
      }
    }
  }

  private async applySessionConfig(
    client: AcpClient,
    mapping: { acpSessionId: string; model: string; reasoningEffort?: string },
    model: string,
    reasoningEffort: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (model) {
      await client.request(
        'session/set_config_option',
        { sessionId: mapping.acpSessionId, configId: 'model', value: model },
        { timeoutMs, signal },
      );
      mapping.model = model;
    }
    if (reasoningEffort) {
      await client.request(
        'session/set_config_option',
        { sessionId: mapping.acpSessionId, configId: 'reasoning_effort', value: reasoningEffort },
        { timeoutMs, signal },
      );
      mapping.reasoningEffort = reasoningEffort;
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.client?.isAlive) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const config = this.getConfig();
      if (!this.clientFactory) {
        try {
          this.codexProbe = await probeCodexBinary(config.codexPath, {
            fallbackBinaryName: 'codex',
            defaultPath: DEFAULT_CODEX_PATH,
            bundledPackage: '@openai/codex',
            bundledBinName: 'codex',
            bundledThroughPackage: '@agentclientprotocol/codex-acp',
          });
          this.codexAcpProbe = await probeExecutable(config.codexAcpPath, 'codexAcpPath', {
            fallbackBinaryName: 'codex-acp',
            defaultPath: DEFAULT_CODEX_ACP_PATH,
            bundledPackage: '@agentclientprotocol/codex-acp',
            bundledBinName: 'codex-acp',
          });
        } catch (err) {
          this.lastError = sanitizeErrorMessage(err);
          throw err;
        }
      }

      const launchSpec = resolveLaunchSpec(
        this.codexAcpProbe?.realPath ?? config.codexAcpPath,
        config.extraArgs,
      );
      const env: Record<string, string> = {
        ...buildSanitizedEnv({
          codexPath: this.codexProbe?.realPath ?? config.codexPath,
          initialAgentMode: config.initialAgentMode,
        }),
        ...launchSpec.envPatch,
      };

      const opts: ConstructorParameters<typeof AcpClient>[0] = {
        command: launchSpec.command,
        args: launchSpec.args,
        env,
        requestTimeoutMs: config.requestTimeoutMs,
        cancelGraceMs: config.cancelGraceMs,
        onSessionUpdate: (params) => this.handleSessionUpdate(params),
        onQuotaUpdate: (params) => {
          this.latestQuota = { available: true, data: params, updatedAt: Date.now() };
        },
        onPermissionRequest: (req: AcpPermissionRequest): Promise<AcpPermissionResponse> =>
          this.permissionHandler.handle(req),
        onExit: ({ code, signal }) => {
          this.sessionStore.markAllBroken(`codex-acp exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
          this.client = null;
        },
        onLog: (level, message) => {
          if (config.enableDiagnosticsLog || level === 'warn') {
            this.onLog?.(level, redactSensitiveText(message));
          }
        },
      };

      const client = this.clientFactory ? this.clientFactory(opts) : new AcpClient(opts);
      client.start();

      let initRes: {
        agentInfo?: { name?: string; version?: string };
        agentCapabilities?: { promptCapabilities?: AcpPromptCapabilities };
      };
      try {
        initRes = await client.request(
          'initialize',
          {
            protocolVersion: 1,
            clientInfo: { name: 'dsh-codex-acp', version: PKG_VERSION },
            clientCapabilities: {},
          },
          { timeoutMs: config.handshakeTimeoutMs },
        );
      } catch (err) {
        this.lastError = sanitizeErrorMessage(err);
        throw err;
      }

      this.agentInfo = initRes?.agentInfo;
      const pc = initRes?.agentCapabilities?.promptCapabilities;
      this.promptCapabilities = pc && typeof pc === 'object'
        ? {
            ...(typeof pc.image === 'boolean' ? { image: pc.image } : {}),
            ...(typeof pc.embeddedContext === 'boolean' ? { embeddedContext: pc.embeddedContext } : {}),
          }
        : undefined;
      this.lastError = undefined;
      this.lastErrorFromCatalog = false;
      this.client = client;

      try {
        const quota = await client.request('quota/status', {}, { timeoutMs: 5000 });
        this.latestQuota = quota
          ? { available: true, data: quota, updatedAt: Date.now() }
          : { available: false, reason: 'Empty quota response', updatedAt: Date.now() };
      } catch (err) {
        this.latestQuota = {
          available: false,
          reason: sanitizeErrorMessage(err),
          updatedAt: Date.now(),
        };
      }
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
    if (!sessionId) return;
    const turn = this.activeTurns.get(sessionId);
    if (!turn) return;
    turn.lastActivityAt = Date.now();

    const update = (params.update && typeof params.update === 'object' ? params.update : {}) as Record<string, unknown>;
    const kind = update.sessionUpdate;
    const content = (update.content && typeof update.content === 'object' ? update.content : undefined) as
      | Record<string, unknown>
      | undefined;

    if (kind === 'agent_message_chunk' && content?.type === 'text' && typeof content.text === 'string') {
      if (turn.openBlockType !== 'text') {
        this.closeOpenBlock(turn);
        turn.openBlockIndex = turn.nextBlockIndex++;
        turn.openBlockType = 'text';
        turn.openBlockText = '';
        this.pushTurnChunk(turn, { type: 'block-start', index: turn.openBlockIndex, blockType: 'text' });
      }
      turn.openBlockText += content.text;
      this.pushTurnChunk(turn, { type: 'text-delta', index: turn.openBlockIndex!, text: content.text });
    } else if (kind === 'agent_thought_chunk' && content?.type === 'text' && typeof content.text === 'string') {
      if (turn.openBlockType !== 'reasoning') {
        this.closeOpenBlock(turn);
        turn.openBlockIndex = turn.nextBlockIndex++;
        turn.openBlockType = 'reasoning';
        turn.openBlockText = '';
        this.pushTurnChunk(turn, { type: 'block-start', index: turn.openBlockIndex, blockType: 'reasoning' });
      }
      turn.openBlockText += content.text;
      this.pushTurnChunk(turn, { type: 'reasoning-delta', index: turn.openBlockIndex!, text: content.text });
    } else if (kind === 'usage_update' || kind === 'token_usage') {
      turn.promptUsage = extractTokenUsage(update, turn.promptUsage);
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
      const rawInput =
        (update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : undefined) ??
        (update.input && typeof update.input === 'object' ? update.input : undefined);
      const rec = rawInput as Record<string, unknown> | undefined;
      if (toolCallId && rec && typeof rec.server === 'string' && typeof rec.tool === 'string') {
        const existing = turn.observedMcpToolCalls.get(toolCallId);
        if (existing) {
          if (existing.server !== rec.server || existing.tool !== rec.tool) {
            this.onLog?.(
              'warn',
              `Ignored conflicting MCP tool call update for ${redactSessionId(toolCallId)}: ` +
                `kept ${existing.server}:${existing.tool}, rejected ${rec.server}:${rec.tool}`,
            );
          }
        } else {
          turn.observedMcpToolCalls.set(toolCallId, {
            server: rec.server,
            tool: rec.tool,
          });
        }
      }

      // Surface concise, redacted progress for native ACP tools inside a reasoning block
      // without emitting DSH tool-call blocks or touching AgentTeams bridge handoffs.
      const trackedMcp = toolCallId ? turn.observedMcpToolCalls.get(toolCallId) : undefined;
      const isBridgeCall = rec?.server === MCP_BRIDGE_SERVER_NAME || trackedMcp?.server === MCP_BRIDGE_SERVER_NAME;
      if (!isBridgeCall) {
        const progressKey = toolCallId ?? (typeof update.title === 'string' ? update.title : 'tool');
        const prev = turn.nativeToolProgress.get(progressKey);
        const rawStatus = typeof update.status === 'string' && update.status.trim()
          ? update.status.trim()
          : (kind === 'tool_call' ? 'pending' : 'in_progress');
        const rawTitle =
          (typeof update.title === 'string' && update.title.trim()) ||
          (typeof update.kind === 'string' && update.kind.trim()) ||
          prev?.title ||
          'tool';
        const safeTitle = redactSensitiveText(rawTitle).replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
        if (safeTitle && (!prev || prev.status !== rawStatus || prev.title !== safeTitle)) {
          turn.nativeToolProgress.set(progressKey, { title: safeTitle, status: rawStatus });
          const needsLeadingNewline =
            turn.openBlockType === 'reasoning' &&
            turn.openBlockText.length > 0 &&
            !turn.openBlockText.endsWith('\n');
          const line = `${needsLeadingNewline ? '\n' : ''}> [工具] ${formatNativeToolStatus(rawStatus)}：${safeTitle}\n`;
          if (turn.openBlockType !== 'reasoning') {
            this.closeOpenBlock(turn);
            turn.openBlockIndex = turn.nextBlockIndex++;
            turn.openBlockType = 'reasoning';
            turn.openBlockText = '';
            this.pushTurnChunk(turn, { type: 'block-start', index: turn.openBlockIndex, blockType: 'reasoning' });
          }
          turn.openBlockText += line;
          this.pushTurnChunk(turn, { type: 'reasoning-delta', index: turn.openBlockIndex!, text: line });
        }
      }
    }
  }
}
