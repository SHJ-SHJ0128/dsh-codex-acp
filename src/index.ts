import type { Context } from '@deepseek-ai/cordis';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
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

    return async () => {
      unregister();
      await inner.dispose();
    };
  }, 'codex-acp.adapter()');
}
