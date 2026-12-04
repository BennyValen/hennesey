import { parseDuration } from './duration.js';
import { ValidationError } from './errors.js';
import { actionMatches, patternSpecificity } from './glob.js';
import type { CompensationScope, PolicyConfig, UserConfig } from './types.js';

export interface NormalizedPolicy {
  name: string;
  action: string;
  approvers: string[];
  quorum: number;
  expires_in_ms: number;
  escalate_after_ms: number | null;
  escalate_to: string[];
  on_deny: CompensationScope | null;
  on_expire: CompensationScope | null;
}

const DAY = 86_400_000;

function normScope(s: { compensate?: CompensationScope | 'none' } | undefined): CompensationScope | null {
  if (!s || s.compensate === undefined || s.compensate === 'none') return null;
  return s.compensate;
}

export function normalizePolicy(p: PolicyConfig): NormalizedPolicy {
  if (!p || typeof p.action !== 'string' || !p.action) throw new ValidationError('Every policy needs an `action` pattern');
  if (!Array.isArray(p.approvers) || p.approvers.length === 0)
    throw new ValidationError(`Policy "${p.action}" needs at least one approver (a user id or role:<name>)`);
  const quorum = p.quorum ?? 1;
  if (!Number.isInteger(quorum) || quorum < 1) throw new ValidationError(`Policy "${p.action}": quorum must be a positive integer`);
  return {
    name: p.name ?? p.action,
    action: p.action,
    approvers: [...p.approvers],
    quorum,
    expires_in_ms: parseDuration(p.expires_in, DAY),
    escalate_after_ms: p.escalate_after === undefined ? null : parseDuration(p.escalate_after),
    escalate_to: p.escalate_to ?? [],
    on_deny: normScope(p.on_deny),
    on_expire: normScope(p.on_expire),
  };
}

/** The most specific policy whose action pattern matches, or null if the action needs no approval. */
export function matchPolicy<T extends { action: string }>(policies: T[], action: string): T | null {
  const matches = policies.filter((p) => actionMatches(p.action, action));
  if (matches.length === 0) return null;
  return matches.sort((a, b) => patternSpecificity(b.action) - patternSpecificity(a.action))[0];
}

/** Is `userId` allowed to vote, given approver entries like `alice` or `role:admin`? */
export function isAuthorizedApprover(approvers: string[], userId: string, users: Record<string, UserConfig>): boolean {
  if (!userId) return false;
  for (const entry of approvers) {
    if (entry === userId) return true;
    if (entry.startsWith('role:')) {
      const role = entry.slice(5);
      if (users[userId]?.roles?.includes(role)) return true;
    }
  }
  return false;
}

/**
 * Quorum must be reachable: count the distinct users who could approve.
 * Returns an error message, or null when the policy is satisfiable.
 */
export function checkQuorumReachable(p: NormalizedPolicy, users: Record<string, UserConfig>): string | null {
  const eligible = new Set<string>();
  const all = [...p.approvers, ...p.escalate_to];
  for (const entry of all) {
    if (entry.startsWith('role:')) {
      const role = entry.slice(5);
      for (const [id, u] of Object.entries(users)) if (u.roles?.includes(role)) eligible.add(id);
    } else eligible.add(entry);
  }
  if (eligible.size < p.quorum) {
    return `Policy "${p.name}" needs ${p.quorum} approvals but only ${eligible.size} user(s) can approve: ${[...eligible].join(', ') || 'nobody'}`;
  }
  return null;
}
