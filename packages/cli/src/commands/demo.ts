/**
 * `hennesey demo`: a scripted, human-readable demo with zero accounts.
 * Worker A (a real child process) charges a card and is killed (SIGKILL) after the
 * charge but before recording it. Worker B takes over, reconciles the unknown outcome
 * by re-sending with the same idempotency key, and the customer is charged once.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAdapter } from '@hennesey/adapters';
import { startLocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey, LeaseLost, type JournalEntry, type Run } from 'hennesey';
import { c, sleep, type Out } from '../ui.js';

export interface DemoOptions {
  out: Out;
  /** Shorter lease timings (tests). */
  fast?: boolean;
  /** Command that starts the worker child process (defaults to this CLI's own entry). */
  workerCommand?: string[];
  /** Animate the countdown in place (TTY). */
  animate?: boolean;
  /** Use this running control plane instead of starting an in-memory one (`hennesey dev`'s kill-worker key). */
  controlPlane?: { url: string; apiKey: string };
}

export interface DemoResult {
  charges: number;
  emails: number;
  journal: JournalEntry[];
  leaseEvents: number;
  runId: string;
  zombieRejected: boolean;
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// ------------------------------------------------------------------ shared job

export async function demoJob(run: Run, paymentsUrl: string, outbox: string, emit: (e: Record<string, unknown>) => void): Promise<void> {
  emit({ type: 'step', n: 1, name: 'write invoice.txt', status: 'start' });
  await run.writeFile('invoice.txt', 'Invoice #1042\nCustomer: ACME Corp\nAmount: $42.00\n', { idempotencyKey: `${run.id}:invoice`, name: 'write invoice.txt' });
  emit({ type: 'step', n: 1, name: 'write invoice.txt', status: 'confirmed' });
  if (!(await run.latestCheckpoint())) {
    const cp = await run.checkpoint('invoice-ready');
    emit({ type: 'checkpoint', label: cp.label, seq: cp.journal_seq });
  }
  emit({ type: 'step', n: 2, name: `charge card ${money(4200)}`, status: 'start', key: 'order-42' });
  const charge = await run.httpEffect<{ id: string; amount: number }>('charge card $42.00', {
    url: paymentsUrl,
    body: { amount: 4200, currency: 'usd', customer: 'acme' },
    idempotencyKey: 'order-42',
  });
  emit({ type: 'step', n: 2, name: `charge card ${money(4200)}`, status: 'confirmed', charge: charge.body.id });
  emit({ type: 'step', n: 3, name: 'email receipt', status: 'start' });
  await run.effect(
    'email receipt',
    { to: 'billing@acme.example', charge: charge.body.id },
    async () => {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(outbox, `receipt for ${charge.body.id}\n`);
      return { sent: true };
    },
    { idempotencyKey: `${run.id}:receipt`, irreversible: true },
  );
  emit({ type: 'step', n: 3, name: 'email receipt', status: 'confirmed' });
}

// ------------------------------------------------------------------ worker A (child process)

export async function demoWorker(args: { url: string; key: string; run: string; root: string; payments: string; outbox: string; ttl: number }): Promise<void> {
  const emit = (e: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(e)}\n`);
  const hn = new Hennesey({ url: args.url, apiKey: args.key, config: false, adapter: new LocalAdapter({ root: args.root }), workerId: 'worker-a' });
  const run = await hn.startRun({ runId: args.run, lease: { ttlMs: args.ttl, heartbeatIntervalMs: Math.floor(args.ttl / 3), transferGracePeriodMs: 30_000 } });
  emit({ type: 'started', pid: process.pid, sandbox: `${run.sandbox.provider}/${run.sandbox.id}`, lease: run.lease.lease_id, ttl: args.ttl });
  run.faults.afterExecute = async (entry) => {
    if (entry.effect_type !== 'http') return;
    emit({ type: 'executed-not-recorded', name: entry.name, version: run.lease.version, lease: run.lease.lease_id });
    await new Promise(() => {}); // freeze here: the demo kills us in this window
  };
  await demoJob(run, args.payments, args.outbox, emit);
}

// ------------------------------------------------------------------ the show

export async function runDemo(o: DemoOptions): Promise<DemoResult> {
  const out = o.out;
  const ttl = o.fast ? 1200 : 3000;
  const say = (s = '') => out(s);
  const act = (n: number, title: string) => {
    say();
    say(`${c.bold(c.magenta(`ACT ${n}`))}  ${c.bold(title)}`);
  };
  const line = (s: string) => say(`   ${s}`);
  let providerBuffer: string[] | null = null;
  const provider = (s: string) => {
    const l = `   ${c.dim('│')} ${c.blue('payments API')} ${c.dim(s)}`;
    if (providerBuffer) providerBuffer.push(l);
    else say(l);
  };
  const flushProvider = () => {
    for (const l of providerBuffer ?? []) say(l);
    providerBuffer = null;
  };

  say();
  say(`${c.bold(c.cyan('HENNESEY'))}  ${c.dim('the agent\'s computer as a durable object')}`);
  say(c.dim('─'.repeat(72)));

  // Fake payment provider that honours Idempotency-Key, like Stripe.
  const charges = new Map<string, { id: string; amount: number }>();
  let created = 0;
  const payments = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const key = String(req.headers['idempotency-key'] ?? '');
      const existing = charges.get(key);
      if (existing) provider(`key ${key} seen before -> replaying ${existing.id} (no new charge)`);
      else {
        const ch = { id: `ch_${++created}`, amount: JSON.parse(body).amount as number };
        charges.set(key, ch);
        provider(`created charge ${ch.id} for ${money(ch.amount)}  (key ${key})`);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(charges.get(key)));
    });
  });
  await new Promise<void>((r) => payments.listen(0, '127.0.0.1', () => r()));
  const paymentsUrl = `http://127.0.0.1:${(payments.address() as AddressInfo).port}/v1/charges`;

  const cp = o.controlPlane ? { ...o.controlPlane, close: async () => {} } : await startLocalControlPlane({ dataDir: null });
  const root = mkdtempSync(join(tmpdir(), 'hennesey-demo-'));
  const outbox = join(root, 'outbox.txt');
  const runId = `run_demo_${Date.now().toString(36)}`;
  say(`${c.green('▸')} local control plane  ${c.dim(`${cp.url}  (in-memory Postgres via PGlite, zero accounts)`)}`);
  say(`${c.green('▸')} fake payments API    ${c.dim('honours Idempotency-Key, like Stripe')}`);
  say(`${c.green('▸')} sandbox provider     ${c.dim('local (a directory + child processes)')}`);

  try {
    // ---------------------------------------------------------------- ACT 1
    act(1, 'Worker A starts the job');
    const cmd = o.workerCommand ?? [process.execPath, ...process.execArgv, process.argv[1], 'demo-worker'];
    const child = spawn(
      cmd[0],
      [...cmd.slice(1), '--url', cp.url, '--key', cp.apiKey, '--run', runId, '--root', root, '--payments', paymentsUrl, '--outbox', outbox, '--ttl', String(ttl)],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const exited = new Promise<void>((r) => child.on('exit', () => r()));
    let lastVersion = 0;
    let leaseId = '';
    let pending = '';
    const frozen = new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (d) => {
        pending += d;
        let i: number;
        while ((i = pending.indexOf('\n')) >= 0) {
          const raw = pending.slice(0, i).trim();
          pending = pending.slice(i + 1);
          if (!raw.startsWith('{')) continue;
          const e = JSON.parse(raw) as Record<string, any>;
          if (e.type === 'started') {
            line(`${c.green('✓')} worker A ${c.dim(`(pid ${e.pid})`)} leased sandbox ${c.bold(e.sandbox)}`);
            line(c.dim(`  lease ${e.lease} · heartbeat every ${Math.round(e.ttl / 3)} ms · expires ${e.ttl} ms after the last one`));
          } else if (e.type === 'step' && e.status === 'confirmed') line(`${c.green('✓')} step ${e.n}  ${e.name}  ${c.green('confirmed')}`);
          else if (e.type === 'step' && e.status === 'start' && e.n === 2) line(`${c.yellow('⧗')} step 2  ${e.name}  ${c.dim(`idempotency key ${e.key}`)}`);
          else if (e.type === 'checkpoint') line(`${c.green('✓')} checkpoint ${c.bold(`"${e.label}"`)} ${c.dim(`(portable workspace snapshot + journal position ${e.seq})`)}`);
          else if (e.type === 'executed-not-recorded') {
            lastVersion = e.version;
            leaseId = e.lease;
            resolve();
          }
        }
      });
      child.on('exit', () => reject(new Error(`worker A exited unexpectedly:\n${stderr}`)));
    });
    await frozen;
    child.kill('SIGKILL');
    await exited;
    say();
    say(`   ${c.bgRed(c.white(c.bold(' KILLED ')))} ${c.red(c.bold('worker A received SIGKILL'))}`);
    line(c.red('the card WAS charged, but the worker died before writing that down.'));
    line(c.dim('Without Hennesey, a retry would charge the customer a second time.'));

