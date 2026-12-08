/**
 * Environment disclosure written next to every result (env.json): what machine, what software, what
 * commit. A number without this is not published.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem, version as osVersion } from 'node:os';

function tryRun(cmd: string, args: string[]): string | null {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
  } catch {
    return null;
  }
}

export interface BenchEnv {
  date: string;
  commit: string | null;
  dirty: boolean | null;
  cpu: string;
  cores: number;
  ram_gb: number;
  /** process.platform: 'linux', 'darwin', 'win32'. Only 'linux' runs are published. */
  platform: string;
  os: string;
  kernel: string;
  arch: string;
  node: string;
  runner: string;
  region: string | null;
  postgres: string | null;
  postgres_settings: Record<string, string> | null;
  command: string;
}

export async function benchEnv(o: { pgVersion?: string | null; pgSettings?: Record<string, string> | null } = {}): Promise<BenchEnv> {
  let osName = `${platform()} ${osVersion()}`;
  try {
    const rel = readFileSync('/etc/os-release', 'utf8');
    const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(rel);
    if (m) osName = m[1];
  } catch {
    /* not Linux */
  }
  const status = tryRun('git', ['status', '--porcelain', '--untracked-files=no']);
  return {
    date: new Date().toISOString(),
    commit: process.env.GITHUB_SHA ?? tryRun('git', ['rev-parse', 'HEAD']),
    dirty: status === null ? null : status.length > 0,
    cpu: cpus()[0]?.model?.trim() ?? 'unknown',
    cores: cpus().length,
    ram_gb: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
    platform: platform(),
    os: osName,
    kernel: release(),
    arch: arch(),
    node: process.version,
    runner: process.env.GITHUB_ACTIONS ? `GitHub Actions (${process.env.RUNNER_OS ?? '?'} ${process.env.ImageOS ?? ''}, run ${process.env.GITHUB_RUN_ID ?? '?'})`.replace(/\s+/g, ' ') : 'local machine',
    region: process.env.BENCH_REGION ?? null,
    postgres: o.pgVersion ?? null,
    postgres_settings: o.pgSettings ?? null,
    command: process.argv.slice(1).join(' '),
  };
}
