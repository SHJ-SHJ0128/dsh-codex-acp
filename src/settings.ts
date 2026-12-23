import Schema from '@deepseek-ai/schemastery';

export type InitialAgentMode = 'read-only' | 'workspace-write';

export interface CodexAcpPluginConfig {
  codexPath: string;
  codexAcpPath: string;
  extraArgs: string[];
  handshakeTimeoutMs: number;
  requestTimeoutMs: number;
  promptTimeoutMs: number;
  cancelGraceMs: number;
  initialAgentMode: InitialAgentMode;
  enableDiagnosticsLog: boolean;
}

export const DEFAULT_CONFIG: CodexAcpPluginConfig = {
  codexPath: '/opt/homebrew/bin/codex',
  codexAcpPath: '/opt/homebrew/bin/codex-acp',
  extraArgs: [],
  handshakeTimeoutMs: 30_000,
  requestTimeoutMs: 30_000,
  promptTimeoutMs: 300_000,
  cancelGraceMs: 10_000,
  initialAgentMode: 'read-only',
  enableDiagnosticsLog: false,
};

export const Config = Schema.object({
  codexPath: Schema.string()
    .default(DEFAULT_CONFIG.codexPath)
    .description('Absolute path to local Codex CLI executable (passed as CODEX_PATH to codex-acp).'),
  codexAcpPath: Schema.string()
    .default(DEFAULT_CONFIG.codexAcpPath)
    .description('Absolute path to @agentclientprotocol/codex-acp executable.'),
  extraArgs: Schema.array(Schema.string())
    .default([])
    .description('Extra CLI arguments passed to codex-acp.'),
  handshakeTimeoutMs: Schema.natural()
    .min(1000)
    .default(DEFAULT_CONFIG.handshakeTimeoutMs)
    .description('ACP initialize / session setup timeout in ms.'),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .default(DEFAULT_CONFIG.requestTimeoutMs)
    .description('Per-request ACP RPC timeout in ms.'),
  promptTimeoutMs: Schema.natural()
    .min(5000)
    .default(DEFAULT_CONFIG.promptTimeoutMs)
    .description('Turn execution inactivity timeout in ms.'),
  cancelGraceMs: Schema.natural()
    .max(60_000)
    .default(DEFAULT_CONFIG.cancelGraceMs)
    .description('Grace period in ms to wait after session/cancel or stdin EOF before SIGTERM/SIGKILL.'),
  initialAgentMode: Schema.union(['read-only', 'workspace-write'])
    .default(DEFAULT_CONFIG.initialAgentMode)
    .description('Initial Codex ACP mode (defaults to read-only; never defaults to full-access).'),
  enableDiagnosticsLog: Schema.boolean()
    .default(DEFAULT_CONFIG.enableDiagnosticsLog)
    .description('Enable redacted diagnostic logging (off by default).'),
});

export function normalizeConfig(raw: Partial<CodexAcpPluginConfig> = {}): CodexAcpPluginConfig {
  return {
    codexPath: typeof raw.codexPath === 'string' && raw.codexPath.trim() ? raw.codexPath.trim() : DEFAULT_CONFIG.codexPath,
    codexAcpPath: typeof raw.codexAcpPath === 'string' && raw.codexAcpPath.trim() ? raw.codexAcpPath.trim() : DEFAULT_CONFIG.codexAcpPath,
    extraArgs: Array.isArray(raw.extraArgs) ? raw.extraArgs.filter((v): v is string => typeof v === 'string') : [],
    handshakeTimeoutMs: typeof raw.handshakeTimeoutMs === 'number' && raw.handshakeTimeoutMs >= 1000 ? raw.handshakeTimeoutMs : DEFAULT_CONFIG.handshakeTimeoutMs,
    requestTimeoutMs: typeof raw.requestTimeoutMs === 'number' && raw.requestTimeoutMs >= 1000 ? raw.requestTimeoutMs : DEFAULT_CONFIG.requestTimeoutMs,
    promptTimeoutMs: typeof raw.promptTimeoutMs === 'number' && raw.promptTimeoutMs >= 5000 ? raw.promptTimeoutMs : DEFAULT_CONFIG.promptTimeoutMs,
    cancelGraceMs: typeof raw.cancelGraceMs === 'number' && raw.cancelGraceMs >= 0 && raw.cancelGraceMs <= 60_000 ? raw.cancelGraceMs : DEFAULT_CONFIG.cancelGraceMs,
    initialAgentMode: raw.initialAgentMode === 'workspace-write' ? 'workspace-write' : 'read-only',
    enableDiagnosticsLog: raw.enableDiagnosticsLog === true,
  };
}
