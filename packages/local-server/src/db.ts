/**
 * Minimal database abstraction so the exact same SQL runs on PGlite (local
 * mode, tests) and on Postgres via postgres.js (Supabase in the cloud).
 * All SQL uses $1-style parameters; JSON values are passed as strings and cast
 * with ::jsonb; timestamps are passed as ISO strings and cast with ::timestamptz.
 */

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly dialect: 'pglite' | 'postgres';
  /** Run `fn` in a transaction. Throwing rolls back. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** Execute a multi-statement SQL script without parameters (migrations). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  return code === '23505';
}

export function toIso(v: unknown): string {
  if (v === null || v === undefined) return v as unknown as string;
  if (v instanceof Date) return v.toISOString();
  return new Date(String(v)).toISOString();
}

export function toIsoOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : toIso(v);
}

/** Parse a jsonb column defensively (drivers differ on whether they parse). */
export function fromJson<T = unknown>(v: unknown): T {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return v as unknown as T;
    }
  }
  return v as T;
}

export function json(v: unknown): string | null {
  return v === undefined ? null : JSON.stringify(v);
}
