import { randomUUID } from 'node:crypto';
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  Message,
  PreparedAdapterCall,
  StreamChunk,
} from '@deepseek-ai/dsh-llm';
import { AcpClient, type AcpPermissionRequest, type AcpPermissionResponse } from '../runtime/acp-client.js';
import { collectProcessTreeEvidence, probeCodexBinary, probeExecutable, type BinaryProbeResult, type ProcessTreeEvidence } from '../runtime/binary-probe.js';
import { buildSanitizedEnv, redactSensitiveText } from '../runtime/redact.js';
import type { CodexAcpPluginConfig } from '../settings.js';
import {
  CODEX_ACP_PROVIDER_ID,
  parseCatalogFromSessionSetup,
  resolveModelFromCatalog,
  type AcpSessionSetupPayload,
  type DiscoveredCatalog,
} from './catalog.js';
import { FailClosedPermissionHandler } from './permission.js';
import { SessionStore } from './session-store.js';

export interface CodexAcpDiagnostics {
  connected: boolean;
  acpPid?: number;
  codexProbe?: BinaryProbeResult;
  codexAcpProbe?: BinaryProbeResult;
  processTree?: ProcessTreeEvidence;
  agentInfo?: { name?: string; version?: string };
  quota: { available: boolean; data?: unknown; reason?: string };
  activeSessions: number;
  recentPermissionDecisions: ReturnType<FailClosedPermissionHandler['recentDecisions']['slice']>;
}

interface ActiveTurnCollector {
  acpSessionId: string;
  pushChunk: (chunk: StreamChunk) => void;
  onActivity: () => void;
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

function buildIncrementalPromptParts(messages: Message[], syncedCount: number): Array<{ type: 'text'; text: string }> {
  const delta = messages.slice(syncedCount);
  const nonSystem = delta.filter((m) => m.role !== 'system' && m.role !== 'assistant');
  const text = nonSystem
    .map((m) => {
      const body = extractTextFromMessage(m);
      if (m.role === 'tool') {
        return `[Tool Result (${m.toolCallId ?? 'unknown'})${m.isError ? ' ERROR' : ''}]:\n${body}`;
      }
      if (m.role === 'developer') {
        return `[Developer]:\n${body}`;
      }
      return body;
    })
    .filter((t) => t.trim().length > 0)
    .join('\n\n');

  return text ? [{ type: 'text', text }] : [];
}

export class CodexAcpAdapter {
  private client: AcpClient | null = null;
  private initPromise: Promise<void> | null = null;
  private catalog: DiscoveredCatalog | null = null;
  private codexProbe?: BinaryProbeResult;
  private codexAcpProbe?: BinaryProbeResult;
  private agentInfo?: { name?: string; version?: string };
  private latestQuota: { available: boolean; data?: unknown; reason?: string } = {
    available: false,
    reason: 'Not queried yet',
  };
  private readonly sessionStore = new SessionStore();
  private readonly permissionHandler = new FailClosedPermissionHandler();
  private readonly turnCollectors = new Map<string, ActiveTurnCollector>();
  private disposed = false;

  constructor(
    private readonly getConfig: () => CodexAcpPluginConfig,
    private readonly onLog?: (level: 'info' | 'warn', message: string) => void,
    private readonly clientFactory?: (opts: ConstructorParameters<typeof AcpClient>[0]) => AcpClient,
  ) {}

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
    return this.ensureCatalog();
  }

