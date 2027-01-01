import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_PATH, redactSensitiveText, sanitizeErrorMessage } from './redact.js';

const execFileAsync = promisify(execFile);

export const MIN_CODEX_VERSION = '0.166.0';
export const DEFAULT_CODEX_PATH = '/opt/homebrew/bin/codex';
export const DEFAULT_CODEX_ACP_PATH = '/opt/homebrew/bin/codex-acp';
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const MAX_DIAG_OUTPUT_CHARS = 300;

export interface BinaryProbeResult {
  configuredPath: string;
  realPath: string;
  version: string | null;
  rawVersionOutput: string;
  source?: BinarySource;
}

export type BinarySource = 'custom' | 'default' | 'path' | 'bundled';

export interface ProbeExecutableOptions {
  fallbackBinaryName?: string;
  defaultPath?: string;
  pathEnv?: string;
  bundledPackage?: string;
  bundledBinName?: string;
  bundledThroughPackage?: string;
  timeoutMs?: number;
  isElectron?: boolean;
  execPath?: string;
}

export interface LaunchSpecOptions {
  isElectron?: boolean;
  execPath?: string;
}

export interface LaunchSpec {
  command: string;
  args: string[];
  isNodeScript: boolean;
  usedElectronRunAsNode: boolean;
  envPatch: Record<string, string>;
}

export interface ProcessTreeEvidence {
  acpPid: number;
  childPids: number[];
  processes: Array<{
    pid: number;
    ppid: number;
    command: string;
    executablePath?: string;
  }>;
}

