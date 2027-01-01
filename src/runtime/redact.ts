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
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED_KEY]')
    .replace(/\b(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, '[REDACTED_JWT]')
    .replace(/(\bx-api-key\s*[:=]\s*)(["'])(?:\\.|(?!\2).)*\2/gi, '$1$2[REDACTED]$2')
    .replace(/(\bx-api-key\s*[:=]\s*)[^\s,"';}]+/gi, '$1[REDACTED]')
    .replace(/(\b(?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(
      /([?&](?:access_token|refresh_token|id_token|api_key|apikey|token|password|passwd|secret)=)[^&#\s]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /("(?:access_token|refresh_token|id_token|api_key|apiKey|token|authorization|secret|password|passwd|x-api-key|cookie|set-cookie)"\s*:\s*")[^"]*"/gi,
      '$1[REDACTED]"',
    )
    .replace(
      /(^|[\s,{])((?:access_token|refresh_token|id_token|api_key|apiKey|token|password|passwd|secret)\s*[:=]\s*)(["'])(?:\\.|(?!\3).)*\3/gi,
      '$1$2$3[REDACTED]$3',
    )
    .replace(
      /(^|[\s,{])((?:access_token|refresh_token|id_token|api_key|apiKey|token|password|passwd|secret)\s*[:=]\s*)([^\s,"'}\]]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/((?:CODEX_API_KEY|OPENAI_API_KEY|DEEPSEEK_API_KEY|AUTHORIZATION)=)[^\s]+/gi, '$1[REDACTED]');
}

export function sanitizeErrorMessage(err: unknown, maxLength = 500): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactSensitiveText(raw);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}...(truncated)` : redacted;
}

export function redactHomePath(input: string): string {
  return input
    .replace(/\/Users\/[^/\s"')\]]+/g, '~')
    .replace(/\/home\/[^/\s"')\]]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"')\]]+/g, '~');
}

export function redactEmails(input: string): string {
  return input.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]');
}

export function redactForDiagnostics(input: string): string {
  return redactHomePath(redactEmails(redactSensitiveText(input)));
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
