/**
 * `hennesey doctor`: checks config, connectivity, auth, migrations, clock and providers,
 * and says in plain English what is wrong and how to fix it.
 */
import { cleanupSandboxes, createAdapter } from '@hennesey/adapters';
import type { ProviderName } from '@hennesey/core';
import { configProblems, Hennesey, isHenneseyError, loadConfig, type HenneseyConfig } from 'hennesey';
import { bad, c, ok, warn, type Out } from '../ui.js';

/** A health call is one database query; above this, lease calls (several queries) feel slow. */
export const SLOW_CALL_MS = 500;

/** Median of 3 health calls, plus the Vercel function region if the response says (`x-vercel-id: edge::region::id`). */
async function measureLatency(url: string): Promise<{ medianMs: number; samples: number; region: string | null } | null> {
  const times: number[] = [];
  let region: string | null = null;
  for (let i = 0; i < 3; i++) {
    const t = Date.now();
    try {
      const res = await fetch(`${url.replace(/\/$/, '')}/v1/health`, { signal: AbortSignal.timeout(10_000) });
      await res.arrayBuffer();
      times.push(Date.now() - t);
      const parts = (res.headers.get('x-vercel-id') ?? '').split('::');
      if (parts.length > 2) region = parts[parts.length - 2];
    } catch {
      /* reachability is reported by the main check */
    }
  }
  if (!times.length) return null;
  times.sort((a, b) => a - b);
  return { medianMs: times[Math.floor(times.length / 2)], samples: times.length, region };
}

export interface DoctorOptions {
  config?: string;
  /** Also create and destroy a real sandbox with the configured provider. */
  deep?: boolean;
  out: Out;
}

