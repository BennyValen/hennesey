import { describe, expect, it } from 'vitest';
import {
  actionMatches,
  assertJournalTransition,
  canonicalJSON,
  checkQuorumReachable,
  decodeTar,
  encodeTar,
  errorFromJSON,
  expandBraces,
  findLockConflict,
  globMatch,
  globsOverlap,
  hashApiKey,
  isAuthorizedApprover,
  isOrphaned,
  LeaseConflict,
  matchPolicy,
  newApiKey,
  newId,
  normalizePolicy,
  parseDuration,
  planCompensation,
  stateForReconcileResult,
  threeWayMerge,
  WriteConflict,
  type JournalEntry,
  type ResourceLock,
} from '../src/index.js';

describe('glob matching', () => {
  it.each([
    ['src/**', 'src/a.ts', true],
    ['src/**', 'src/deep/er/a.ts', true],
    ['src/**', 'src', true],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/x/a.ts', false],
    ['README.md', 'README.md', true],
    ['README.md', 'readme.md', false],
    ['**/*.md', 'docs/a/b.md', true],
    ['{src,lib}/**', 'lib/x.js', true],
    ['file?.txt', 'file1.txt', true],
    ['file[0-9].txt', 'file7.txt', true],
    ['file[0-9].txt', 'filex.txt', false],
  ])('%s vs %s -> %s', (p, path, want) => expect(globMatch(p, path)).toBe(want));

  it('expands braces', () => {
    expect(expandBraces('a/{b,c}/{d,e}')).toEqual(['a/b/d', 'a/b/e', 'a/c/d', 'a/c/e']);
  });
});

describe('glob overlap', () => {
  it.each([
    ['src/**', 'src/a.ts', true],
    ['src/**', 'README.md', false],
    ['src/*.ts', 'src/*.js', false],
    ['src/*.ts', 'src/a*', true],
    ['**', 'anything/at/all', true],
    ['src/**/test/*.ts', 'src/a/test/b.ts', true],
    ['src/**/test/*.ts', 'lib/**', false],
    ['a/*/c', 'a/b/*', true],
    ['*.md', 'docs/*.md', false],
    ['**/*.md', 'docs/*.md', true],
    ['{a,b}/x', 'b/*', true],
    ['file[ab]', 'file[cd]', false],
    ['file[ab]', 'file?', true],
  ])('%s ∩ %s -> %s', (a, b, want) => {
    expect(globsOverlap(a, b)).toBe(want);
    expect(globsOverlap(b, a)).toBe(want);
  });
});

describe('lock conflicts', () => {
  const held = (agent: string, pattern: string, mode: 'read' | 'write'): ResourceLock => ({
    lock_id: `${agent}-${pattern}`,
    workspace_id: 'ws',
    pattern,
    mode,
    agent_id: agent,
    worker_id: 'w',
    lease_id: null,
    state: 'held',
    created_at: '',
    released_at: null,
  });
  it('write locks are exclusive, reads share', () => {
    const locks = [held('a', 'src/**', 'write'), held('b', 'docs/**', 'read')];
    expect(findLockConflict({ agent_id: 'c', pattern: 'src/x.ts', mode: 'read' }, locks)?.agent_id).toBe('a');
    expect(findLockConflict({ agent_id: 'c', pattern: 'docs/a.md', mode: 'read' }, locks)).toBeNull();
    expect(findLockConflict({ agent_id: 'c', pattern: 'docs/a.md', mode: 'write' }, locks)?.agent_id).toBe('b');
    expect(findLockConflict({ agent_id: 'a', pattern: 'src/y.ts', mode: 'write' }, locks)).toBeNull(); // own lock
    expect(findLockConflict({ agent_id: 'c', pattern: 'README.md', mode: 'write' }, locks)).toBeNull();
  });
});

