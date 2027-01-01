import type { Context } from '@deepseek-ai/cordis';
import { LlmAdapter, type ImageAttachmentRef, type StoredImageAttachment } from '@deepseek-ai/dsh-llm';
import { buildStatusSnapshot, formatStatusMarkdown, friendlyErrorHint } from './diagnostics/status.js';
import { sanitizeErrorMessage } from './runtime/redact.js';
import { Config, normalizeConfig, type CodexAcpPluginConfig } from './settings.js';
import { CodexAcpAdapter } from './session/adapter.js';
import { CODEX_ACP_PROVIDER_ID } from './session/catalog.js';
import type { DshApprovalServiceLike } from './session/permission.js';

export { Config, normalizeConfig, type CodexAcpPluginConfig } from './settings.js';
export { CodexAcpAdapter, type CodexAcpAdapterHostHooks, type CodexAcpDiagnostics } from './session/adapter.js';
export { CODEX_ACP_PROVIDER_ID } from './session/catalog.js';
export { AcpClient, AcpRpcError } from './runtime/acp-client.js';
export {
  buildProbeEnv,
  collectProcessTreeEvidence,
  DEFAULT_CODEX_ACP_PATH,
  DEFAULT_CODEX_PATH,
  findExecutableInPath,
  probeCodexBinary,
  probeExecutable,
  resolveBundledBinaryPath,
  resolveExecutablePath,
  resolveLaunchSpec,
  type BinaryProbeResult,
  type LaunchSpec,
  type LaunchSpecOptions,
  type ProbeExecutableOptions,
} from './runtime/binary-probe.js';
export { buildSanitizedEnv, DEFAULT_PATH, redactSensitiveText } from './runtime/redact.js';
export {
  DshApprovalPermissionHandler,
  FailClosedPermissionHandler,
  type ApprovalBridgeOptions,
  type DshApprovalOutcome,
  type DshApprovalServiceLike,
  type PermissionDecisionRecord,
} from './session/permission.js';
export { SessionStore } from './session/session-store.js';
export {
  AGENT_TEAMS_COORDINATION_TOOL_ALLOWLIST,
  AgentTeamsMcpBridge,
  filterAgentTeamsTools,
  MCP_BRIDGE_SERVER_NAME,
} from './bridge/agent-teams-mcp-bridge.js';
export {
  buildStatusSnapshot,
  classifyBinarySourceLabel,
  formatResetTime,
  formatStatusMarkdown,
  friendlyErrorHint,
  parseQuotaSummary,
  type CodexAcpStatusSnapshot,
  type ParsedQuotaMeter,
  type ParsedQuotaPool,
  type ParsedQuotaSummary,
  type SanitizedBinaryInfo,
} from './diagnostics/status.js';
export {
  buildIncrementalPromptParts,
  MAX_PROMPT_IMAGE_BYTES,
  type AcpPromptCapabilities,
  type AcpPromptContentBlock,
  type BuildPromptPartsOptions,
  type CodexAcpQuotaState,
} from './session/adapter.js';
export { redactEmails, redactForDiagnostics, redactHomePath } from './runtime/redact.js';
export type { BinarySource } from './runtime/binary-probe.js';

