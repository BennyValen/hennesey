/**
 * @hennesey/local-server: the Hennesey protocol for one developer, in one process (`hennesey dev`).
 * Leases with fencing, the intent journal, runs, checkpoints, portable snapshots, workspaces and locks,
 * tasks and messages, and approvals with one local approver. The hosted control plane (Hennesey Cloud)
 * speaks the same protocol for teams; see COMMERCIAL.md.
 */
export { createHandler, routeList, SERVER_VERSION, type HandlerExtras } from './handler.js';
export { buildOpenApi } from './openapi.js';
export type { Db, Queryable } from './db.js';
export { runMigrations, pendingMigrations, MIGRATIONS } from './migrations.js';
export { createProject, createApiKey, ensureProjectWithKey } from './auth.js';
export { MemoryBlobStore, type BlobStore, type TransferTarget } from './blob.js';
export type { ServerOptions, Notifier } from './context.js';