describe('journal rules', () => {
  const e = (seq: number, state: JournalEntry['state'], extra: Partial<JournalEntry> = {}): JournalEntry => ({
    entry_id: `e${seq}`,
    run_id: 'r',
    seq,
    name: `step${seq}`,
    effect_type: 'generic',
    params: {},
    params_hash: '',
    idempotency_key: null,
    state,
    outcome: null,
    error: null,
    compensable: true,
    irreversible: false,
    worker_id: 'w',
    lease_id: 'l',
    lease_version: 1,
    approval_id: null,
    attempts: 1,
    resolved_by: null,
    created_at: '',
    updated_at: '',
    ...extra,
  });

  it('transitions', () => {
    expect(() => assertJournalTransition('pending', 'confirmed')).not.toThrow();
    expect(() => assertJournalTransition('confirmed', 'pending')).toThrow();
    expect(() => assertJournalTransition('compensated', 'confirmed')).toThrow();
    expect(() => assertJournalTransition('compensated', 'pending')).not.toThrow();
    expect(stateForReconcileResult('happened')).toBe('confirmed');
    expect(stateForReconcileResult('not_happened')).toBe('failed');
    expect(stateForReconcileResult('cannot_tell')).toBe('unknown');
  });

  it('detects orphaned pending entries', () => {
    const cur = { lease_id: 'l', worker_id: 'w2', owner_since_version: 5 };
    expect(isOrphaned(e(1, 'pending'), cur)).toBe(true);
    expect(isOrphaned(e(1, 'pending', { worker_id: 'w2', lease_version: 5 }), cur)).toBe(false);
    expect(isOrphaned(e(1, 'pending', { worker_id: 'w2', lease_version: 4 }), cur)).toBe(true);
    expect(isOrphaned(e(1, 'confirmed'), cur)).toBe(false);
  });

  it('plans compensation newest-first and flags irreversible effects', () => {
    const entries = [
      e(1, 'confirmed'),
      e(2, 'confirmed', { irreversible: true, compensable: false }),
      e(3, 'confirmed'),
      e(4, 'failed'),
      e(5, 'unknown'),
      e(6, 'confirmed', { compensable: false }),
    ];
    const plan = planCompensation(entries, 1);
    expect(plan.toCompensate.map((x) => x.seq)).toEqual([3]);
    expect(plan.irreversible.map((x) => x.seq)).toEqual([2]);
    expect(plan.noCompensator.map((x) => x.seq)).toEqual([6]);
    expect(plan.unknown.map((x) => x.seq)).toEqual([5]);
    expect(planCompensation(entries).toCompensate.map((x) => x.seq)).toEqual([3, 1]);
  });
});

describe('policies', () => {
  const users = { alice: { roles: ['admin'] }, bob: { roles: ['admin'] }, carol: { roles: ['finance'] } };
  it('matches the most specific action pattern', () => {
    const ps = [
      { action: 'payment.*', id: 1 },
      { action: 'payment.refund', id: 2 },
      { action: '**', id: 3 },
    ];
    expect(matchPolicy(ps, 'payment.refund')?.id).toBe(2);
    expect(matchPolicy(ps, 'payment.charge')?.id).toBe(1);
    expect(matchPolicy(ps, 'deploy.production')?.id).toBe(3);
    expect(matchPolicy([{ action: 'deploy.production' }], 'deploy.staging')).toBeNull();
    expect(actionMatches('payment.**', 'payment.card.charge')).toBe(true);
    expect(actionMatches('payment.*', 'payment.card.charge')).toBe(false);
  });
  it('authorizes approvers by id or role', () => {
    expect(isAuthorizedApprover(['role:admin'], 'alice', users)).toBe(true);
    expect(isAuthorizedApprover(['role:admin'], 'carol', users)).toBe(false);
    expect(isAuthorizedApprover(['carol'], 'carol', users)).toBe(true);
  });
  it('normalizes and checks quorum reachability', () => {
    const p = normalizePolicy({ action: 'deploy.production', approvers: ['role:admin'], quorum: 2, expires_in: '1h' });
    expect(p.expires_in_ms).toBe(3_600_000);
    expect(checkQuorumReachable(p, users)).toBeNull();
    expect(checkQuorumReachable({ ...p, quorum: 3 }, users)).toMatch(/needs 3/);
    expect(() => normalizePolicy({ action: 'x', approvers: [] })).toThrow();
  });
});