export type DoctorCheck = { status: 'pass' | 'fail' | 'warn'; message: string; fix?: string; fix_command?: string };
/** The first `command` quoted in a fix sentence, so agents can run it. */
const commandIn = (fix?: string) => (fix ? (/`([^`]+)`/.exec(fix)?.[1] ?? undefined) : undefined);

export async function runDoctor(o: DoctorOptions): Promise<{ ok: boolean; failures: string[]; warnings: string[]; checks: DoctorCheck[] }> {
  const failures: string[] = [];
  const warnings: string[] = [];
  const checks: DoctorCheck[] = [];
  const pass = (s: string) => {
    checks.push({ status: 'pass', message: s });
    o.out(ok(s));
  };
  const fail = (s: string, fix: string) => {
    checks.push({ status: 'fail', message: s, fix, fix_command: commandIn(fix) });
    failures.push(s);
    o.out(bad(`${s}\n    ${c.dim('How to fix:')} ${fix}`));
  };
  const caution = (s: string, fix?: string) => {
    checks.push({ status: 'warn', message: s, fix, fix_command: commandIn(fix) });
    warnings.push(s);
    o.out(warn(fix ? `${s}\n    ${c.dim('Suggestion:')} ${fix}` : s));
  };

  o.out(c.bold('Hennesey doctor'));
  o.out();
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > 22 || (major === 22 && minor >= 12)) pass(`Node.js ${process.versions.node}`);
  else fail(`Node.js ${process.versions.node} is too old`, 'Install Node.js 22.12 or newer from https://nodejs.org (the LTS download).');

  let cfg: HenneseyConfig;
  try {
    cfg = loadConfig(o.config);
    if (cfg.source) pass(`Config file: ${cfg.source}`);
    else caution('No hennesey.config.yaml found; using defaults and environment variables', 'Run `hennesey init` to create one.');
  } catch (e) {
    fail(`Config file problem: ${(e as Error).message}`, 'Fix the YAML (check indentation), or delete it and run `hennesey init`.');
    return { ok: false, failures, warnings, checks };
  }
  for (const p of configProblems(cfg)) fail(`Config: ${p}`, 'Edit hennesey.config.yaml (or the matching environment variable) and run doctor again.');

  const mode = /127\.0\.0\.1|localhost/.test(cfg.control_plane.url) ? 'local' : 'cloud';
  o.out(c.dim(`  mode: ${mode}  ·  control plane: ${cfg.control_plane.url}`));

  const hn = new Hennesey({ config: o.config ?? (cfg.source ? cfg.source : false) });
  let health: Record<string, unknown> | null = null;
  const t0 = Date.now();
  try {
    const res = await fetch(`${cfg.control_plane.url.replace(/\/$/, '')}/v1/health`, { signal: AbortSignal.timeout(10_000) });
    health = (await res.json()) as Record<string, unknown>;
    const serverDate = res.headers.get('date');
    if (serverDate) {
      const skew = Math.abs(Date.parse(serverDate) - Date.now());
      if (skew > 3000) caution(`Your clock differs from the control plane's by ${Math.round(skew / 1000)}s`, 'Turn on automatic time sync in your OS settings; leases depend on time.');
    }
    pass(`Control plane reachable (${Date.now() - t0} ms)`);
  } catch (e) {
    fail(
      `Cannot reach the control plane at ${cfg.control_plane.url} (${(e as Error).message})`,
      mode === 'local'
        ? 'Start it in another terminal with `pnpm hennesey dev` (or `npx @hennesey/cli dev`), then run doctor again.'
        : 'Check HENNESEY_URL is your Vercel URL (https://...vercel.app) and that the deployment is live.',
    );
  }
  if (health) {
    const lat = await measureLatency(cfg.control_plane.url);
    if (lat) {
      const where = lat.region ? `, Vercel function region ${lat.region}` : '';
      if (lat.medianMs > SLOW_CALL_MS) {
        caution(
          `Control plane calls are slow: ${lat.medianMs} ms per call (median of ${lat.samples}${where})`,
          'A lease call makes several database round trips, so this multiplies. If the control plane runs on Vercel, put its functions in your database\'s region: set "regions" in its vercel.json.',
        );
      } else if (mode === 'cloud') pass(`Control plane latency ${lat.medianMs} ms per call (median of ${lat.samples}${where})`);
    }
    if (health.db !== 'ok') fail(`Control plane cannot use its database: ${String(health.db)}`, 'In Vercel, check DATABASE_URL is the Supabase "Transaction pooler" connection string.');
    const pending = (health.migrations_pending as string[]) ?? [];
    if (pending.length) fail(`Database is missing ${pending.length} migration(s)`, 'The server has not applied its database migrations. On the local server, restart `hennesey dev`; on the hosted service, contact support.');
    else if (health.db === 'ok') pass('Database schema up to date');
    try {
      const me = await hn.whoami();
      pass(`API key accepted (project ${me.project_id})`);
      const server = await hn.http.request<{ version: number; policies: Array<{ name: string }>; warnings?: string[] }>('GET', '/v1/policies');
      for (const w of server.warnings ?? []) caution(w);
      const want = cfg.policies.map((p) => p.name ?? p.action).sort();
      const have = server.policies.map((p) => p.name).sort();
      if (want.join('|') !== have.join('|')) caution(`Policies in your config (${want.length}) are not synced to the control plane (${have.length})`, 'Run `hennesey policies sync`.');
      else pass(`Policies synced (${have.length})`);
    } catch (e) {
      if (isHenneseyError(e, 'Unauthorized')) fail('The control plane rejected your API key', mode === 'local' ? 'Unset HENNESEY_API_KEY to use the local dev key.' : 'Set HENNESEY_API_KEY to a key from the dashboard (Keys) or from `hennesey init`.');
      else fail(`API check failed: ${(e as Error).message}`, 'Look at the control plane logs (Vercel -> your project -> Logs).');
    }
  }

  const provider = cfg.sandbox.provider;
  try {
    const adapter = createAdapter(provider, cfg.providers[provider] ?? {});
    if (o.deep || provider === 'local' || provider === 'mock') {
      const h = await adapter.create({});
      const alive = await adapter.isAlive(h.id);
      await adapter.destroy(h.id);
      if (alive) pass(`Sandbox provider "${provider}" works (created and destroyed a sandbox)`);
      else fail(`Sandbox provider "${provider}" created a sandbox that is not alive`, 'Check the provider dashboard / credentials.');
    } else pass(`Sandbox provider "${provider}" configured (run \`hennesey doctor --deep\` to create a real test sandbox)`);
  } catch (e) {
    fail(`Sandbox provider "${provider}" failed: ${(e as Error).message}`, provider === 'e2b' ? 'Set E2B_API_KEY (from https://e2b.dev/dashboard) and `pnpm add e2b`.' : provider === 'fly' ? 'Set SPRITES_TOKEN (from https://sprites.dev/account).' : 'Pick provider: local in hennesey.config.yaml.');
  }

  o.out();
  if (failures.length === 0) o.out(c.green(c.bold(`All good${warnings.length ? ` (${warnings.length} suggestion${warnings.length > 1 ? 's' : ''})` : ''}.`)));
  else o.out(c.red(c.bold(`${failures.length} problem${failures.length > 1 ? 's' : ''} found. Fix the items marked ✗ above.`)));
  return { ok: failures.length === 0, failures, warnings, checks };
}

