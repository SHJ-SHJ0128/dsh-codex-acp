import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildProbeEnv,
  findExecutableInPath,
  probeCodexBinary,
  probeExecutable,
  resolveBundledBinaryPath,
  resolveExecutablePath,
  resolveLaunchSpec,
} from '../src/runtime/binary-probe.js';
import { buildSanitizedEnv, DEFAULT_PATH, redactSensitiveText, sanitizeErrorMessage } from '../src/runtime/redact.js';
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

  it('redacts extended credential formats with low false positives', () => {
    const ghToken = 'ghp_1234567890abcdef1234567890abcdef1234';
    const awsKey = 'AKIAIOSFODNN7EXAMPLE';
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const raw = [
      'x-api-key: xkey-secret-value-99',
      'x-api-key=xkey-eq-secret-100',
      'Cookie: session_id=supersecret; theme=dark',
      'password=my-db-pass',
      'secret="foo bar baz"',
      "token='a b c'",
      'https://example.test/api?token=urltok123&api_key=urlkey456&page=2',
      'token: unquoted-secret-789',
      `gh=${ghToken}`,
      `aws=${awsKey}`,
      `jwt=${jwt}`,
      // Low false-positive prose/fields
      'max_tokens: 4096, tokens: 120, tokenizer=cl100k_base, page=2',
    ].join('\n');

    const out = redactSensitiveText(raw);
    expect(out).not.toContain('xkey-secret-value-99');
    expect(out).not.toContain('xkey-eq-secret-100');
    expect(out).not.toContain('supersecret');
    expect(out).not.toContain('my-db-pass');
    expect(out).not.toContain('foo bar baz');
    expect(out).not.toContain('a b c');
    expect(out).toContain('secret="[REDACTED]"');
    expect(out).toContain("token='[REDACTED]'");
    expect(out).not.toContain('urltok123');
    expect(out).not.toContain('urlkey456');
    expect(out).not.toContain('unquoted-secret-789');
    expect(out).not.toContain(ghToken);
    expect(out).not.toContain(awsKey);
    expect(out).not.toContain(jwt);
    expect(out).toContain('[REDACTED_JWT]');
    expect(out).toContain('max_tokens: 4096');
    expect(out).toContain('tokens: 120');
    expect(out).toContain('tokenizer=cl100k_base');
    expect(out).toContain('page=2');
  });

  it('redacts and truncates error messages via sanitizeErrorMessage', () => {
    const err = new Error(`Bearer super-secret-token ${'x'.repeat(200)}`);
    const sanitized = sanitizeErrorMessage(err, 60);
    expect(sanitized).not.toContain('super-secret-token');
    expect(sanitized).toContain('[REDACTED]');
    expect(sanitized.endsWith('...(truncated)')).toBe(true);
  });

  it('rejects explicit paths that are directories or non-executable files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-codex-acp-explicit-'));
    try {
      expect(() => resolveExecutablePath(dir, 'codexPath')).toThrow('not a regular file');
      const nonExec = join(dir, 'codex-noexec');
      writeFileSync(nonExec, '#!/bin/sh\necho ok\n', 'utf8');
      chmodSync(nonExec, 0o644);
      expect(() => resolveExecutablePath(nonExec, 'codexPath')).toThrow('not executable');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('uses DEFAULT_PATH for empty PATH and preserves/prepends Homebrew and /usr/local/bin', () => {
    const emptyPathEnv = buildSanitizedEnv({
      codexPath: '/opt/homebrew/bin/codex',
      initialAgentMode: 'read-only',
      baseEnv: { HOME: '/Users/tester' },
    });
    expect(emptyPathEnv.PATH).toBe(DEFAULT_PATH);
    expect(emptyPathEnv.PATH.split(delimiter)).toContain('/opt/homebrew/bin');
    expect(emptyPathEnv.PATH.split(delimiter)).toContain('/usr/local/bin');

    const customPathEnv = buildSanitizedEnv({
      codexPath: '/opt/homebrew/bin/codex',
      initialAgentMode: 'read-only',
      baseEnv: { PATH: ['/custom/bin', '/opt/homebrew/bin'].join(delimiter), HOME: '/Users/tester' },
    });
    const parts = customPathEnv.PATH.split(delimiter);
    expect(parts).toContain('/opt/homebrew/bin');
    expect(parts).toContain('/usr/local/bin');
    expect(parts).toContain('/custom/bin');
    expect(parts.filter((p) => p === '/opt/homebrew/bin')).toHaveLength(1);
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

describe('binary probe & PATH fallback', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeFakeBinary(dir: string, name: string, versionOutput: string): string {
    const filePath = join(dir, name);
    writeFileSync(filePath, `#!/bin/sh\necho "${versionOutput}"\n`, 'utf8');
    chmodSync(filePath, 0o755);
    return filePath;
  }

  it('finds executable in PATH and falls back when default path is absent', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'dsh-codex-acp-bin-'));
    tempDirs.push(binDir);
    const fakeCodex = makeFakeBinary(binDir, 'codex', 'codex-cli 0.166.0');
    const fakeAcp = makeFakeBinary(binDir, 'codex-acp', 'codex-acp 2.17.0');
    const missingDefaultCodex = join(binDir, 'missing-default-codex');
    const missingDefaultAcp = join(binDir, 'missing-default-codex-acp');

    expect(findExecutableInPath('codex', binDir)).toBe(fakeCodex);

    const codexResult = await probeCodexBinary(missingDefaultCodex, {
      defaultPath: missingDefaultCodex,
      fallbackBinaryName: 'codex',
      pathEnv: binDir,
      timeoutMs: 10_000,
    });
    expect(codexResult.realPath).toBe(realpathSync(fakeCodex));
    expect(codexResult.version).toBe('0.166.0');

    const acpResult = await probeExecutable(missingDefaultAcp, 'codexAcpPath', {
      defaultPath: missingDefaultAcp,
      fallbackBinaryName: 'codex-acp',
      pathEnv: binDir,
      timeoutMs: 10_000,
    });
    expect(acpResult.realPath).toBe(realpathSync(fakeAcp));
    expect(acpResult.version).toBe('2.17.0');
  }, 15_000);

  it('keeps explicit configured path priority and does not silently fall back on missing custom path', () => {
    const binDir = mkdtempSync(join(tmpdir(), 'dsh-codex-acp-bin-'));
    tempDirs.push(binDir);
    makeFakeBinary(binDir, 'codex', 'codex-cli 0.166.0');

    const explicitMissing = join(binDir, 'custom-nonexistent-codex');
    const defaultPath = join(binDir, 'default-codex');

    expect(() =>
      resolveExecutablePath(explicitMissing, 'codexPath', {
        defaultPath,
        fallbackBinaryName: 'codex',
        pathEnv: binDir,
      }),
    ).toThrow(`codexPath does not exist at path: ${explicitMissing}`);
  });

  it('rejects relative paths and reports missing default binary when not in PATH', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'dsh-codex-acp-empty-'));
    tempDirs.push(emptyDir);
    const missingDefault = join(emptyDir, 'missing-default');

    expect(() => resolveExecutablePath('codex', 'codexPath')).toThrow(
      'codexPath must be an absolute path (got: codex)',
    );
    expect(() =>
      resolveExecutablePath(missingDefault, 'codexPath', {
        defaultPath: missingDefault,
        fallbackBinaryName: 'codex',
        pathEnv: emptyDir,
      }),
    ).toThrow(`codexPath does not exist at default path "${missingDefault}", and "codex" was not found in PATH`);
  });

  it('falls back to bundled @agentclientprotocol/codex-acp and its @openai/codex when absent from PATH', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'dsh-codex-acp-bundled-'));
    tempDirs.push(emptyDir);
    const missingDefaultAcp = join(emptyDir, 'missing-default-codex-acp');
    const missingDefaultCodex = join(emptyDir, 'missing-default-codex');

    const bundledAcp = resolveBundledBinaryPath('@agentclientprotocol/codex-acp', 'codex-acp');
    const bundledCodex = resolveBundledBinaryPath('@openai/codex', 'codex', '@agentclientprotocol/codex-acp');
    expect(bundledAcp).toBeTruthy();
    expect(bundledCodex).toBeTruthy();

    const acpResult = await probeExecutable(missingDefaultAcp, 'codexAcpPath', {
      defaultPath: missingDefaultAcp,
      fallbackBinaryName: 'codex-acp',
      pathEnv: emptyDir,
      bundledPackage: '@agentclientprotocol/codex-acp',
      bundledBinName: 'codex-acp',
    });
    expect(acpResult.realPath).toBe(realpathSync(bundledAcp!));
    expect(acpResult.version).toBeTruthy();

    const codexResult = await probeCodexBinary(missingDefaultCodex, {
      defaultPath: missingDefaultCodex,
      fallbackBinaryName: 'codex',
      pathEnv: emptyDir,
      bundledPackage: '@openai/codex',
      bundledBinName: 'codex',
      bundledThroughPackage: '@agentclientprotocol/codex-acp',
    });
    expect(codexResult.realPath).toBe(realpathSync(bundledCodex!));
    expect(codexResult.version).toBeTruthy();
  });

  it('sets ELECTRON_RUN_AS_NODE=1 when probing node scripts under Electron', () => {
    const electronNodeEnv = buildProbeEnv({
      pathEnv: '/usr/bin:/bin',
      homeEnv: '/Users/tester',
      isNodeScript: true,
      isElectron: true,
    });
    expect(electronNodeEnv.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(electronNodeEnv.PATH).toBe('/usr/bin:/bin');
    expect(electronNodeEnv.HOME).toBe('/Users/tester');

    const plainNodeEnv = buildProbeEnv({
      pathEnv: '/usr/bin:/bin',
      homeEnv: '/Users/tester',
      isNodeScript: true,
      isElectron: false,
    });
    expect(plainNodeEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it('prefers stdout version over stderr warnings containing semver strings', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'dsh-codex-acp-stderr-'));
    tempDirs.push(binDir);
    const filePath = join(binDir, 'codex');
    writeFileSync(
      filePath,
      '#!/bin/sh\necho "WARNING: runtime 0.1.0 could not create PATH aliases" >&2\necho "codex-cli 0.169.0"\n',
      'utf8',
    );
    chmodSync(filePath, 0o755);

    const result = await probeCodexBinary(filePath, {
      defaultPath: filePath,
      pathEnv: binDir,
      timeoutMs: 10_000,
    });
    expect(result.version).toBe('0.169.0');
  }, 15_000);

  it('resolves launch specs consistently for plain Node, Electron + JS script, and Electron + native binary', () => {
    const plainNode = resolveLaunchSpec('/opt/tools/codex-acp.js', ['--stdio'], {
      isElectron: false,
      execPath: '/usr/local/bin/node',
    });
    expect(plainNode).toEqual({
      command: '/usr/local/bin/node',
      args: ['/opt/tools/codex-acp.js', '--stdio'],
      isNodeScript: true,
      usedElectronRunAsNode: false,
      envPatch: {},
    });

    const electronJs = resolveLaunchSpec('/opt/tools/codex-acp.mjs', ['--stdio'], {
      isElectron: true,
      execPath: '/Applications/DSH.app/Contents/MacOS/DSH',
    });
    expect(electronJs).toEqual({
      command: '/Applications/DSH.app/Contents/MacOS/DSH',
      args: ['/opt/tools/codex-acp.mjs', '--stdio'],
      isNodeScript: true,
      usedElectronRunAsNode: true,
      envPatch: { ELECTRON_RUN_AS_NODE: '1' },
    });

    const electronNative = resolveLaunchSpec('/opt/homebrew/bin/codex-native', ['--version'], {
      isElectron: true,
      execPath: '/Applications/DSH.app/Contents/MacOS/DSH',
    });
    expect(electronNative).toEqual({
      command: '/opt/homebrew/bin/codex-native',
      args: ['--version'],
      isNodeScript: false,
      usedElectronRunAsNode: false,
      envPatch: {},
    });
  });

  it('reports rich diagnostics when probeExecutable fails or times out', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'dsh-codex-acp-diag-'));
    tempDirs.push(binDir);

    const failingScript = join(binDir, 'fail.js');
    writeFileSync(failingScript, 'console.error("Authorization: Bearer secret-token-123"); process.exit(2);\n', 'utf8');
    chmodSync(failingScript, 0o755);

    const realFail = realpathSync(failingScript);
    let failErrMsg = '';
    try {
      await probeExecutable(failingScript, 'codexPath', {
        defaultPath: failingScript,
        pathEnv: binDir,
        isElectron: true,
        execPath: process.execPath,
        timeoutMs: 10_000,
      });
    } catch (err) {
      failErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(failErrMsg).toContain(realFail);
    expect(failErrMsg).toContain('isNodeScript=true');
    expect(failErrMsg).toContain('usedElectronRunAsNode=true');
    expect(failErrMsg).toContain('code=2');
    expect(failErrMsg).toContain('[REDACTED]');
    expect(failErrMsg).not.toContain('secret-token-123');

    const hangingScript = join(binDir, 'hang.js');
    writeFileSync(hangingScript, 'setTimeout(() => {}, 5000);\n', 'utf8');
    chmodSync(hangingScript, 0o755);

    const realHang = realpathSync(hangingScript);
    await expect(
      probeExecutable(hangingScript, 'codexPath', {
        defaultPath: hangingScript,
        pathEnv: binDir,
        isElectron: false,
        execPath: process.execPath,
        timeoutMs: 100,
      }),
    ).rejects.toThrow(
      new RegExp(
        `${realHang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*isNodeScript=true.*usedElectronRunAsNode=false.*killed=true.*\\(empty output\\)`,
      ),
    );
  }, 15_000);
});
