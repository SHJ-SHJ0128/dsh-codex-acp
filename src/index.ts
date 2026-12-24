import type { Context } from '@deepseek-ai/cordis';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { Config, normalizeConfig, type CodexAcpPluginConfig } from './settings.js';
import { CodexAcpAdapter } from './session/adapter.js';
import { CODEX_ACP_PROVIDER_ID } from './session/catalog.js';

export { Config, normalizeConfig, type CodexAcpPluginConfig } from './settings.js';
export { CodexAcpAdapter } from './session/adapter.js';
export { CODEX_ACP_PROVIDER_ID } from './session/catalog.js';
export { AcpClient, AcpRpcError } from './runtime/acp-client.js';
export { collectProcessTreeEvidence, probeCodexBinary, probeExecutable } from './runtime/binary-probe.js';
export { buildSanitizedEnv, redactSensitiveText } from './runtime/redact.js';
export { FailClosedPermissionHandler } from './session/permission.js';
export { SessionStore } from './session/session-store.js';

export const name = 'llm-codex-acp';
export const inject = ['llm'];

export function apply(ctx: Context, rawConfig: Partial<CodexAcpPluginConfig> = {}): void {
  const getConfig = () => normalizeConfig(rawConfig);
  const inner = new CodexAcpAdapter(getConfig, (level, message) => {
    if (level === 'warn') ctx.logger?.warn?.(`[codex-acp] ${message}`);
    else ctx.logger?.info?.(`[codex-acp] ${message}`);
  });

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
