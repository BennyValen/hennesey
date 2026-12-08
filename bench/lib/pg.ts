/**
 * Real Postgres for the benchmarks, through postgres.js. The behaviour matches the hosted service's
 * database layer: deadlocks (40P01) and serialization failures (40001) re-run the whole transaction,
 * which is safe because it rolled back. Used only by bench/; the local server itself stays on PGlite.
 */
import postgres from 'postgres';
import type { Db, Queryable } from '@hennesey/local-server';

export interface BenchPg extends Db {
  /** The underlying postgres.js client (for admin queries such as pg_terminate_backend). */
  sql: postgres.Sql;
}

export function createBenchPg(url: string, opts: { max?: number; applicationName?: string } = {}): BenchPg {
  const sql = postgres(url, {
    max: opts.max ?? 10,
    prepare: true,
    ssl: false,
    idle_timeout: 20,
    connect_timeout: 15,
    onnotice: () => {},
    connection: { application_name: opts.applicationName ?? 'hennesey-bench' },
    types: {
      bigint: { to: 20, from: [20], serialize: (x: unknown) => String(x), parse: (x: string) => Number(x) },
    },
  });
  const wrap = (s: postgres.Sql | postgres.TransactionSql): Queryable => ({
    async query<T>(text: string, params: unknown[] = []) {
      const rows = await s.unsafe(text, params as postgres.ParameterOrJSON<never>[]);
      return rows as unknown as T[];
    },
  });
  const base = wrap(sql);
  return {
    sql,
    dialect: 'postgres',
    query: base.query,
    tx: async <T>(fn: (q: Queryable) => Promise<T>) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return (await sql.begin((tx) => fn(wrap(tx)))) as T;
        } catch (e) {
          const code = (e as { code?: string }).code;
          if ((code === '40P01' || code === '40001') && attempt < 4) {
            await new Promise((r) => setTimeout(r, 10 * 2 ** attempt + Math.random() * 20));
            continue;
          }
          throw e;
        }
      }
    },
    exec: async (text) => {
      // Migrations carry their own begin/commit: postgres.js only allows that on a reserved connection.
      const conn = await sql.reserve();
      try {
        await conn.unsafe(text);
      } finally {
        conn.release();
      }
    },
    close: async () => {
      await sql.end({ timeout: 5 });
    },
  };
}

/** Create `name` if it does not exist (connects to the server's maintenance database). */
export async function ensureDatabase(adminUrl: string, name: string): Promise<string> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`bad database name ${name}`);
  const admin = postgres(adminUrl, { max: 1, ssl: false, onnotice: () => {} });
  try {
    const rows = await admin`select 1 from pg_database where datname = ${name}`;
    if (rows.length === 0) await admin.unsafe(`create database ${name}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

/** Drop and re-create the protocol schema so each run starts empty. */
export async function resetSchema(url: string): Promise<void> {
  const c = postgres(url, { max: 1, ssl: false, onnotice: () => {} });
  try {
    await c.unsafe('drop schema if exists hennesey cascade');
  } finally {
    await c.end({ timeout: 5 });
  }
}