  async getDiagnostics(): Promise<CodexAcpDiagnostics> {
    const pid = this.client?.pid;
    const processTree = pid && this.client?.isAlive ? await collectProcessTreeEvidence(pid) : undefined;
    return {
      connected: Boolean(this.client?.isAlive),
      ...(pid !== undefined ? { acpPid: pid } : {}),
      ...(this.codexProbe ? { codexProbe: this.codexProbe } : {}),
      ...(this.codexAcpProbe ? { codexAcpProbe: this.codexAcpProbe } : {}),
      ...(processTree ? { processTree } : {}),
      ...(this.agentInfo ? { agentInfo: this.agentInfo } : {}),
      quota: this.latestQuota,
      activeSessions: this.sessionStore.list().length,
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

    if (existing?.inFlight) {
      throw new Error(`Concurrent turn rejected for DSH session "${dshSessionId}"`);
    }
    if (existing?.broken) {
      throw new Error(
        `ACP session for "${dshSessionId}" is in broken state (${existing.brokenReason ?? 'disconnected'}); refusing unsafe auto-recovery`,
      );
    }

    await this.ensureConnected();
    const client = this.client!;

    let mapping = existing;
    if (!mapping || options.messages.length < mapping.syncedMessageCount) {
      // Create a fresh ACP session
      const setup = await client.request<AcpSessionSetupPayload & { sessionId: string }>(
        'session/new',
        {
          cwd: process.cwd(),
          mcpServers: [],
        },
        { timeoutMs: config.handshakeTimeoutMs, signal: options.signal },
      );
      if (!setup?.sessionId) {
        throw new Error('codex-acp session/new did not return a sessionId');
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

      // Apply requested model and reasoning effort via session/set_config_option
      await this.applySessionConfig(client, mapping, options.model, options.reasoningEffort, config.requestTimeoutMs, options.signal);
    } else {
      mapping.inFlight = true;
      if (mapping.model !== options.model || mapping.reasoningEffort !== options.reasoningEffort) {
        await this.applySessionConfig(client, mapping, options.model, options.reasoningEffort, config.requestTimeoutMs, options.signal);
      }
    }

    const promptParts = buildIncrementalPromptParts(options.messages, mapping.syncedMessageCount);
    if (promptParts.length === 0) {
      mapping.inFlight = false;
      yield { type: 'finish', reason: 'stop' };
      return;
    }

    const queue: StreamChunk[] = [];
    let notifyQueue: (() => void) | null = null;
    let openBlockIndex: number | null = null;
    let openBlockType: 'text' | 'reasoning' | null = null;
    let openBlockText = '';
    let nextBlockIndex = 0;

    const pushChunk = (chunk: StreamChunk) => {
      queue.push(chunk);
      const wake = notifyQueue;
      notifyQueue = null;
      wake?.();
    };

    const closeOpenBlock = () => {
      if (openBlockIndex !== null && openBlockType !== null) {
        const block: ContentBlock = { type: openBlockType, text: openBlockText };
        pushChunk({ type: 'block-end', index: openBlockIndex, block });
        openBlockIndex = null;
        openBlockType = null;
        openBlockText = '';
      }
    };

    let lastActivityAt = Date.now();
    this.turnCollectors.set(mapping.acpSessionId, {
      acpSessionId: mapping.acpSessionId,
      onActivity: () => {
        lastActivityAt = Date.now();
      },
      pushChunk: (chunk) => {
        if (chunk.type === 'text-delta') {
          if (openBlockType !== 'text') {
            closeOpenBlock();
            openBlockIndex = nextBlockIndex++;
            openBlockType = 'text';
            openBlockText = '';
            pushChunk({ type: 'block-start', index: openBlockIndex, blockType: 'text' });
          }
          openBlockText += chunk.text;
          pushChunk({ type: 'text-delta', index: openBlockIndex!, text: chunk.text });
        } else if (chunk.type === 'reasoning-delta') {
          if (openBlockType !== 'reasoning') {
            closeOpenBlock();
            openBlockIndex = nextBlockIndex++;
            openBlockType = 'reasoning';
            openBlockText = '';
            pushChunk({ type: 'block-start', index: openBlockIndex, blockType: 'reasoning' });
          }
          openBlockText += chunk.text;
          pushChunk({ type: 'reasoning-delta', index: openBlockIndex!, text: chunk.text });
        } else {
          pushChunk(chunk);
        }
      },
    });

    let turnDone = false;
    let turnError: Error | null = null;
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      client.notify('session/cancel', { sessionId: mapping!.acpSessionId });
      const wake = notifyQueue;
      notifyQueue = null;
      wake?.();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const inactivityTimer = setInterval(() => {
      if (Date.now() - lastActivityAt > config.promptTimeoutMs) {
        turnError = new Error(`Codex ACP prompt timed out after ${config.promptTimeoutMs}ms of inactivity`);
        client.notify('session/cancel', { sessionId: mapping!.acpSessionId });
        turnDone = true;
        const wake = notifyQueue;
        notifyQueue = null;
        wake?.();
      }
    }, 1000);

    const promptPromise = client
      .request<{ stopReason?: string }>(
        'session/prompt',
        {
          sessionId: mapping.acpSessionId,
          prompt: promptParts,
        },
        { timeoutMs: config.promptTimeoutMs + 10_000 },
      )
      .then((res) => {
        if (res?.stopReason === 'cancelled') {
          aborted = true;
        }
        turnDone = true;
      })
      .catch((err) => {
        turnError = err instanceof Error ? err : new Error(String(err));
        if (!aborted) {
          this.sessionStore.markBroken(dshSessionId, turnError.message);
        }
        turnDone = true;
      })
      .finally(() => {
        const wake = notifyQueue;
        notifyQueue = null;
        wake?.();
      });

    try {
      while (!turnDone || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (aborted) break;
        await new Promise<void>((resolve) => {
          notifyQueue = resolve;
        });
      }

      await promptPromise;
      closeOpenBlock();
      while (queue.length > 0) {
        yield queue.shift()!;
      }

      if (aborted) {
        mapping.inFlight = false;
        yield { type: 'finish', reason: 'aborted' };
        return;
      }
      if (turnError) {
        throw turnError;
      }

      mapping.syncedMessageCount = options.messages.length;
      mapping.inFlight = false;
      yield { type: 'finish', reason: 'stop' };
    } finally {
      clearInterval(inactivityTimer);
      options.signal?.removeEventListener('abort', onAbort);
      this.turnCollectors.delete(mapping.acpSessionId);
      if (mapping.inFlight) {
        mapping.inFlight = false;
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.turnCollectors.clear();
    if (this.client) {
      await this.client.dispose();
      this.client = null;
    }
    this.sessionStore.clear();
  }

  private async ensureCatalog(): Promise<DiscoveredCatalog> {
    if (this.catalog) return this.catalog;
    await this.ensureConnected();
    const config = this.getConfig();
    const setup = await this.client!.request<AcpSessionSetupPayload & { sessionId?: string }>(
      'session/new',
      { cwd: process.cwd(), mcpServers: [] },
      { timeoutMs: config.handshakeTimeoutMs },
    );
    const parsed = parseCatalogFromSessionSetup(setup);
    this.catalog = parsed;

    if (setup?.sessionId) {
      try {
        await this.client!.request('session/close', { sessionId: setup.sessionId }, { timeoutMs: 5000 });
      } catch {
        // best-effort close of temporary discovery session
      }
    }
    return parsed;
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
        this.codexProbe = await probeCodexBinary(config.codexPath);
        this.codexAcpProbe = await probeExecutable(config.codexAcpPath, 'codexAcpPath');
      }

      const env = buildSanitizedEnv({
        codexPath: this.codexProbe?.realPath ?? config.codexPath,
        initialAgentMode: config.initialAgentMode,
      });

      const opts: ConstructorParameters<typeof AcpClient>[0] = {
        command: this.codexAcpProbe?.realPath ?? config.codexAcpPath,
        args: config.extraArgs,
        env,
        requestTimeoutMs: config.requestTimeoutMs,
        cancelGraceMs: config.cancelGraceMs,
        onSessionUpdate: (params) => this.handleSessionUpdate(params),
        onQuotaUpdate: (params) => {
          this.latestQuota = { available: true, data: params };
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

      const initRes = await client.request<{ agentInfo?: { name?: string; version?: string } }>(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'dsh-codex-acp', version: '0.1.0' },
          clientCapabilities: {},
        },
        { timeoutMs: config.handshakeTimeoutMs },
      );

      this.agentInfo = initRes?.agentInfo;
      this.client = client;

      try {
        const quota = await client.request('quota/status', {}, { timeoutMs: 5000 });
        this.latestQuota = quota ? { available: true, data: quota } : { available: false, reason: 'Empty quota response' };
      } catch (err) {
        this.latestQuota = {
          available: false,
          reason: err instanceof Error ? err.message : 'Quota unavailable',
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
    const collector = this.turnCollectors.get(sessionId);
    if (!collector) return;
    collector.onActivity();

    const update = (params.update && typeof params.update === 'object' ? params.update : {}) as Record<string, unknown>;
    const kind = update.sessionUpdate;
    const content = (update.content && typeof update.content === 'object' ? update.content : undefined) as
      | Record<string, unknown>
      | undefined;

    if (kind === 'agent_message_chunk' && content?.type === 'text' && typeof content.text === 'string') {
      collector.pushChunk({ type: 'text-delta', index: 0, text: content.text });
    } else if (kind === 'agent_thought_chunk' && content?.type === 'text' && typeof content.text === 'string') {
      collector.pushChunk({ type: 'reasoning-delta', index: 0, text: content.text });
    } else if (kind === 'usage_update' || kind === 'token_usage') {
      const inputTokens = typeof update.inputTokens === 'number' ? update.inputTokens : 0;
      const outputTokens = typeof update.outputTokens === 'number' ? update.outputTokens : 0;
      collector.pushChunk({
        type: 'usage',
        usage: { inputTokens, outputTokens },
      });
    }
  }
}