interface AttachmentsServiceLike {
  readImage?(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>;
  imageHostPath?(ref: ImageAttachmentRef): string | undefined;
}

interface CommandsServiceLike {
  register?(definition: {
    name: string;
    description: string;
    input?: { hint: string; attachments?: boolean };
    handler: (invocation: { agent: { readonly id: string }; rawInput: string }) => Promise<
      { kind: 'success'; text: string } | { kind: 'error'; text: string }
    >;
  }): () => void;
}

export const name = 'llm-codex-acp';
export const inject = ['llm'];

export function apply(ctx: Context, rawConfig: Partial<CodexAcpPluginConfig> = {}): void {
  const getConfig = () => normalizeConfig(rawConfig);
  const inner = new CodexAcpAdapter(
    getConfig,
    (level, message) => {
      if (level === 'warn') ctx.logger?.warn?.(`[codex-acp] ${message}`);
      else ctx.logger?.info?.(`[codex-acp] ${message}`);
    },
    undefined,
    {
      getApprovalService: () => ctx.get<DshApprovalServiceLike>('approval'),
      resolveAgent: (dshSessionId) => {
        const agents = ctx.get<{ get?: (id: string) => { readonly id: string } | undefined }>('agents');
        return agents?.get?.(dshSessionId);
      },
      resolveCwd: (dshSessionId) => {
        const sessions = ctx.get<{ get?: (id: string) => { header?: { cwd?: string } } | undefined }>('sessions');
        const workingDirectory = ctx.get<{
          get?: (session: { header?: { cwd?: string } }) => string | undefined;
          defaultDirectory?: string;
        }>('workingDirectory');
        const session = dshSessionId ? sessions?.get?.(dshSessionId) : undefined;
        if (session && workingDirectory?.get) {
          try {
            const wd = workingDirectory.get(session);
            if (wd) return wd;
          } catch {
            // fall back to session header cwd below
          }
        }
        return session?.header?.cwd ?? workingDirectory?.defaultDirectory;
      },
      resolveMemberLabel: (dshSessionId) => {
        const subagents = ctx.get<{
          namesOf?: (agent: { readonly id: string }) => { self: string; parent?: string };
        }>('subagents');
        const agents = ctx.get<{ get?: (id: string) => { readonly id: string } | undefined }>('agents');
        const agent = agents?.get?.(dshSessionId);
        if (agent && subagents?.namesOf) {
          try {
            const names = subagents.namesOf(agent);
            return names.self;
          } catch {
            return undefined;
          }
        }
        return undefined;
      },
      readImageAttachment: async (ref, signal) => {
        const attachments = ctx.get<AttachmentsServiceLike>('attachments');
        if (!attachments?.readImage) {
          throw new Error('DSH attachments service is unavailable');
        }
        return attachments.readImage(ref, signal);
      },
      resolveImageHostPath: (ref) => {
        const attachments = ctx.get<AttachmentsServiceLike>('attachments');
        return attachments?.imageHostPath?.(ref);
      },
    },
  );

  // Wrap in a real LlmAdapter subclass at runtime so DSH `instanceof LlmAdapter` checks pass.
  class DshCodexAcpLlmAdapter extends LlmAdapter {
    override providerInfo(provider: string) {
      return inner.providerInfo(provider);
    }
    override listModels(provider: string) {
      return inner.listModels(provider);
    }
    override resolveModel(provider: string, model: string, signal?: AbortSignal) {
      return inner.resolveModel(provider, model, signal);
    }
    override prepareCall(provider: string, model: string, signal?: AbortSignal) {
      return inner.prepareCall(provider, model, signal);
    }
    override stream(options: Parameters<CodexAcpAdapter['stream']>[0]) {
      return inner.stream(options);
    }
  }

  const adapter = new DshCodexAcpLlmAdapter();

  ctx.effect(() => {
    const unregister = ctx.llm.registerAdapter([CODEX_ACP_PROVIDER_ID], adapter);
    ctx.emit('llm/models-updated', CODEX_ACP_PROVIDER_ID);
    const commands = ctx.get<CommandsServiceLike>('commands');
    const unregisterCmd = commands?.register?.({
      name: 'codex',
      description: '查看 Codex ACP 连接状态、配额余量、诊断信息或重置会话',
      input: { hint: 'status | quota | refresh | reconnect | reset | diag' },
      handler: async (invocation) => {
        const sub = invocation.rawInput.trim().toLowerCase() || 'status';
        try {
          if (sub === 'status') {
            return { kind: 'success', text: formatStatusMarkdown(buildStatusSnapshot(await inner.getDiagnostics())) };
          }
          if (sub === 'quota') {
            await inner.refreshQuota();
            return { kind: 'success', text: formatStatusMarkdown(buildStatusSnapshot(await inner.getDiagnostics())) };
          }
          if (sub === 'refresh') {
            const catalog = await inner.refreshCatalog();
            ctx.emit('llm/models-updated', CODEX_ACP_PROVIDER_ID);
            const snapshot = buildStatusSnapshot(await inner.getDiagnostics());
            return {
              kind: 'success',
              text: `已刷新模型列表（发现 ${catalog.models.length} 个模型）。\n\n${formatStatusMarkdown(snapshot)}`,
            };
          }
          if (sub === 'reconnect') {
            await inner.reconnect();
            ctx.emit('llm/models-updated', CODEX_ACP_PROVIDER_ID);
            const snapshot = buildStatusSnapshot(await inner.getDiagnostics());
            return { kind: 'success', text: `已重新连接 codex-acp。\n\n${formatStatusMarkdown(snapshot)}` };
          }
          if (sub === 'reset') {
            const res = await inner.resetSession(invocation.agent.id);
            const note =
              res.previousState === 'broken'
                ? '已清理异常（broken）会话映射，下一条消息将新建干净的 ACP 会话。'
                : res.previousState === 'idle'
                  ? '已重置当前会话映射，下一条消息将新建干净的 ACP 会话。'
                  : '当前没有可重置的 ACP 会话映射。';
            return { kind: 'success', text: note };
          }
          if (sub === 'diag') {
            const snapshot = buildStatusSnapshot(await inner.getDiagnostics());
            return {
              kind: 'success',
              text: `以下诊断信息已自动脱敏（路径用户名、邮箱与常见凭据均已遮盖），可直接复制提 Issue：\n\n\`\`\`json\n${snapshot.diagnosticText}\n\`\`\``, 
            };
          }
          return {
            kind: 'error',
            text: `未知子命令：${sub}。可用：status | quota | refresh | reconnect | reset | diag`,
          };
        } catch (err) {
          const msg = sanitizeErrorMessage(err);
          const hint = friendlyErrorHint(msg);
          return {
            kind: 'error',
            text: hint ? `${msg}\n\n建议：${hint}` : msg,
          };
        }
      },
    });

    return async () => {
      unregisterCmd?.();
      unregister();
      await inner.dispose();
    };
  }, 'codex-acp.adapter()');
}