    // ---------------------------------------------------------------- ACT 2
    act(2, 'Nobody is heartbeating: the lease expires');
    const hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false, adapter: new LocalAdapter({ root }), workerId: 'worker-b', pollIntervalMs: 100 });
    const expiredSeen = new Promise<void>((resolve) => {
      const w = hn.watch(runId, {
        intervalMs: 150,
        onExpired: (e) => {
          w.stop();
          say();
          line(`${c.yellow('⚠')} ${c.bold('LeaseExpired')} ${c.dim(`run ${e.agent_run_id} · last owner ${e.worker_id} · seen by a watcher (${e.via})`)}`);
          resolve();
        },
      });
    });
    const lease = (await hn.leases({ runId }))[0];
    const animate = o.animate ?? false;
    for (;;) {
      const left = Date.parse(lease.owner.expires_at) - Date.now();
      if (left <= 0) break;
      const msg = `   ${c.dim('lease expires in')} ${c.bold(`${(left / 1000).toFixed(1)}s`)}`;
      if (animate) process.stdout.write(`\r${msg}   `);
      else {
        say(msg);
        break;
      }
      await sleep(100);
    }
    if (animate) process.stdout.write('\r' + ' '.repeat(40) + '\r');
    await expiredSeen;

    // ---------------------------------------------------------------- ACT 3
    act(3, 'Worker B takes over');
    providerBuffer = []; // hold provider logs so the story prints in order
    const run = await hn.resumeRun(runId, { restore: 'checkpoint' });
    const info = run.resumeInfo!;
    line(`${c.green('✓')} claimed the lease from ${info.previousOwner} ${c.dim(`(version ${lastVersion} -> ${run.lease.version}; first claim wins${info.claimedWithinGrace ? ', inside the grace window' : ''})`)}`);
    if (info.restored) line(`${c.green('✓')} restored checkpoint ${c.bold(`"${info.checkpoint?.label}"`)} ${c.dim('onto the sandbox')}`);
    line(`${c.yellow('?')} ${c.bold(String(info.recovery.markedUnknown))} effect with ${c.yellow(c.bold('UNKNOWN'))} outcome: ${c.bold('"charge card $42.00"')}`);
    for (const r of info.recovery.reconciled) {
      line(`  ${c.dim('reconciler:')} ${r.note ?? ''}`);
      flushProvider();
      line(`${c.green('✓')} reconciled ${c.bold(`"${r.entry.name}"`)} -> ${c.green(c.bold(r.result))}`);
    }
    flushProvider();
    const emitB = (e: Record<string, any>) => {
      if (e.type === 'step' && e.status === 'confirmed' && e.n === 2) line(`${c.green('✓')} step 2  ${e.name}  ${c.dim('-> recorded outcome reused, NOT run again')} (${e.charge})`);
      else if (e.type === 'step' && e.status === 'confirmed' && e.n === 1) line(`${c.green('✓')} step 1  ${e.name}  ${c.dim('-> already confirmed, skipped')}`);
      else if (e.type === 'step' && e.status === 'confirmed') line(`${c.green('✓')} step ${e.n}  ${e.name}  ${c.green('confirmed')}`);
    };
    await demoJob(run, paymentsUrl, outbox, emitB);
    await run.complete();
    line(`${c.green('✓')} run ${c.bold('completed')}`);

    // ---------------------------------------------------------------- ACT 4
    act(4, 'What if worker A comes back from the dead?');
    const zombie = await fetch(`${cp.url}/v1/leases/${leaseId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cp.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ worker_id: 'worker-a', version: lastVersion }),
    });
    const zbody = (await zombie.json()) as { error?: { code: string } };
    const zombieRejected = zbody.error?.code === new LeaseLost('x').code;
    line(`${zombieRejected ? c.green('✓') : c.red('✗')} its heartbeat with stale version ${lastVersion} -> ${c.bold(zbody.error?.code ?? 'accepted?!')} ${c.dim('(fenced: it must stop acting)')}`);

    // ---------------------------------------------------------------- RESULT
    const journal = await hn.journal(runId);
    const timeline = await hn.http.request<{ events: unknown[] }>('GET', `/v1/runs/${encodeURIComponent(runId)}/timeline`);
    const emails = readFileSync(outbox, 'utf8').split('\n').filter(Boolean).length;
    say();
    say(c.dim('─'.repeat(72)));
    say(`${c.bold('RESULT')}`);
    say(`   card charges at the payment provider   ${c.bold(c.green(String(created)))}   ${c.dim('(a blind retry would have made 2)')}`);
    say(`   receipts emailed                       ${c.bold(c.green(String(emails)))}`);
    say(`   journal                                ${c.green(`${journal.filter((e) => e.state === 'confirmed').length} confirmed`)} · ${journal.filter((e) => e.state === 'unknown').length} unknown`);
    say(`   lease history                          ${timeline.events.length} events ${c.dim('(append-only: who held the sandbox, and when)')}`);
    say();
    say(c.dim('Hennesey does not promise exactly-once execution of arbitrary actions. It tracks the'));
    say(c.dim('unknown-outcome window, enforces idempotency keys, reconciles, and compensates.'));
    say();
    return { charges: created, emails, journal, leaseEvents: timeline.events.length, runId, zombieRejected };
  } finally {
    await cp.close();
    payments.close();
  }
}
