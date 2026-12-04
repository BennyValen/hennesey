/**
 * hennesey.config.yaml: one file that works unchanged in local and cloud mode.
 * Switching modes is one setting: HENNESEY_URL (or control_plane.url).
 * Values may reference environment variables: ${NAME} or ${NAME:-default}.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import {
  isMergePolicy,
  LEASE_DEFAULTS,
  normalizePolicy,
  parseDuration,
  PROVIDERS,
  ValidationError,
  type MergePolicy,
  type PolicyConfig,
  type ProviderName,
  type UserConfig,
} from '@hennesey/core';

export const CONFIG_FILENAME = 'hennesey.config.yaml';
export const DEFAULT_LOCAL_URL = 'http://127.0.0.1:7070';
export const DEFAULT_LOCAL_API_KEY = 'hk_local_dev_key_not_secret';

export interface HenneseyConfig {
  /** Absolute path of the file this was loaded from (null = defaults only). */
  source: string | null;
  control_plane: { url: string; api_key: string };
  sandbox: { provider: ProviderName; workspace_path: string | null; template: string | null };
  providers: Record<string, Record<string, unknown>>;
  failover: { providers: ProviderName[]; health_check_interval_ms: number; failures_before_failover: number };
  lease: { ttl_ms: number; heartbeat_interval_ms: number; transfer_grace_period_ms: number };
  workspaces: Record<string, { merge_policy: MergePolicy }>;
  policies: PolicyConfig[];
  users: Record<string, UserConfig>;
  notifications: { webhook_url: string | null };
  snapshots: { retain: number; max_age_ms: number };
  dev: { host: string; port: number; data_dir: string };
  realtime: { url: string; key: string } | null;
}

/** Replace ${NAME} and ${NAME:-default} with environment values. */
export function interpolate(input: string, env: Record<string, string | undefined> = process.env): string {
  return input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, def?: string) => {
    const v = env[name];
    return v !== undefined && v !== '' ? v : (def ?? '');
  });
}

function deepInterpolate(v: unknown, env: Record<string, string | undefined>): unknown {
  if (typeof v === 'string') return interpolate(v, env);
  if (Array.isArray(v)) return v.map((x) => deepInterpolate(x, env));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepInterpolate(x, env)]));
  return v;
}

