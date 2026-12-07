/**
 * `pnpm verify`: run the verification suite against the real products and write the results.
 *
 *   pnpm verify                                  every integration whose keys are present
 *   HENNESEY_VERIFY=e2b,temporal pnpm verify     only these
 *   pnpm verify --out .verify --merge path/to/verification.json --log-name 2026-12-07-local.txt
 *   pnpm verify --out .verify --report-only      rebuild the results from an earlier run's files
 *
 * Writes <out>/verification.json (merged with --merge when given: integrations not run this time keep
 * their last result) and <out>/<log-name> (the run log, secrets removed). An integration is
 * "verified" only when all four scenarios passed in this run; "failing" when any failed; "not_run"
 * (keeps its previous result) when its keys or tools were missing. Exit code 1 if anything failed.
 * Scenarios and the standard: tests/verification/harness.ts. Guide: docs/verification.md.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const arg = (k: string, d = '') => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const OUT = resolve(arg('out', join(ROOT, '.verify')));
const MERGE = arg('merge');
const now = new Date();
const LOG_NAME = arg('log-name', `${now.toISOString().slice(0, 10)}-${process.env.GITHUB_RUN_ID ?? `local-${now.toISOString().slice(11, 16).replace(':', '')}`}.txt`);
mkdirSync(OUT, { recursive: true });
// --report-only: rebuild the results from the files a run already left in <out> (CI merges the Docker job this way).
const REPORT_ONLY = process.argv.includes('--report-only');
if (!REPORT_ONLY) for (const f of ['log.txt', 'meta.jsonl', 'vitest.json']) if (existsSync(join(OUT, f))) writeFileSync(join(OUT, f), '');

const NAMES: Record<string, string> = {
  temporal: 'Temporal',
  inngest: 'Inngest',
  langgraph: 'LangGraph',
  'openai-agents': 'OpenAI Agents SDK',
  e2b: 'E2B',
  'fly-sprites': 'Fly Sprites',
  daytona: 'Daytona',
  docker: 'Docker',
};
const SCENARIO_TITLES: Record<string, string> = {
  'kill-worker': 'Worker killed mid-task; the next worker takes over the lease',
  'stale-fence': 'A late call with the old fence is refused',
  'unknown-outcome': 'An effect cut off by the crash is reconciled with the real system',
  'duplicate-effect': 'No side effect ran twice',
};

/** Remove every secret value present in this process's environment from a text. */
function redact(text: string): string {
  let t = text;
  for (const [k, v] of Object.entries(process.env)) {
    if (v && v.length >= 8 && /KEY|TOKEN|SECRET|PASSWORD/i.test(k)) t = t.split(v).join('***');
  }
  return t;
}

/**
 * A failure message as published: secrets removed, links removed (provider errors can carry account
 * names and checkout links), and this machine's repository path removed.
 */
