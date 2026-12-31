import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MIN_CODEX_VERSION = '0.166.0';
export const DEFAULT_CODEX_PATH = '/opt/homebrew/bin/codex';
export const DEFAULT_CODEX_ACP_PATH = '/opt/homebrew/bin/codex-acp';

export interface BinaryProbeResult {
  configuredPath: string;
  realPath: string;
  version: string | null;
  rawVersionOutput: string;
}

export interface ProbeExecutableOptions {
  fallbackBinaryName?: string;
  defaultPath?: string;
  pathEnv?: string;
  bundledPackage?: string;
  bundledBinName?: string;
  bundledThroughPackage?: string;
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

export function resolveExecutablePath(
  configuredPath: string,
  label: string,
  options?: ProbeExecutableOptions,
): string {
  if (!isAbsolute(configuredPath)) {
    throw new Error(`${label} must be an absolute path (got: ${configuredPath})`);
  }
  if (existsSync(configuredPath)) {
    return configuredPath;
  }

  const fallbackBinaryName = options?.fallbackBinaryName;
  const isDefaultPath = options?.defaultPath !== undefined && configuredPath === options.defaultPath;
  if (fallbackBinaryName && isDefaultPath) {
    const found = findExecutableInPath(fallbackBinaryName, options?.pathEnv);
    if (found) {
      return found;
    }
    if (options?.bundledPackage) {
      const bundled = resolveBundledBinaryPath(
        options.bundledPackage,
        options.bundledBinName ?? fallbackBinaryName,
        options.bundledThroughPackage,
      );
      if (bundled) {
        return bundled;
      }
    }
    throw new Error(
      `${label} does not exist at default path "${configuredPath}", and "${fallbackBinaryName}" was not found in PATH`,
    );
  }

  throw new Error(`${label} does not exist at path: ${configuredPath}`);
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

export async function probeExecutable(
  configuredPath: string,
  label: string,
  options?: ProbeExecutableOptions,
): Promise<BinaryProbeResult> {
  const resolvedPath = resolveExecutablePath(configuredPath, label, options);
  const realPath = realpathSync(resolvedPath);
  const effectivePath = options?.pathEnv ?? process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
  const isNodeScript = /\.(?:m|c)?js$/i.test(realPath);
  const env = buildProbeEnv({ pathEnv: effectivePath, isNodeScript });
  const { stdout, stderr } = await execFileAsync(
    isNodeScript ? process.execPath : realPath,
    isNodeScript ? [realPath, '--version'] : ['--version'],
    {
      timeout: 5000,
      env,
    },
  );
  const rawVersionOutput = `${stdout}\n${stderr}`.trim();
  const parsed = parseSemver(stdout) ?? parseSemver(stderr);
  return {
    configuredPath,
    realPath,
    version: parsed ? parsed.join('.') : null,
    rawVersionOutput,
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
    const detail = result.rawVersionOutput || '(empty output)';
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
