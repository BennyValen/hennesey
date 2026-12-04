import { hashApiKey, newApiKey, newId } from '@hennesey/core';
import type { Db } from './db.js';

export async function createProject(db: Db, name: string, opts: { projectId?: string; apiKey?: string; label?: string } = {}) {
  const project_id = opts.projectId ?? newId('prj');
  await db.query(`insert into hennesey.projects (project_id, name) values ($1, $2)`, [project_id, name]);
  const api_key = await createApiKey(db, project_id, opts.label ?? 'default', opts.apiKey);
  return { project_id, api_key };
}

export async function createApiKey(db: Db, projectId: string, label = 'default', key = newApiKey()): Promise<string> {
  await db.query(`insert into hennesey.api_keys (key_id, project_id, key_hash, key_prefix, label) values ($1, $2, $3, $4, $5)`, [
    newId('key'),
    projectId,
    hashApiKey(key),
    key.slice(0, 7),
    label,
  ]);
  return key;
}

/** Idempotently make sure `projectId` exists and accepts `apiKey` (local dev bootstrap). */
export async function ensureProjectWithKey(db: Db, projectId: string, name: string, apiKey: string): Promise<void> {
  await db.query(`insert into hennesey.projects (project_id, name) values ($1, $2) on conflict (project_id) do nothing`, [projectId, name]);
  const hash = hashApiKey(apiKey);
  const rows = await db.query<{ project_id: string }>(`select project_id from hennesey.api_keys where key_hash = $1`, [hash]);
  if (rows[0]) {
    if (rows[0].project_id !== projectId) throw new Error('That API key belongs to a different project');
    return;
  }
  await createApiKey(db, projectId, 'local-dev', apiKey);
}

/** API key -> project, cached for ttlMs. */
export class ApiKeyCache {
  private m = new Map<string, { hit: string | null; at: number }>();
  constructor(private ttlMs = 30_000) {}
  async resolve(db: Db, apiKey: string): Promise<string | null> {
    const hash = hashApiKey(apiKey);
    const cached = this.m.get(hash);
    if (cached && Date.now() - cached.at < this.ttlMs) return cached.hit;
    const rows = await db.query<{ project_id: string }>(`select project_id from hennesey.api_keys where key_hash = $1 and revoked_at is null`, [hash]);
    const hit = rows[0]?.project_id ?? null;
    this.m.set(hash, { hit, at: Date.now() });
    return hit;
  }
}
