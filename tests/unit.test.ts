import { describe, expect, it } from 'vitest';
import { buildSanitizedEnv, redactSensitiveText } from '../src/runtime/redact.js';
import { parseCatalogFromSessionSetup } from '../src/session/catalog.js';

describe('redact & sanitized env', () => {
  it('redacts tokens and API keys from logs', () => {
    const raw = 'Authorization: Bearer abcdef123456 sk-proj-1234567890abcdef CODEX_API_KEY=secret123';
    const out = redactSensitiveText(raw);
    expect(out).not.toContain('abcdef123456');
    expect(out).not.toContain('sk-proj-1234567890abcdef');
    expect(out).not.toContain('secret123');
    expect(out).toContain('[REDACTED]');
  });

  it('builds minimal env with CODEX_PATH, INITIAL_AGENT_MODE, and NO_BROWSER', () => {
    const env = buildSanitizedEnv({
      codexPath: '/opt/homebrew/bin/codex',
      initialAgentMode: 'read-only',
      baseEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/tester',
        OPENAI_API_KEY: 'sk-should-not-leak',
        CODEX_API_KEY: 'sk-should-not-leak-2',
      },
    });
    expect(env.CODEX_PATH).toBe('/opt/homebrew/bin/codex');
    expect(env.INITIAL_AGENT_MODE).toBe('read-only');
    expect(env.NO_BROWSER).toBe('1');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
  });
});

describe('catalog parsing', () => {
  it('parses models and reasoning efforts from ACP configOptions', () => {
    const catalog = parseCatalogFromSessionSetup({
      configOptions: [
        {
          id: 'model',
          category: 'model',
          options: [{ value: 'gpt-6.1-codex', name: 'GPT-6.1 Codex' }],
        },
        {
          id: 'reasoning_effort',
          category: 'thought_level',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
          ],
        },
      ],
    });
    expect(catalog.models.map((m) => m.id)).toEqual(['gpt-6.1-codex']);
    expect(catalog.effortsByModel.get('gpt-6.1-codex')?.defaultEffort).toBe('medium');
    expect(catalog.effortsByModel.get('gpt-6.1-codex')?.efforts.map((e) => e.id)).toEqual(['low', 'medium']);
  });
});