export function findConfigFile(start = process.cwd()): string | null {
  let dir = resolve(start);
  for (;;) {
    const p = join(dir, CONFIG_FILENAME);
    if (existsSync(p)) return p;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

type Raw = Record<string, any>;  

export function resolveConfig(raw: Raw = {}, env: Record<string, string | undefined> = process.env, source: string | null = null): HenneseyConfig {
  const r = deepInterpolate(raw ?? {}, env) as Raw;
  const provider = (r.sandbox?.provider ?? 'local') as ProviderName;
  if (!PROVIDERS.includes(provider)) throw new ValidationError(`sandbox.provider must be one of ${PROVIDERS.join(', ')} (got "${provider}")`);
  const lease = r.lease ?? {};
  const workspaces: HenneseyConfig['workspaces'] = {};
  for (const [id, w] of Object.entries((r.workspaces ?? {}) as Raw)) {
    const mp = (w as Raw)?.merge_policy ?? 'block-and-notify';
    if (!isMergePolicy(mp)) throw new ValidationError(`workspaces.${id}.merge_policy "${mp}" is not valid`);
    workspaces[id] = { merge_policy: mp };
  }
  const failoverProviders = ((r.failover?.providers ?? []) as string[]).filter(Boolean) as ProviderName[];
  for (const p of failoverProviders) if (!PROVIDERS.includes(p)) throw new ValidationError(`failover.providers: unknown provider "${p}"`);
  const realtimeUrl = r.realtime?.url ?? '';
  return {
    source,
    control_plane: {
      url: env.HENNESEY_URL || r.control_plane?.url || DEFAULT_LOCAL_URL,
      api_key: env.HENNESEY_API_KEY || r.control_plane?.api_key || DEFAULT_LOCAL_API_KEY,
    },
    sandbox: { provider, workspace_path: r.sandbox?.workspace_path || null, template: r.sandbox?.template || null },
    providers: (r.providers ?? {}) as Record<string, Record<string, unknown>>,
    failover: {
      providers: failoverProviders,
      health_check_interval_ms: parseDuration(r.failover?.health_check_interval, 5_000),
      failures_before_failover: Number(r.failover?.failures_before_failover ?? 2),
    },
    lease: {
      ttl_ms: parseDuration(lease.ttl, LEASE_DEFAULTS.ttl_ms),
      heartbeat_interval_ms: parseDuration(lease.heartbeat_interval, LEASE_DEFAULTS.heartbeat_interval_ms),
      transfer_grace_period_ms: parseDuration(lease.transfer_grace_period, LEASE_DEFAULTS.transfer_grace_period_ms),
    },
    workspaces,
    policies: (r.policies ?? []) as PolicyConfig[],
    users: (r.users ?? {}) as Record<string, UserConfig>,
    notifications: { webhook_url: r.notifications?.webhook_url || null },
    snapshots: { retain: Number(r.snapshots?.retain ?? 5), max_age_ms: parseDuration(r.snapshots?.max_age, 7 * 86_400_000) },
    dev: {
      host: r.dev?.host ?? '127.0.0.1',
      port: Number(r.dev?.port ?? 7070),
      data_dir: resolve(source ? dirname(source) : process.cwd(), r.dev?.data_dir ?? '.hennesey/dev'),
    },
    realtime: realtimeUrl && r.realtime?.key ? { url: realtimeUrl, key: r.realtime.key } : null,
  };
}

/** Load hennesey.config.yaml (explicit path, or search upward from cwd). Missing file = defaults. */
export function loadConfig(path?: string, env: Record<string, string | undefined> = process.env): HenneseyConfig {
  const file = path ? resolve(path) : findConfigFile();
  if (!file) return resolveConfig({}, env, null);
  if (!existsSync(file)) throw new ValidationError(`Config file not found: ${file}`);
  let raw: Raw;
  try {
    raw = (parse(readFileSync(file, 'utf8')) ?? {}) as Raw;
  } catch (e) {
    throw new ValidationError(`${file} is not valid YAML: ${(e as Error).message}`);
  }
  return resolveConfig(raw, env, file);
}

/** Plain-English problems with a config (used by `hennesey doctor`). Empty array = fine. */
export function configProblems(c: HenneseyConfig): string[] {
  const out: string[] = [];
  try {
    new URL(c.control_plane.url);
  } catch {
    out.push(`control_plane.url "${c.control_plane.url}" is not a valid URL.`);
  }
  if (!c.control_plane.api_key) out.push('No API key: set HENNESEY_API_KEY or control_plane.api_key.');
  if (c.lease.heartbeat_interval_ms >= c.lease.ttl_ms) out.push('lease.heartbeat_interval must be shorter than lease.ttl, or leases expire between heartbeats.');
  if (c.sandbox.provider === 'e2b' && !(c.providers.e2b?.api_key || process.env.E2B_API_KEY)) out.push('Provider e2b selected but no E2B API key (set E2B_API_KEY).');
  if (c.sandbox.provider === 'fly' && !(c.providers.fly?.token || process.env.SPRITES_TOKEN)) out.push('Provider fly selected but no Sprites token (set SPRITES_TOKEN).');
  if (c.sandbox.provider === 'daytona') out.push('The daytona adapter is a stub and cannot run sandboxes yet.');
  for (const p of c.policies) {
    try {
      // Quorum reachability is checked by the control plane, which also knows the approver tokens.
      normalizePolicy(p);
    } catch (e) {
      out.push((e as Error).message);
    }
  }
  return out;
}

export function defaultWorkspacePath(provider: ProviderName): string {
  if (provider === 'e2b') return '/home/user/workspace';
  if (provider === 'fly') return '/home/sprite/workspace';
  if (provider === 'daytona') return '/home/daytona/workspace';
  return '/workspace';
}
