import pc from 'picocolors';

export type Out = (line?: string) => void;
export const stdout: Out = (line = '') => process.stdout.write(`${line}\n`);

export const c = pc;
export const ok = (s: string) => `${pc.green('✓')} ${s}`;
export const bad = (s: string) => `${pc.red('✗')} ${s}`;
export const warn = (s: string) => `${pc.yellow('!')} ${s}`;
export const info = (s: string) => `${pc.cyan('›')} ${s}`;
export const dim = pc.dim;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
export const visibleLength = (s: string) => s.replace(ANSI, '').length;
export const pad = (s: string, n: number) => s + ' '.repeat(Math.max(0, n - visibleLength(s)));

/** A section title above a table, like the console's page titles: "Leases  3 active". */
export const heading = (title: string, meta?: string) => `${pc.bold(title)}${meta ? `  ${dim(meta)}` : ''}`;

/** What an empty table means and how to fill it (same wording as the console's empty states). */
export const emptyHint = (what: string, how: string, docs?: string) => [`  ${what}`, `  ${dim(how)}`, ...(docs ? [`  ${dim('Docs:')} ${pc.cyan(docs)}`] : [])].join('\n');

export function table(rows: string[][], header?: string[]): string {
  // Headers are quiet (dim) so the data reads first, as in the console's tables.
  const all = header ? [header.map((h) => dim(h)), ...rows] : rows;
  if (all.length === 0) return dim('  (none)');
  const widths = all[0].map((_, i) => Math.max(...all.map((r) => visibleLength(r[i] ?? ''))));
  return all.map((r) => `  ${r.map((cell, i) => pad(cell ?? '', widths[i])).join('  ')}`.trimEnd()).join('\n');
}

export function stateColor(state: string): string {
  switch (state) {
    case 'active':
    case 'confirmed':
    case 'approved':
    case 'completed':
    case 'running':
      return pc.green(state);
    case 'unknown':
      // Violet in the console: an outcome nobody knows yet, not a warning.
      return pc.magenta(state);
    case 'pending':
    case 'waiting_approval':
    case 'transferring':
      return pc.yellow(state);
    case 'failed':
    case 'denied':
    case 'expired':
    case 'revoked':
    case 'halted_by_policy':
      return pc.red(state);
    default:
      return pc.dim(state);
  }
}

export function ago(iso: string | null | undefined): string {
  if (!iso) return '-';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 0) return `in ${-s}s`;
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
