import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MIN_CODEX_VERSION = '0.166.0';

export interface BinaryProbeResult {
  configuredPath: string;
  realPath: string;
  version: string | null;
  rawVersionOutput: string;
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

export async function probeExecutable(configuredPath: string, label: string): Promise<BinaryProbeResult> {
  if (!isAbsolute(configuredPath)) {
    throw new Error(`${label} must be an absolute path (got: ${configuredPath})`);
  }
  if (!existsSync(configuredPath)) {
    throw new Error(`${label} does not exist at path: ${configuredPath}`);
  }
  const realPath = realpathSync(configuredPath);
  const { stdout, stderr } = await execFileAsync(realPath, ['--version'], {
    timeout: 5000,
    env: {
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
    },
  });
  const rawVersionOutput = `${stdout}\n${stderr}`.trim();
  const parsed = parseSemver(rawVersionOutput);
  return {
    configuredPath,
    realPath,
    version: parsed ? parsed.join('.') : null,
    rawVersionOutput,
  };
}

export async function probeCodexBinary(codexPath: string): Promise<BinaryProbeResult> {
  const result = await probeExecutable(codexPath, 'codexPath');
  if (!result.version) {
    throw new Error(`Unable to parse Codex CLI version from "${codexPath}": ${result.rawVersionOutput}`);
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