describe('durations', () => {
  it.each([
    ['500ms', 500],
    ['30s', 30_000],
    ['15m', 900_000],
    ['1h30m', 5_400_000],
    ['2d', 172_800_000],
    [1234, 1234],
    ['42', 42],
  ])('%s', (input, want) => expect(parseDuration(input)).toBe(want));
  it('rejects garbage', () => {
    expect(() => parseDuration('soon')).toThrow();
    expect(() => parseDuration('1h and a bit')).toThrow();
  });
});

describe('three-way merge', () => {
  const base = 'line1\nline2\nline3\n';
  it('merges non-overlapping edits cleanly', () => {
    const ours = 'line1 ours\nline2\nline3\n';
    const theirs = 'line1\nline2\nline3 theirs\n';
    const r = threeWayMerge(base, ours, theirs);
    expect(r.clean).toBe(true);
    expect(r.content).toBe('line1 ours\nline2\nline3 theirs\n');
  });
  it('reports conflicts with markers', () => {
    const r = threeWayMerge(base, 'A\nline2\nline3\n', 'B\nline2\nline3\n');
    expect(r.clean).toBe(false);
    expect(r.conflicts).toBe(1);
    expect(r.content).toContain('<<<<<<< ours');
    expect(r.content).toContain('>>>>>>> theirs');
  });
  it('fast paths', () => {
    expect(threeWayMerge(base, base, 'x').content).toBe('x');
    expect(threeWayMerge(base, 'y', base).content).toBe('y');
  });
});

describe('tar', () => {
  it('round-trips files, dirs and long names', () => {
    const long = `${'deep/'.repeat(30)}file.txt`;
    const entries = [
      { path: 'a.txt', type: 'file' as const, data: new TextEncoder().encode('hello') },
      { path: 'dir', type: 'dir' as const },
      { path: long, type: 'file' as const, data: new Uint8Array(1000).fill(7) },
      { path: 'empty.txt', type: 'file' as const, data: new Uint8Array() },
    ];
    const out = decodeTar(encodeTar(entries));
    expect(out.map((e) => e.path)).toEqual(['a.txt', 'dir', long, 'empty.txt']);
    expect(new TextDecoder().decode(out[0].data)).toBe('hello');
    expect(out[2].data?.length).toBe(1000);
    expect(out[3].data?.length).toBe(0);
  });
});

describe('ids, keys, canonical json, errors', () => {
  it('ids are prefixed and unique', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId('lse')));
    expect(ids.size).toBe(1000);
    expect([...ids][0]).toMatch(/^lse_[0-9a-z]{26}$/);
  });
  it('api keys hash deterministically', () => {
    const k = newApiKey();
    expect(k).toMatch(/^hk_/);
    expect(hashApiKey(k)).toBe(hashApiKey(k));
    expect(hashApiKey(k)).not.toBe(hashApiKey(newApiKey()));
  });
  it('canonical json sorts keys', () => {
    expect(canonicalJSON({ b: 1, a: { d: 2, c: undefined, e: [3, undefined] } })).toBe('{"a":{"d":2,"e":[3,null]},"b":1}');
  });
  it('errors round-trip through JSON', () => {
    const e = errorFromJSON(new LeaseConflict('taken', { expires_at: 'x' }).toJSON());
    expect(e).toBeInstanceOf(LeaseConflict);
    expect(e.details.expires_at).toBe('x');
    expect(errorFromJSON(new WriteConflict('w').toJSON()).status).toBe(409);
    expect(errorFromJSON({ nope: 1 }, 502).code).toBe('InternalError');
  });
});
