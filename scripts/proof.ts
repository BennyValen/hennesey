/**
 * Proof data for the website's /proof page (docs/proof.json).
 *
 * WITH Hennesey: runs the real failure-injection suite (tests/failure-injection: real process kills, real
 * control plane) ROUNDS times with HENNESEY_PROOF_OUT set; each scenario records what it measured.
 *
 * WITHOUT Hennesey: runs a naive version of each scenario right here: the same situation handled the
 * way code without leases or a journal handles it (plain retry, no ownership, no versions). These
 * naive workers are ours, written to show the failure mode; they are labeled as such on the page.
 *
 *   pnpm proof            (3 rounds)      PROOF_ROUNDS=5 pnpm proof
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const ROUNDS = Number(process.env.PROOF_ROUNDS ?? 3);

export const SCENARIOS = [
  { id: 1, slug: 'worker-killed', title: 'Worker killed mid-run', problem: 'A worker is SIGKILLed after two of three steps.' },
  { id: 2, slug: 'crash-window', title: 'Crash after the charge, before it was recorded', problem: 'The card is charged, then the worker dies before writing down that it did.' },
  { id: 3, slug: 'race', title: '50 workers grab one sandbox at once', problem: 'Fifty workers try to take the same sandbox at the same moment.' },
  { id: 4, slug: 'zombie', title: 'A paused worker wakes up after being replaced', problem: 'A worker freezes, loses its lease to a rescuer, then wakes up and carries on.' },
  { id: 5, slug: 'same-file', title: 'Two agents write the same file', problem: 'Two agents read the same file and both write their version.' },
  { id: 6, slug: 'dead-lock-owner', title: 'The lock owner dies mid-write', problem: 'An agent holding a write lock dies halfway through a file.' },
  { id: 7, slug: 'denied', title: 'Approval denied while work is in flight', problem: 'A human denies a deploy after three reversible steps already ran.' },
  { id: 8, slug: 'sandbox-death', title: 'The sandbox dies', problem: 'The machine running the sandbox disappears.' },
  { id: 9, slug: 'approval-wait', title: 'Worker dies while waiting for a human', problem: 'A worker asks for approval, then dies before the answer comes.' },
] as const;

type Metrics = Record<string, number | string | boolean | null>;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

// ------------------------------------------------------------------ with Hennesey: the real suite

function runSuite(): Metrics[] {
  const out = join(mkdtempSync(join(tmpdir(), 'hn-proof-')), 'proof.jsonl');
  writeFileSync(out, '');
  for (let r = 1; r <= ROUNDS; r++) {
    process.stdout.write(`  failure suite round ${r}/${ROUNDS}... `);
    const res = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['exec', 'vitest', 'run', '--project', 'failure'], {
      cwd: ROOT,
      env: { ...process.env, HENNESEY_PROOF_OUT: out },
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (res.status !== 0) {
      console.error(res.stdout?.slice(-3000), res.stderr?.slice(-2000));
      throw new Error(`failure suite round ${r} failed; proof data not written`);
    }
    console.log('ok');
  }
  return readFileSync(out, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// ------------------------------------------------------------------ without Hennesey: naive workers

async function withPayments<T>(fn: (url: string, charges: () => number) => Promise<T>): Promise<T> {
  let count = 0;
  const seen = new Set<string>();
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const key = String(req.headers['idempotency-key'] ?? '');
      if (!key || !seen.has(key)) count++;
      if (key) seen.add(key);
      res.end('{"status":"succeeded"}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    return await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/charges`, () => count);
  } finally {
    srv.close();
  }
}

class Crash extends Error {}

async function naive(): Promise<Record<number, Metrics>> {
  const dir = mkdtempSync(join(tmpdir(), 'hn-naive-'));
  const res: Record<number, Metrics> = {};

  // 1. Worker killed after steps 1 and 2: the orchestrator retries the whole job.
  {
    const ledger: string[] = [];
    const job = async (crashAt3: boolean) => {
      for (const s of ['step1', 'step2', 'step3']) {
        ledger.push(s);
        if (crashAt3 && s === 'step3') throw new Crash();
      }
    };
    await job(true).catch(() => undefined);
    await job(false); // a blind retry: it starts at once, but redoes everything
    const c = (s: string) => ledger.filter((x) => x === s).length;
    res[1] = { recover_ms: null, duplicate_effects: c('step1') - 1 + (c('step2') - 1), data_lost: 0, steps_reexecuted: c('step1') - 1 + (c('step2') - 1) };
  }

  // 2. Crash after the charge and before recording it: the retry charges again (no key, no journal).
  res[2] = await withPayments(async (url, charges) => {
    const charge = () => fetch(url, { method: 'POST', body: JSON.stringify({ amount: 4200 }) });
    await charge(); // ...and the worker dies before writing down that it charged
    await charge(); // the retry has no record, so it charges again
    return { recover_ms: null, duplicate_effects: charges() - 1, data_lost: 0, charges: charges() };
  });

  // 3. 50 workers check-then-claim a shared "owner" field with no atomic lease.
  {
    let owner: string | null = null;
    const owners = new Set<string>();
    await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const seen = owner; // read
        await new Promise((r) => setTimeout(r, 1)); // the gap every check-then-act has
        if (seen === null) {
          owner = `w${i}`;
          owners.add(`w${i}`); // this worker now believes it owns the sandbox
        }
      }),
    );
    res[3] = { recover_ms: null, duplicate_effects: owners.size - 1, owners: owners.size, conflicts: 50 - owners.size, data_lost: 0 };
  }

  // 4. A frozen worker is replaced, wakes up, and its five actions all go through (no fencing).
  {
    let accepted = 0;
    const sandbox = { write: () => accepted++ };
    for (const _action of ['send-email', 'write zombie.txt', 'checkpoint', 'request approval', 'exec']) sandbox.write();
    res[4] = { recover_ms: null, duplicate_effects: 1, stale_actions_accepted: accepted, data_lost: 0 };
  }

  // 5. Two agents read README.md, both write: the second silently overwrites the first.
  {
    const file = join(dir, 'README.md');
    writeFileSync(file, '');
    const a = readFileSync(file, 'utf8');
    const b = readFileSync(file, 'utf8');
    writeFileSync(file, a + 'A was here\n');
    writeFileSync(file, b + 'B was here\n');
    const lost = readFileSync(file, 'utf8').includes('A was here') ? 0 : 1;
    res[5] = { recover_ms: null, duplicate_effects: 0, data_lost: lost, conflicts_detected: 0, silent_overwrites: lost };
  }

  // 6. A lock file held by a process that died: nobody removes it.
  {
    const lock = join(dir, 'src.lock');
    writeFileSync(lock, JSON.stringify({ pid: 999999, path: 'src/**' }));
    writeFileSync(join(dir, 'half-done.ts'), 'export const x = ');
    const stuck = existsSync(lock); // without a lease there is no expiry: it stays until a human deletes it
    res[6] = { recover_ms: null, duplicate_effects: 0, data_lost: 1, partial_writes_reported: 0, lock_stuck: stuck };
  }

  // 7. A deploy is denied after three reversible steps ran: nothing undoes them.
  res[7] = { recover_ms: null, duplicate_effects: 0, data_lost: 0, effects_undone: 0, effects_to_undo: 3, irreversible_flagged: 0 };

  // 8. The sandbox dies with no snapshot: its files are gone.
  {
    const files = new Map([
      ['app/main.py', 'print("hello")\n'],
      ['app/data.csv', 'a,b\n1,2\n'],
    ]);
    const total = files.size;
    files.clear(); // the machine is gone
    res[8] = { recover_ms: null, duplicate_effects: 0, data_lost: total - files.size, files_restored: files.size, files_total: total };
  }

  // 9. A new worker asks for the same approval again: the humans are asked twice.
  res[9] = { recover_ms: null, duplicate_effects: 1, data_lost: 0, approval_requests: 2 };

  rmSync(dir, { recursive: true, force: true });
  return res;
}

// ------------------------------------------------------------------ write docs/proof.json

async function main() {
  console.log(`Proof: ${ROUNDS} rounds of the failure suite, then the naive baselines.`);
  const rows = runSuite();
  const base = await naive();
  const scenarios = SCENARIOS.map((s) => {
    const mine = rows.filter((r) => r.scenario === s.id);
    const keys = [...new Set(mine.flatMap((r) => Object.keys(r)))].filter((k) => k !== 'scenario' && k !== 'at');
    const withH: Metrics = {};
    for (const k of keys) {
      const vals = mine.map((r) => r[k]).filter((v) => v !== undefined);
      if (vals.every((v) => typeof v === 'number')) withH[k] = Math.round(median(vals as number[]));
      else withH[k] = vals[0] ?? null;
    }
    const runs = mine.map(({ scenario: _s, ...rest }) => rest);
    return { ...s, rounds: mine.length, with: withH, runs, without: base[s.id] };
  });
  const out = {
    generated_at: new Date().toISOString(),
    machine: `${cpus()[0]?.model ?? 'unknown CPU'}, ${Math.round(totalmem() / 1e9)} GB RAM, ${process.platform}, Node ${process.version}`,
    method:
      'With Hennesey: medians over the rounds of the real failure-injection suite (tests/failure-injection; real SIGKILLs against a local control plane with FAST_LEASE timings: 1.5 s TTL). Without Hennesey: a naive version of each scenario in scripts/proof.ts (no lease, no journal, plain retry), written by us to show the failure mode.',
    rounds: ROUNDS,
    scenarios,
  };
  writeFileSync(join(ROOT, 'docs', 'proof.json'), JSON.stringify(out, null, 2) + '\n');
  console.log('wrote docs/proof.json');
  for (const s of scenarios) console.log(`  ${s.id}. ${s.title}: recover ${s.with.recover_ms ?? '—'} ms, duplicates ${s.with.duplicate_effects} (naive ${s.without.duplicate_effects}), data lost ${s.with.data_lost} (naive ${s.without.data_lost})`);
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('proof.ts')) await main();
