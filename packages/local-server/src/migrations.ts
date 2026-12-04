import type { Db } from './db.js';
import { MIGRATIONS } from './schema.generated.js';

export { MIGRATIONS };

/** Apply the protocol schema files not yet recorded in hennesey.schema_migrations. Returns names applied. */
export async function runMigrations(db: Db, log: (msg: string) => void = () => {}): Promise<string[]> {
  await db.exec(`
    create schema if not exists hennesey;
    create table if not exists hennesey.schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    );
  `);
  const done = new Set((await db.query<{ name: string }>('select name from hennesey.schema_migrations')).map((r) => r.name));
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.name)) continue;
    log(`applying ${m.name}`);
    await db.exec(`begin;\n${m.sql}\ninsert into hennesey.schema_migrations (name) values ('${m.name.replace(/'/g, "''")}');\ncommit;`);
    applied.push(m.name);
  }
  return applied;
}

export async function pendingMigrations(db: Db): Promise<string[]> {
  try {
    const done = new Set((await db.query<{ name: string }>('select name from hennesey.schema_migrations')).map((r) => r.name));
    return MIGRATIONS.filter((m) => !done.has(m.name)).map((m) => m.name);
  } catch {
    return MIGRATIONS.map((m) => m.name);
  }
}
