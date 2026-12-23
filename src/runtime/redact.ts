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

  // Ensure Homebrew bin is reachable when DSH Desktop launches with minimal GUI PATH.
  const currentPath = env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  if (!currentPath.split(':').includes('/opt/homebrew/bin')) {
    env.PATH = `/opt/homebrew/bin:${currentPath}`;
  }

  env.CODEX_PATH = options.codexPath;
  env.INITIAL_AGENT_MODE = options.initialAgentMode;
  env.NO_BROWSER = '1';

  return env;
}
