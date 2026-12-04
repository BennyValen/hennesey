import { globsOverlap } from './glob.js';
import type { LockMode, ResourceLock } from './types.js';

export interface LockRequest {
  pattern: string;
  mode: LockMode;
  agent_id: string;
}

/** Write locks are exclusive; read locks only conflict with overlapping write locks held by others. */
export function locksConflict(a: { pattern: string; mode: LockMode }, b: { pattern: string; mode: LockMode }): boolean {
  if (a.mode === 'read' && b.mode === 'read') return false;
  return globsOverlap(a.pattern, b.pattern);
}

/** First held lock (owned by a different agent) that conflicts with the request, or null. */
export function findLockConflict(req: LockRequest, held: ResourceLock[]): ResourceLock | null {
  for (const lock of held) {
    if (lock.state !== 'held') continue;
    if (lock.agent_id === req.agent_id) continue;
    if (locksConflict(req, lock)) return lock;
  }
  return null;
}

/** Does `agent` hold a write lock covering this concrete path? */
export function holdsWriteLockFor(agent_id: string, path: string, held: ResourceLock[], match: (pattern: string, path: string) => boolean): boolean {
  return held.some((l) => l.state === 'held' && l.agent_id === agent_id && l.mode === 'write' && match(l.pattern, path));
}
