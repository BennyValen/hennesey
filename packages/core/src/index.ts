/**
 * @hennesey/core
 *
 * Existing orchestrators treat the sandbox as an external side effect. We own the
 * sandbox-to-orchestrator contract. Temporal can't easily absorb this without
 * breaking their abstraction model.
 */
export * from './errors.js';
export * from './error-catalog.js';
export * from './types.js';
export * from './crypto.js';
export * from './lease.js';
export * from './journal.js';
export * from './glob.js';
export * from './locks.js';
export * from './duration.js';
export * from './policy.js';
export * from './merge.js';
export * from './tar.js';
export * from './secrets.js';

export const PROTOCOL_VERSION = '2026-11-01';