export interface CleanupOptions {
  config?: string;
  dryRun?: boolean;
  includeActive?: boolean;
  /** Destroy even if the control plane cannot be reached to check which sandboxes are in use. */
  force?: boolean;
  /**
   * Keep sandboxes younger than this (default 10). A worker creates its sandbox a moment before
   * taking the lease, so a brand-new sandbox without a lease may be about to get one.
   */
  olderThanMinutes?: number;
  /** Only these providers (default: the configured ones plus every provider you have a key for). */
  providers?: ProviderName[];
  out: Out;
}

export const DEFAULT_CLEANUP_MIN_AGE_MINUTES = 10;

/**
 * `hennesey doctor --cleanup`: find sandboxes Hennesey created on every provider you have
 * credentials for, and destroy the ones no active lease uses. Paid sandboxes should never
 * outlive the run that needed them.
 */
export async function runCleanup(o: CleanupOptions): Promise<{ destroyed: number; failed: number }> {
  const cfg = loadConfig(o.config);
  const providers = new Set<ProviderName>(o.providers ?? [cfg.sandbox.provider, ...cfg.failover.providers]);
  if (!o.providers) {
    if (process.env.E2B_API_KEY || cfg.providers.e2b?.api_key) providers.add('e2b');
    if (process.env.SPRITES_TOKEN || cfg.providers.fly?.token) providers.add('fly');
  }
  const minAgeMin = o.olderThanMinutes ?? DEFAULT_CLEANUP_MIN_AGE_MINUTES;
  providers.delete('mock'); // in-memory: nothing can outlive the process
  o.out(c.bold(`Hennesey cleanup${o.dryRun ? ' (dry run: nothing will be destroyed)' : ''}`));
  const inUse = new Set<string>();
  try {
    const hn = new Hennesey({ config: o.config ?? (cfg.source ? cfg.source : false) });
    for (const state of ['active', 'transferring']) for (const l of await hn.leases({ state })) inUse.add(l.sandbox_id);
    o.out(ok(`Control plane reachable: ${inUse.size} sandbox(es) are in use by active leases and will be kept`));
  } catch (e) {
    if (!o.force) {
      o.out(bad(`Cannot reach the control plane to see which sandboxes are in use (${(e as Error).message}).`));
      o.out(c.dim('    Nothing was destroyed. Start it (or fix HENNESEY_URL), or pass --force to destroy every Hennesey sandbox anyway.'));
      return { destroyed: 0, failed: 0 };
    }
    o.out(warn('Control plane unreachable; --force given, so in-use sandboxes may be destroyed too.'));
  }
  let destroyed = 0;
  let failed = 0;
  for (const provider of providers) {
    let adapter;
    try {
      adapter = createAdapter(provider, cfg.providers[provider] ?? {});
    } catch (e) {
      o.out(warn(`${provider}: ${(e as Error).message}`));
      continue;
    }
    try {
      const r = await cleanupSandboxes(adapter, inUse, { dryRun: o.dryRun, includeActive: o.includeActive, olderThanMs: minAgeMin * 60_000 });
      destroyed += r.destroyed.length;
      failed += r.failed.length;
      o.out(`${r.failed.length ? bad(provider) : ok(provider)}: ${r.listed} Hennesey sandbox(es) found, ${r.destroyed.length} destroyed, ${r.kept.length} kept${r.failed.length ? `, ${r.failed.length} FAILED` : ''}`);
      for (const k of r.kept) o.out(c.dim(`    kept ${k.id}: ${k.reason}`));
      for (const f of r.failed) o.out(c.red(`    could not destroy ${f.id}: ${f.error}`));
    } catch (e) {
      failed++;
      o.out(bad(`${provider}: could not list sandboxes (${(e as Error).message})`));
    }
  }
  o.out();
  o.out(failed ? c.red(c.bold(`${failed} sandbox(es) could not be destroyed. Check the provider dashboard.`)) : c.green(c.bold(`Done. ${destroyed} sandbox(es) destroyed.`)));
  return { destroyed, failed };
}