function scrub(text: string): string {
  const root = ROOT.replace(/[\\/]+$/, '');
  return redact(text)
    .replace(/https?:\/\/\S+/g, '<link removed>')
    .split(root).join('.')
    .split(root.replace(/\//g, '\\')).join('.');
}

function git(args: string[]): Promise<string> {
  return new Promise((res) => {
    const c = spawn('git', args, { cwd: ROOT, windowsHide: true });
    let o = '';
    c.stdout.on('data', (d) => (o += d));
    c.on('error', () => res(''));
    c.on('exit', () => res(o.trim()));
  });
}

async function runSuite(): Promise<number> {
  const env = { ...process.env, HENNESEY_VERIFY: process.env.HENNESEY_VERIFY || 'all', HENNESEY_VERIFY_OUT: OUT };
  const args = ['vitest', 'run', 'tests/verification', 'packages/integrations/test/verify', '--reporter=default', '--reporter=json', `--outputFile.json=${join(OUT, 'vitest.json')}`, '--no-file-parallelism'];
  return new Promise((res) => {
    const c = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', args, { cwd: ROOT, env, stdio: 'inherit', shell: process.platform === 'win32' });
    c.on('exit', (code) => res(code ?? 1));
  });
}

type Scenario = { id: string; title: string; status: 'passed' | 'failed' | 'skipped'; ms: number | null };
type Entry = {
  id: string;
  name: string;
  status: 'verified' | 'failing' | 'not_run';
  at: string;
  commit: string;
  run_url: string | null;
  log: string | null;
  source: 'github-actions' | 'local';
  pairing: string | null;
  runtime: string | null;
  model: string | null;
  scenarios: Scenario[];
  reason: string | null;
  notes: string[];
  last_attempt?: { at: string; status: 'not_run'; reason: string };
};

const code = REPORT_ONLY ? 0 : await runSuite();
const report = existsSync(join(OUT, 'vitest.json')) && readFileSync(join(OUT, 'vitest.json'), 'utf8').trim() ? JSON.parse(readFileSync(join(OUT, 'vitest.json'), 'utf8')) : { testResults: [] };
const metaLines = existsSync(join(OUT, 'meta.jsonl')) ? readFileSync(join(OUT, 'meta.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const metaFor = (id: string) => Object.assign({}, ...metaLines.filter((m) => m.id === id)) as { pairing?: string; runtime?: string; model?: string | null; blocked?: string | null; notes?: string[] };
const commit = await git(['rev-parse', 'HEAD']);
const runUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;
const source = process.env.GITHUB_ACTIONS ? 'github-actions' : 'local';

const byId = new Map<string, { scenarios: Scenario[]; failures: string[] }>();
for (const file of report.testResults ?? []) {
  for (const t of file.assertionResults ?? []) {
    const d = (t.ancestorTitles ?? []).find((x: string) => x.startsWith('verify '));
    if (!d) continue;
    const id = d.slice('verify '.length);
    const sid = String(t.title).split(':')[0];
    if (!(sid in SCENARIO_TITLES)) continue;
    const e = byId.get(id) ?? { scenarios: [], failures: [] };
    e.scenarios.push({ id: sid, title: SCENARIO_TITLES[sid], status: t.status === 'passed' ? 'passed' : t.status === 'failed' ? 'failed' : 'skipped', ms: typeof t.duration === 'number' ? Math.round(t.duration) : null });
    if (t.status === 'failed') e.failures.push(`${sid}: ${scrub(String((t.failureMessages ?? [])[0] ?? '')).split('\n')[0].slice(0, 300)}`);
    byId.set(id, e);
  }
}

const previous: Entry[] = MERGE && existsSync(MERGE) ? (JSON.parse(readFileSync(MERGE, 'utf8')).integrations ?? []) : [];
// The run's own start: the first line of its log (so --report-only keeps the date the run happened).
const firstLog = existsSync(join(OUT, 'log.txt')) ? /^(\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(readFileSync(join(OUT, 'log.txt'), 'utf8'))?.[1] : undefined;
const at = REPORT_ONLY && firstLog ? firstLog : now.toISOString();
const entries: Entry[] = [];
for (const id of Object.keys(NAMES)) {
  const m = metaFor(id);
  const r = byId.get(id);
  const prev = previous.find((p) => p.id === id);
  if (m.blocked || !r || r.scenarios.every((s) => s.status === 'skipped')) {
    const reason = m.blocked ?? 'not requested in this run';
    // Not requested: the previous result stands as it was. Blocked: a passing result stays (it turns
    // gray after 30 days), but a failing one does not outlive a run that could not check it.
    if (prev && !m.blocked && !m.pairing) entries.push(prev);
    else if (prev?.status === 'verified') entries.push({ ...prev, last_attempt: { at, status: 'not_run', reason } });
    else entries.push({ id, name: NAMES[id], status: 'not_run', at, commit, run_url: runUrl, log: null, source, pairing: m.pairing ?? null, runtime: m.runtime ?? null, model: m.model ?? null, scenarios: [], reason, notes: m.notes ?? [] });
    continue;
  }
  const order = Object.keys(SCENARIO_TITLES);
  const scenarios = r.scenarios.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const ok = scenarios.length === order.length && scenarios.every((s) => s.status === 'passed');
  entries.push({
    id,
    name: NAMES[id],
    status: ok ? 'verified' : 'failing',
    at,
    commit,
    run_url: runUrl,
    log: LOG_NAME,
    source,
    pairing: m.pairing ?? null,
    runtime: m.runtime ?? null,
    model: m.model ?? null,
    scenarios,
    reason: ok ? null : r.failures.join(' | ') || 'not every scenario ran',
    notes: m.notes ?? [],
  });
}

const result = { version: 1, generated_at: at, integrations: entries };
writeFileSync(join(OUT, 'verification.json'), JSON.stringify(result, null, 2) + '\n');

const summary = entries
  .map((e) => `${e.name.padEnd(18)} ${e.last_attempt ? `not run (${e.last_attempt.reason}); keeps ${e.status} from ${e.at.slice(0, 10)}` : e.status}${e.pairing ? `  [${e.pairing}]` : ''}${e.reason && !e.last_attempt ? `  ${e.reason}` : ''}`)
  .join('\n');
const header = `Hennesey verification run\nDate: ${at}\nCommit: ${commit}\nSource: ${source}${runUrl ? ` (${runUrl})` : ''}\nScenarios: ${Object.keys(SCENARIO_TITLES).join(', ')}\n\n`;
const body = existsSync(join(OUT, 'log.txt')) ? readFileSync(join(OUT, 'log.txt'), 'utf8') : '';
writeFileSync(join(OUT, LOG_NAME), redact(`${header}${body}\nRESULTS\n${summary}\n`));
console.log(`\n${summary}\n\nwrote ${join(OUT, 'verification.json')} and ${join(OUT, LOG_NAME)}`);
process.exit(code === 0 && entries.every((e) => e.status !== 'failing') ? 0 : 1);
