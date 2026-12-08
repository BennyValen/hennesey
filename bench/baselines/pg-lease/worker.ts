/**
 * Baseline: a lease hand-rolled on Postgres, as a careful team would write it.
 *
 * - One row per job: holder, token (increments on every takeover), expires_at. All times are the
 *   database's own clock (now()), so worker clock skew cannot break it.
 * - Takeover only when expired, in one INSERT ... ON CONFLICT ... WHERE statement.
 * - Progress lives in the same database and is updated only while the token still holds, in the
 *   same statement as the check.
 * - The worker heartbeats, checks the lease before every action, and looks up before charging when
 *   the API allows it (common.ts).
 *
 * What it does not have: an intent journal (it cannot tell "charged, then crashed before recording"
 * from "never charged"), reconcilers, a fence on the sandbox itself, approvals.
 */
import postgres from 'postgres';
import { cfg, env, runHandRolled, type HandRolledLease } from '../common.js';

const sql = postgres(env('BENCH_PG_URL'), { max: 2, onnotice: () => undefined, connection: { application_name: `bench-pg-lease-${cfg.worker}` } });
const ttl = `${cfg.ttlMs} milliseconds`;

const lease: HandRolledLease = {
  async acquire() {
    const rows = await sql`
      insert into bench_leases (job, holder, token, expires_at) values (${cfg.job}, ${cfg.worker}, 1, now() + ${ttl}::interval)
      on conflict (job) do update set holder = excluded.holder, token = bench_leases.token + 1, expires_at = excluded.expires_at
      where bench_leases.expires_at < now()
      returning token`;
    return rows.length ? Number(rows[0].token) : null;
  },
  async renew(token) {
    const rows = await sql`update bench_leases set expires_at = now() + ${ttl}::interval where job = ${cfg.job} and token = ${token} and expires_at > now() returning 1`;
    return rows.length === 1;
  },
  async check(token) {
    const rows = await sql`select 1 from bench_leases where job = ${cfg.job} and token = ${token} and expires_at > now()`;
    return rows.length === 1;
  },
  async progress() {
    const rows = await sql`select done from bench_progress where job = ${cfg.job}`;
    return rows.length ? Number(rows[0].done) : 0;
  },
  async record(token, k) {
    const rows = await sql`
      insert into bench_progress (job, done, finished)
      select ${cfg.job}, ${k}, false where exists (select 1 from bench_leases where job = ${cfg.job} and token = ${token} and expires_at > now())
      on conflict (job) do update set done = excluded.done
      returning 1`;
    return rows.length === 1;
  },
  async finish(token) {
    await sql`update bench_progress set finished = true where job = ${cfg.job} and exists (select 1 from bench_leases where job = ${cfg.job} and token = ${token})`;
    await sql`update bench_leases set expires_at = now() where job = ${cfg.job} and token = ${token}`;
  },
  async isFinished() {
    const rows = await sql`select finished from bench_progress where job = ${cfg.job}`;
    return rows.length === 1 && rows[0].finished === true;
  },
  close: () => sql.end({ timeout: 1 }),
};

await runHandRolled(lease, { fencedSink: false });
