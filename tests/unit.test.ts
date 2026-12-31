import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildProbeEnv,
  findExecutableInPath,
  probeCodexBinary,
  probeExecutable,
  resolveBundledBinaryPath,
  resolveExecutablePath,
} from '../src/runtime/binary-probe.js';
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
    });
    expect(codexResult.realPath).toBe(realpathSync(fakeCodex));
    expect(codexResult.version).toBe('0.166.0');

    const acpResult = await probeExecutable(missingDefaultAcp, 'codexAcpPath', {
      defaultPath: missingDefaultAcp,
      fallbackBinaryName: 'codex-acp',
      pathEnv: binDir,
    });
    expect(acpResult.realPath).toBe(realpathSync(fakeAcp));
    expect(acpResult.version).toBe('2.17.0');
  });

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

    const result = await probeCodexBinary(filePath, { defaultPath: filePath, pathEnv: binDir });
    expect(result.version).toBe('0.169.0');
  });
});
