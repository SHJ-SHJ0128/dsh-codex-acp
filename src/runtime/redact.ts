import { delimiter } from 'node:path';

export const DEFAULT_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter);

const SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TERM',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
] as const;

export function redactSensitiveText(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1[REDACTED]')
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, '[REDACTED_KEY]')
    .replace(/("(?:access_token|refresh_token|id_token|api_key|apiKey|token|authorization|secret)"\s*:\s*")[^"]*"/gi, '$1[REDACTED]"')
    .replace(/((?:CODEX_API_KEY|OPENAI_API_KEY|DEEPSEEK_API_KEY|AUTHORIZATION)=)[^\s]+/gi, '$1[REDACTED]');
}

export function buildSanitizedEnv(options: {
  codexPath: string;
  initialAgentMode: 'read-only' | 'workspace-write';
  baseEnv?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const source = options.baseEnv ?? process.env;
  const env: Record<string, string> = {};

  for (const key of SAFE_ENV_KEYS) {
    const val = source[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }

  // Ensure Homebrew and /usr/local/bin are reachable when DSH Desktop launches with minimal GUI PATH.
  const currentPath = env.PATH ?? DEFAULT_PATH;
  const parts = currentPath.split(delimiter).filter((entry) => entry.length > 0);
  for (const dir of ['/usr/local/bin', '/opt/homebrew/bin']) {
    if (!parts.includes(dir)) {
      parts.unshift(dir);
    }
  }
  env.PATH = parts.join(delimiter);

  env.CODEX_PATH = options.codexPath;
  env.INITIAL_AGENT_MODE = options.initialAgentMode;
  env.NO_BROWSER = '1';

  return env;
}
