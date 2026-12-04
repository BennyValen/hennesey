import type { SandboxLease } from '@hennesey/core';
import type { BlobStore } from './blob.js';
import type { Db, Queryable } from './db.js';

export interface Notifier {
  /** A lease became expired (lazy evaluation). Must never throw. */
  leaseExpired(projectId: string, lease: SandboxLease): Promise<void>;
  /** Something changed in a project. Must never throw. */
  projectChanged?(projectId: string): Promise<void>;
  webhook?(url: string, payload: { text: string; [k: string]: unknown }): Promise<void>;
}

export interface ServerOptions {
  db: Db;
  /** HMAC secret(s) for lease signatures. Comma-separated: first signs, all verify (rotation). */
  signingSecret: string;
  blobStore: BlobStore;
  clock?: () => number;
  notifier?: Notifier;
  log?: (msg: string) => void;
  /** Keep this many ready snapshots per run (older ones are pruned). Default 5. */
  snapshotRetain?: number;
  /** Snapshots older than this are pruned. Default 7 days. */
  snapshotMaxAgeMs?: number;
  /** Max text size stored per file version for three-way merges. Default 256 KiB. */
  maxStoredFileBytes?: number;
}

/**
 * The local server is single-tenant: there is no organization and no signed-in user. These fields
 * keep the protocol services' shape (they are always null here).
 */
export interface OrgInfo {
  org_id: string;
  name: string;
  plan: string;
  plan_status: string;
  grace_until: string | null;
}

export interface Ctx {
  db: Db;
  /** Same connection as db on the local server. */
  rootDb: Db;
  projectId: string;
  org: OrgInfo | null;
  user: null;
  /** The local approver (the holder of the project key) when a vote is cast. */
  approver: { approver_id: string; user_id: string; roles: string[] } | null;
  origin: string;
  now(): number;
  nowIso(): string;
  signSecret: string;
  verifySecrets: string[];
  blob: BlobStore;
  notifier: Notifier;
  log: (msg: string) => void;
  opts: ServerOptions;
}

export type Q = Queryable;

export const noopNotifier: Notifier = {
  async leaseExpired() {},
};

export function makeCtx(opts: ServerOptions, projectId: string, extra: { approver?: Ctx['approver']; origin?: string } = {}): Ctx {
  const secrets = opts.signingSecret
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (secrets.length === 0) throw new Error('HENNESEY_SIGNING_SECRET is empty');
  const clock = opts.clock ?? Date.now;
  return {
    db: opts.db,
    rootDb: opts.db,
    projectId,
    org: null,
    user: null,
    approver: extra.approver ?? null,
    origin: extra.origin ?? 'http://localhost',
    now: clock,
    nowIso: () => new Date(clock()).toISOString(),
    signSecret: secrets[0],
    verifySecrets: secrets,
    blob: opts.blobStore,
    notifier: opts.notifier ?? noopNotifier,
    log: opts.log ?? (() => {}),
    opts,
  };
}
