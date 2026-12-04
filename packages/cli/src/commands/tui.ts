/**
 * `hennesey dev`'s live view: a stream of lease, journal and approval events from the local control plane,
 * in the Hennesey palette (indigo for leases, violet for unknown outcomes, green/red for outcomes).
 * Keys: k = kill a worker mid-payment and watch the recovery (the demo, against this control plane),
 * s = status summary, q / Ctrl+C = quit. Plain text when not a TTY; NO_COLOR is honored by picocolors.
 */
import { c, type Out } from '../ui.js';
import { runDemo } from './demo.js';

type AuditEvent = { event_id: string; type: string; actor: string | null; run_id: string | null; created_at: string; data?: Record<string, unknown> };

function colorFor(type: string): (s: string) => string {
  if (/unknown|reconcil/.test(type)) return c.magenta;
  if (/lease_(acquired|claimed|transferred)|failover|run_resumed/.test(type)) return c.blue;
  if (/lost|expired|denied|halted|revoked|failed|rejected|conflict/.test(type)) return c.red;
  if (/approval/.test(type)) return c.yellow;
  if (/confirmed|completed|approved|released|compensat/.test(type)) return c.green;
  return (s: string) => s;
}

export function formatEvent(e: AuditEvent): string {
  const time = e.created_at.slice(11, 19);
  const detail = e.data && typeof e.data === 'object' ? Object.entries(e.data).filter(([, v]) => typeof v === 'string' || typeof v === 'number').slice(0, 3).map(([k, v]) => `${k}=${v}`).join(' ') : '';
  return `${c.dim(time)}  ${colorFor(e.type)(e.type.padEnd(28))} ${c.dim((e.run_id ?? '-').slice(0, 26).padEnd(26))} ${c.dim(e.actor ?? '')} ${c.dim(detail)}`.trimEnd();
}

export async function startLiveView(cp: { url: string; apiKey: string }, out: Out): Promise<() => void> {
  const seen = new Set<string>();
  let since = new Date(Date.now() - 1000).toISOString();
  let stopped = false;
  let busy = false;
  const h = { authorization: `Bearer ${cp.apiKey}` };
  out(c.dim(`  Live events  ·  ${c.bold('k')} kill a worker mid-payment  ·  ${c.bold('s')} status  ·  ${c.bold('q')} quit`));
  out();
  const poll = async () => {
    if (stopped) return;
    try {
      const r = await fetch(`${cp.url}/v1/audit`, { headers: h });
      const body = (await r.json()) as { events: AuditEvent[] };
      const fresh = (body.events ?? []).filter((e) => e.created_at >= since && !seen.has(e.event_id)).sort((a, b) => a.created_at.localeCompare(b.created_at));
      for (const e of fresh) {
        seen.add(e.event_id);
        out(formatEvent(e));
        since = e.created_at;
      }
    } catch {
      /* the control plane is in-process; a missed poll is fine */
    }
    if (!stopped) setTimeout(poll, 500);
  };
  void poll();

  const onKey = async (key: string) => {
    if (key === 'q' || key === '\u0003') {
      process.kill(process.pid, 'SIGINT');
      return;
    }
    if (key === 's') {
      const r = await fetch(`${cp.url}/v1/leases?state=active`, { headers: h }).then((x) => x.json()).catch(() => ({ leases: [] }));
      out(c.dim(`  ${(r as { leases: unknown[] }).leases.length} active lease(s)`));
      return;
    }
    if (key === 'k' && !busy) {
      busy = true;
      out(c.bold('\n  Killing worker A after it charges the card (watch the events)…\n'));
      try {
        const res = await runDemo({ out: () => {}, fast: true, animate: false, controlPlane: cp });
        out(res.charges === 1 ? c.green(`\n  Recovered. Charges: ${res.charges} (not repeated). Zombie refused: ${res.zombieRejected ? 'yes' : 'no'}\n`) : c.red(`\n  Charges: ${res.charges}\n`));
      } catch (e) {
        out(c.red(`  Demo failed: ${(e as Error).message}`));
      }
      busy = false;
    }
  };
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (k: string) => void onKey(k));
  }
  return () => {
    stopped = true;
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }
  };
}
