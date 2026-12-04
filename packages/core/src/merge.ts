import { mergeDiff3 } from 'node-diff3';
import type { MergePolicy } from './types.js';

export interface MergeOutcome {
  clean: boolean;
  /** Merged text. When not clean, contains diff3-style conflict markers. */
  content: string;
  conflicts: number;
}

function splitLines(s: string): string[] {
  // Keep line terminators attached so the merge round-trips exactly.
  const out = s.match(/[^\n]*\n|[^\n]+$/g);
  return out ?? [];
}

/**
 * Line-based three-way merge (diff3, Hunt-McIlroy) of `ours` and `theirs` against `base`.
 */
export function threeWayMerge(base: string, ours: string, theirs: string, labels = { ours: 'ours', base: 'base', theirs: 'theirs' }): MergeOutcome {
  if (ours === theirs) return { clean: true, content: ours, conflicts: 0 };
  if (base === theirs) return { clean: true, content: ours, conflicts: 0 };
  if (base === ours) return { clean: true, content: theirs, conflicts: 0 };
  const res = mergeDiff3(splitLines(ours), splitLines(base), splitLines(theirs), {
    label: { a: labels.ours, o: labels.base, b: labels.theirs },
  });
  let conflicts = 0;
  const lines = res.result.map((l) => {
    const s = String(l);
    if (s.startsWith('<<<<<<<')) conflicts++;
    // node-diff3 emits bare marker lines; give them line terminators.
    return /^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/.test(s) && !s.endsWith('\n') ? `${s}\n` : s;
  });
  return { clean: !res.conflict, content: lines.join(''), conflicts };
}

export const MERGE_POLICIES: readonly MergePolicy[] = ['last-write-wins', 'block-and-notify', 'three-way-text-merge', 'custom'];

export function isMergePolicy(x: unknown): x is MergePolicy {
  return typeof x === 'string' && (MERGE_POLICIES as readonly string[]).includes(x);
}
