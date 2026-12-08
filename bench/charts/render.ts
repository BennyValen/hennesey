/**
 * pnpm bench:charts: SVG charts from result folders, for the README, posts and reviewers.
 *
 *   pnpm bench:charts --chaos DIR --perf DIR --baselines DIR --out bench/charts/out
 *
 * Every chart starts its value axis at zero and prints every value next to its bar. Hennesey is
 * #D13FAB, everything else neutral gray. No data is invented: a missing suite is skipped.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const out = arg('out') ?? join('bench', 'charts', 'out');
const load = (dir: string | undefined) => (dir && existsSync(join(dir, 'summary.json')) ? (JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as Record<string, any>) : null);

const PINK = '#D13FAB';
const GRAY = '#B9B4BC';
const INK = '#1C1820';
const MUTED = '#6B6470';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

interface Row {
  label: string;
  value: number | null;
  text: string;
  ours?: boolean;
}

/** Horizontal bars, zero-based, one shared scale. */
function bars(title: string, rows: Row[], note: string): string {
  const w = 760;
  const left = 230;
  const right = 110;
  const rowH = 30;
  const top = 56;
  const h = top + rows.length * rowH + 50;
  const max = Math.max(0, ...rows.map((r) => r.value ?? 0)) || 1;
  const scale = (v: number) => ((w - left - right) * v) / max;
  const body = rows
    .map((r, i) => {
      const y = top + i * rowH;
      const bw = r.value === null ? 0 : Math.max(1, scale(r.value));
      return [
        `<text x="${left - 12}" y="${y + 15}" text-anchor="end" font-size="13" fill="${r.ours ? INK : MUTED}">${esc(r.label)}</text>`,
        `<rect x="${left}" y="${y + 4}" width="${bw.toFixed(1)}" height="14" rx="2" fill="${r.ours ? PINK : GRAY}"/>`,
        `<text x="${left + bw + 8}" y="${y + 15}" font-size="12" font-family="monospace" fill="${r.ours ? INK : MUTED}">${esc(r.text)}</text>`,
      ].join('');
    })
    .join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" font-family="system-ui, sans-serif">
<rect width="100%" height="100%" fill="#fff"/>
<text x="24" y="32" font-size="16" fill="${INK}">${esc(title)}</text>
<line x1="${left}" y1="${top - 4}" x2="${left}" y2="${top + rows.length * rowH}" stroke="${GRAY}"/>
<text x="${left}" y="${top + rows.length * rowH + 16}" font-size="11" fill="${MUTED}">0</text>
${body}
<text x="24" y="${h - 14}" font-size="11" fill="${MUTED}">${esc(note)}</text>
</svg>
`;
}

const ms = (v: number | null | undefined) => (typeof v === 'number' ? (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v.toFixed(1)} ms`) : 'not measured');
const charts: Record<string, string> = {};

const perf = load(arg('perf'));
if (perf?.recovery) {
  const rows: Row[] = Object.values(perf.recovery as Record<string, any>).map((r) => ({ label: `${r.ttl_ms / 1000} s lease${r.ttl_ms === 20_000 ? ' (default)' : ''}`, value: r.recovery_ms?.p50 ?? null, text: ms(r.recovery_ms?.p50), ours: true }));
  charts['recovery-vs-ttl.svg'] = bars('Time to recover after a worker is killed (median)', rows, `Source: ${arg('perf')}/summary.json · recovery follows the lease length`);
}
if (perf?.journal) {
  const rows: Row[] = Object.values(perf.journal as Record<string, any>).map((r) => ({ label: `${r.tool_ms / 1000} s tool call`, value: r.overhead_ms?.p50 ?? null, text: ms(r.overhead_ms?.p50), ours: true }));
  charts['journal-overhead.svg'] = bars('Time added by the journal per effect (median)', rows, `Source: ${arg('perf')}/summary.json`);
}
if (perf?.leases && !perf.leases.skipped) {
  const rows: Row[] = Object.values(perf.leases as Record<string, any>).map((r) => ({ label: `${Number(r.active_leases).toLocaleString('en-US')} active leases`, value: r.p99_ms_across_reps?.heartbeat?.median ?? null, text: ms(r.p99_ms_across_reps?.heartbeat?.median), ours: true }));
  charts['heartbeat-p99-vs-leases.svg'] = bars('Heartbeat p99 by number of active leases (median of runs)', rows, `Source: ${arg('perf')}/summary.json · open-loop load`);
}

const base = load(arg('baselines'));
if (base?.cells) {
  const NAMES: Record<string, string> = { hennesey: 'Hennesey', temporal: 'Temporal', 'pg-lease': 'Postgres lease', 'redis-fence': 'Redis + fencing', 'redis-nofence': 'Redis lease', retry: 'Plain retry (floor)' };
  const by: Record<string, { trials: number; dup: number }> = {};
  for (const c of Object.values(base.cells as Record<string, any>)) {
    by[c.impl] ??= { trials: 0, dup: 0 };
    by[c.impl].trials += c.trials;
    by[c.impl].dup += c.trials_with_duplicate_charges;
  }
  const rows: Row[] = Object.entries(by).map(([impl, v]) => ({ label: NAMES[impl] ?? impl, value: v.dup / Math.max(1, v.trials), text: `${v.dup} of ${v.trials} trials`, ours: impl === 'hennesey' }));
  charts['baselines-duplicates.svg'] = bars('Trials with a duplicate charge, all scenarios and APIs', rows, `Source: ${arg('baselines')}/summary.json · per scenario and API in the summary`);
}

const chaos = load(arg('chaos'));
if (chaos?.by_fault_class) {
  const rows: Row[] = Object.entries(chaos.by_fault_class as Record<string, any>).map(([k, v]) => ({ label: k, value: v.trials, text: `${v.trials} trials, ${v.violations} failed`, ours: true }));
  charts['chaos-trials-by-fault.svg'] = bars('Random fault trials per fault class', rows, `Source: ${arg('chaos')}/summary.json · a trial can have up to three classes`);
}

mkdirSync(out, { recursive: true });
for (const [name, svg] of Object.entries(charts)) writeFileSync(join(out, name), svg);
console.log(`charts: ${Object.keys(charts).length} written to ${out}${Object.keys(charts).length ? `: ${Object.keys(charts).join(', ')}` : ' (no result folders given)'}`);