export function parseSemver(text: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutableInPath(binaryName: string, pathEnv: string = process.env.PATH ?? ''): string | null {
  if (!binaryName.trim()) return null;
  const dirs = pathEnv.split(delimiter).filter((dir) => dir.trim().length > 0);
  for (const dir of dirs) {
    const candidate = resolve(dir, binaryName);
    if (isAbsolute(candidate) && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveBundledBinaryPath(
  packageName: string,
  binName?: string,
  throughPackage?: string,
): string | null {
  try {
    let req = createRequire(import.meta.url);
    if (throughPackage) {
      const parentPkgJson = req.resolve(`${throughPackage}/package.json`);
      req = createRequire(parentPkgJson);
    }
    const pkgJsonPath = req.resolve(`${packageName}/package.json`);
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const rel =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin && typeof pkg.bin === 'object'
          ? (binName ? pkg.bin[binName] : Object.values(pkg.bin)[0])
          : undefined;
    if (!rel) return null;
    const candidate = resolve(dirname(pkgJsonPath), rel);
    return isAbsolute(candidate) && isExecutableFile(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function resolveExecutableWithSource(
  configuredPath: string,
  label: string,
  options?: ProbeExecutableOptions,
): { path: string; source: BinarySource } {
  if (!isAbsolute(configuredPath)) {
    throw new Error(`${label} must be an absolute path (got: ${configuredPath})`);
  }
  const isDefaultPath = options?.defaultPath !== undefined && configuredPath === options.defaultPath;
  if (existsSync(configuredPath)) {
    let stat;
    try {
      stat = statSync(configuredPath);
    } catch {
      throw new Error(`${label} cannot be accessed at path: ${configuredPath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`${label} path is not a regular file: ${configuredPath}`);
    }
    try {
      accessSync(configuredPath, constants.X_OK);
    } catch {
      throw new Error(`${label} is not executable: ${configuredPath}`);
    }
    return { path: configuredPath, source: isDefaultPath ? 'default' : 'custom' };
  }

  const fallbackBinaryName = options?.fallbackBinaryName;
  if (fallbackBinaryName && isDefaultPath) {
    const found = findExecutableInPath(fallbackBinaryName, options?.pathEnv);
    if (found) {
      return { path: found, source: 'path' };
    }
    if (options?.bundledPackage) {
      const bundled = resolveBundledBinaryPath(
        options.bundledPackage,
        options.bundledBinName ?? fallbackBinaryName,
        options.bundledThroughPackage,
      );
      if (bundled) {
        return { path: bundled, source: 'bundled' };
      }
    }
    throw new Error(
      `${label} does not exist at default path "${configuredPath}", and "${fallbackBinaryName}" was not found in PATH`,
    );
  }

  throw new Error(`${label} does not exist at path: ${configuredPath}`);
}

export function resolveExecutablePath(
  configuredPath: string,
  label: string,
  options?: ProbeExecutableOptions,
): string {
  return resolveExecutableWithSource(configuredPath, label, options).path;
}

export function resolveLaunchSpec(
  executablePath: string,
  args: string[] = [],
  options?: LaunchSpecOptions,
): LaunchSpec {
  const isNodeScript = /\.(?:m|c)?js$/i.test(executablePath);
  const isElectron = options?.isElectron ?? Boolean(process.versions.electron);
  if (isNodeScript) {
    const usedElectronRunAsNode = isElectron;
    return {
      command: options?.execPath ?? process.execPath,
      args: [executablePath, ...args],
      isNodeScript: true,
      usedElectronRunAsNode,
      envPatch: usedElectronRunAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    };
  }
  return {
    command: executablePath,
    args: [...args],
    isNodeScript: false,
    usedElectronRunAsNode: false,
    envPatch: {},
  };
}

export function buildProbeEnv(options: {
  pathEnv: string;
  homeEnv?: string;
  isNodeScript: boolean;
  isElectron?: boolean;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: options.pathEnv,
    HOME: options.homeEnv ?? process.env.HOME ?? '/tmp',
  };
  if (options.isNodeScript && (options.isElectron ?? Boolean(process.versions.electron))) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return env;
}

function formatDiagOutput(raw: unknown): string {
  if (typeof raw !== 'string') return '(empty output)';
  const trimmed = raw.trim();
  if (!trimmed) return '(empty output)';
  const redacted = redactSensitiveText(trimmed);
  return redacted.length > MAX_DIAG_OUTPUT_CHARS
    ? `${redacted.slice(0, MAX_DIAG_OUTPUT_CHARS)}...(truncated)`
    : redacted;
}

export async function probeExecutable(
  configuredPath: string,
  label: string,
  options?: ProbeExecutableOptions,
): Promise<BinaryProbeResult> {
  const { path: resolvedPath, source } = resolveExecutableWithSource(configuredPath, label, options);
  const realPath = realpathSync(resolvedPath);
  const effectivePath = options?.pathEnv ?? process.env.PATH ?? DEFAULT_PATH;
  const launchSpec = resolveLaunchSpec(realPath, ['--version'], {
    isElectron: options?.isElectron,
    execPath: options?.execPath,
  });
  const env = buildProbeEnv({
    pathEnv: effectivePath,
    isNodeScript: launchSpec.isNodeScript,
    isElectron: launchSpec.usedElectronRunAsNode,
  });
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let stdout = '';
  let stderr = '';
  try {
    const res = await execFileAsync(launchSpec.command, launchSpec.args, {
      timeout: timeoutMs,
      env,
    });
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      signal?: NodeJS.Signals | null;
      killed?: boolean;
      stdout?: unknown;
      stderr?: unknown;
    };
    const code = e?.code !== undefined ? String(e.code) : 'null';
    const signal = e?.signal ?? 'null';
    const killed = Boolean(e?.killed);
    const outText = formatDiagOutput(e?.stdout);
    const errText = formatDiagOutput(e?.stderr);
    const reason = killed ? `timed out after ${timeoutMs}ms` : sanitizeErrorMessage(e?.message ?? err, MAX_DIAG_OUTPUT_CHARS);
    throw new Error(
      `Failed to probe ${label} "${realPath}" ` +
        `(isNodeScript=${launchSpec.isNodeScript}, usedElectronRunAsNode=${launchSpec.usedElectronRunAsNode}, ` +
        `code=${code}, signal=${signal}, killed=${killed}): ${reason}; ` +
        `stdout=${outText}; stderr=${errText}`,
      { cause: err },
    );
  }
  const rawVersionOutput = `${stdout}\n${stderr}`.trim();
  const parsed = parseSemver(stdout) ?? parseSemver(stderr);
  return {
    configuredPath,
    realPath,
    version: parsed ? parsed.join('.') : null,
    rawVersionOutput,
    source,
  };
}

export async function probeCodexBinary(
  codexPath: string,
  options?: ProbeExecutableOptions,
): Promise<BinaryProbeResult> {
  const result = await probeExecutable(codexPath, 'codexPath', {
    fallbackBinaryName: 'codex',
    defaultPath: DEFAULT_CODEX_PATH,
    ...options,
  });
  if (!result.version) {
    const detail = result.rawVersionOutput
      ? sanitizeErrorMessage(result.rawVersionOutput, MAX_DIAG_OUTPUT_CHARS)
      : '(empty output)';
    throw new Error(`Unable to parse Codex CLI version from "${codexPath}": ${detail}`);
  }
  const parsed = parseSemver(result.version)!;
  const min = parseSemver(MIN_CODEX_VERSION)!;
  if (compareSemver(parsed, min) < 0) {
    throw new Error(`Codex CLI version ${result.version} is below minimum required ${MIN_CODEX_VERSION}`);
  }
  return result;
}

export async function collectProcessTreeEvidence(acpPid: number): Promise<ProcessTreeEvidence> {
  const childPids: number[] = [];
  try {
    const { stdout } = await execFileAsync('pgrep', ['-P', String(acpPid)], { timeout: 3000 });
    for (const line of stdout.split(/\s+/)) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 0) childPids.push(pid);
    }
  } catch {
    // pgrep exits 1 when no children are running yet
  }

  const allPids = [acpPid, ...childPids];
  const processes: ProcessTreeEvidence['processes'] = [];

  for (const pid of allPids) {
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'pid=,ppid=,args='], { timeout: 3000 });
      const trimmed = stdout.trim();
      if (!trimmed) continue;
      const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(trimmed);
      if (!match) continue;
      let executablePath: string | undefined;
      try {
        const { stdout: lsofOut } = await execFileAsync('lsof', ['-p', String(pid), '-Fn', '-d', 'txt'], { timeout: 3000 });
        const firstPath = lsofOut.split('\n').find((l) => l.startsWith('n/'));
        if (firstPath) executablePath = firstPath.slice(1);
      } catch {
        // lsof may not be permitted or process exited
      }
      processes.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        command: match[3],
        ...(executablePath ? { executablePath } : {}),
      });
    } catch {
      // process exited
    }
  }

  return { acpPid, childPids, processes };
}
