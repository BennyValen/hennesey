/**
 * `hennesey init`: from an empty folder to a first event in the dashboard, with no key copied by hand.
 *
 *   detect the stack -> sign in through the browser (device code) -> write HENNESEY_URL/HENNESEY_API_KEY to
 *   .env.local (and .gitignore it) -> install the SDK -> add one example -> send a first event -> open the dashboard
 *
 * Idempotent: running it again reuses the key in .env.local, never duplicates .gitignore lines, never
 * overwrites an existing example, and replaces (not appends) its section in agent instruction files.
 * Non-interactive with --yes or CI=1. --json prints one machine-readable result (human text goes to stderr).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { c, type Out } from '../ui.js';
import { CliError, EXIT } from '../exit.js';

export const DEFAULT_CLOUD_URL = 'https://hennesey-udsr.vercel.app';
export const LOCAL_URL = 'http://127.0.0.1:7070';
export const LOCAL_KEY = 'hk_local_dev_key_not_secret';

export type Stack = { language: 'node' | 'python' | 'unknown'; framework: 'next' | 'express' | 'none' | 'unknown'; packageManager: 'pnpm' | 'yarn' | 'bun' | 'npm' | 'uv' | 'pip' | null; hasSdk: boolean };

export interface InitOptions {
  dir: string;
  yes?: boolean;
  local?: boolean;
  agents?: boolean;
  install?: boolean;
  browser?: boolean;
  url?: string;
  projectName?: string;
  /** Called with the user code when sign-in starts (tests approve it programmatically). */
  onCode?: (c: { user_code: string; verification_uri_complete: string }) => void | Promise<void>;
  out: Out;
  fetch?: typeof fetch;
}

export interface InitResult {
  ok: boolean;
  stack: Stack;
  url: string;
  project_id: string | null;
  project_name: string | null;
  key_source: 'existing' | 'device' | 'local';
  env_file: string;
  gitignore_updated: boolean;
  sdk_installed: 'already' | 'installed' | 'skipped' | 'failed';
  example_file: string | null;
  agent_files: string[];
  first_event: { ok: boolean; via: 'example' | 'api'; ms: number; detail?: string };
  dashboard_url: string | null;
  elapsed_ms: number;
}

// ------------------------------------------------------------------ helpers

export function detectStack(dir: string): Stack {
  const has = (f: string) => existsSync(join(dir, f));
  if (has('package.json')) {
    let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
    try {
      pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    } catch {
      /* unreadable package.json: treat as plain node */
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return {
      language: 'node',
      framework: deps.next ? 'next' : deps.express ? 'express' : 'none',
      packageManager: has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm',
      hasSdk: Boolean(deps.hennesey),
    };
  }
  if (has('pyproject.toml') || has('requirements.txt')) {
    const text = ['pyproject.toml', 'requirements.txt'].filter(has).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    return { language: 'python', framework: 'none', packageManager: has('uv.lock') ? 'uv' : 'pip', hasSdk: /^\s*["']?hennesey\b/m.test(text) };
  }
  return { language: 'unknown', framework: 'unknown', packageManager: null, hasSdk: false };
}

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Set keys in a dotenv file, replacing existing lines and keeping everything else. */
export function upsertEnv(file: string, values: Record<string, string>): void {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  for (const [k, v] of Object.entries(values)) {
    const i = lines.findIndex((l) => new RegExp(`^\\s*${k}\\s*=`).test(l));
    if (i >= 0) lines[i] = `${k}=${v}`;
    else lines.push(`${k}=${v}`);
  }
  writeFileSync(file, lines.filter((l, i, a) => !(l === '' && i === a.length - 1)).join('\n') + '\n');
}

export function ensureGitignore(dir: string, entry: string): boolean {
  const file = join(dir, '.gitignore');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (text.split(/\r?\n/).some((l) => l.trim() === entry || l.trim() === `/${entry}`)) return false;
  writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${entry}\n`);
  return true;
}

const AGENT_RULES = `<!-- hennesey:start (managed by \`hennesey init --agents\`; edits inside are replaced) -->
## Hennesey rules for coding agents

- Wrap every external side effect (payments, emails, HTTP POST/PUT/PATCH/DELETE, database writes made for the agent, sandbox writes) in \`run.effect(name, params, fn, { idempotencyKey })\` (Python: \`run.effect(name, params, fn, idempotency_key=...)\`).
- Derive idempotency keys from the work item (order id, ticket id). Never use random values or timestamps.
- Always carry the lease version: do sandbox work through the run (\`run.exec\`, \`run.writeFile\`), not the provider SDK directly.
- Never retry an effect whose outcome is \`unknown\` without reconciling it first (\`run.reconcile\`, or resolve it in the dashboard).
- On \`LeaseLost\`, stop acting immediately. Every error has \`why\`, \`fix\` and \`retry_safe\`; follow \`fix\`.
- Read the key only from the HENNESEY_API_KEY environment variable. Never put it in code, logs or prompts.
- Docs: ${DEFAULT_CLOUD_URL}/docs (add .md for markdown) · errors: ${DEFAULT_CLOUD_URL}/docs/errors
<!-- hennesey:end -->`;

/** Write or update the managed Hennesey section in AGENTS.md, CLAUDE.md (if present) and Cursor rules. */
export function writeAgentFiles(dir: string): string[] {
  const written: string[] = [];
  const upsertSection = (file: string, create: boolean, header = '') => {
    const path = join(dir, file);
    if (!existsSync(path) && !create) return;
    const text = existsSync(path) ? readFileSync(path, 'utf8') : header;
    const re = /<!-- hennesey:start[\s\S]*?<!-- hennesey:end -->/;
    const next = re.test(text) ? text.replace(re, AGENT_RULES) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text ? '\n' : ''}${AGENT_RULES}\n`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
    written.push(file);
  };
  upsertSection('AGENTS.md', true, '# Agent instructions\n');
  upsertSection('CLAUDE.md', false);
  upsertSection('.cursor/rules/hennesey.mdc', true, '---\ndescription: Hennesey rules (leases, journaled effects, approvals)\nalwaysApply: true\n---\n');
  return written;
}

const EXAMPLE_JS = `// Hennesey example (added by \`hennesey init\`). Run: node hennesey.example.mjs
// Reads HENNESEY_URL and HENNESEY_API_KEY from .env.local. Safe to run many times.
import { readFileSync } from 'node:fs';
import { Hennesey } from 'hennesey';

for (const line of (() => { try { return readFileSync('.env.local', 'utf8').split(/\\r?\\n/); } catch { return []; } })()) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}

const hn = new Hennesey({ config: false }); // sandbox: a local folder (.hennesey/sandboxes); swap in E2B, Daytona, Sprites or Docker later
const run = await hn.startRun();
// Written down before it runs; running this again with the same key returns the recorded result.
const greeting = await run.effect('say-hello', { to: 'world' }, async (p) => \`hello, \${p.to}\`, { idempotencyKey: \`\${run.id}:hello\` });
console.log(greeting, '· run', run.id);
await run.complete();
`;

const EXAMPLE_PY = `# Hennesey example (added by \`hennesey init\`). Run: python hennesey_example.py
# Reads HENNESEY_URL and HENNESEY_API_KEY from .env.local. Safe to run many times.
import os
from pathlib import Path

for line in (Path(".env.local").read_text().splitlines() if Path(".env.local").exists() else []):
    if "=" in line and not line.strip().startswith("#"):
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())

from hennesey import Hennesey

hn = Hennesey()
run = hn.start_run()
greeting = run.effect("say-hello", {"to": "world"}, lambda p: f"hello, {p['to']}", idempotency_key=f"{run.id}:hello")
print(greeting, "· run", run.id)
run.complete()
`;

function openBrowser(url: string): void {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '""', url] : [url];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch {
    /* the URL is printed anyway */
  }
}

async function confirm(question: string, o: InitOptions): Promise<boolean> {
  if (o.yes || process.env.CI || !process.stdin.isTTY) return true;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const a = (await rl.question(`${question} [Y/n] `)).trim().toLowerCase();
  rl.close();
  return a === '' || a === 'y' || a === 'yes';
}

// ------------------------------------------------------------------ the command

export async function runInitProject(o: InitOptions): Promise<InitResult> {
  const t0 = Date.now();
  const f = o.fetch ?? fetch;
  const say = o.out;
  const dir = o.dir;
  const stack = detectStack(dir);
  say(c.bold('Hennesey init'));
  say(c.dim(`  ${stack.language === 'unknown' ? 'no package.json or pyproject.toml found' : `${stack.language}${stack.framework !== 'none' ? ` (${stack.framework})` : ''}, ${stack.packageManager}`}`));

  // 1. Credentials: reuse, local, or device sign-in.
  const envFile = join(dir, '.env.local');
  const existing = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
  let url = (o.url ?? (o.local ? LOCAL_URL : existing.HENNESEY_URL || process.env.HENNESEY_URL || DEFAULT_CLOUD_URL)).replace(/\/+$/, '');
  let apiKey: string;
  let projectId: string | null = null;
  let projectName: string | null = null;
  let keySource: InitResult['key_source'];
  if (o.local) {
    apiKey = LOCAL_KEY;
    keySource = 'local';
  } else if (existing.HENNESEY_API_KEY && existing.HENNESEY_URL && (!o.url || o.url.replace(/\/+$/, '') === existing.HENNESEY_URL.replace(/\/+$/, ''))) {
    apiKey = existing.HENNESEY_API_KEY;
    url = existing.HENNESEY_URL.replace(/\/+$/, '');
    keySource = 'existing';
    say(`${c.green('✓')} Using the key already in .env.local`);
  } else {
    keySource = 'device';
    let start: { device_code: string; user_code: string; verification_uri_complete: string; interval: number; expires_in: number };
    try {
      const r = await f(`${url}/v1/device/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client: `hennesey init (${hostname().slice(0, 40)})` }) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      start = (await r.json()) as typeof start;
    } catch (e) {
      throw new CliError(`Cannot reach ${url} to sign in (${(e as Error).message}).`, EXIT.NETWORK, `Check your network, or use --local to run without an account (then \`npx @hennesey/cli dev\`).`);
    }
    say('');
    say(`  Your sign-in code: ${c.bold(start.user_code)}`);
    say(`  Approve it here:   ${start.verification_uri_complete}`);
    say('');
    if (o.browser !== false && !process.env.CI) openBrowser(start.verification_uri_complete);
    await o.onCode?.({ user_code: start.user_code, verification_uri_complete: start.verification_uri_complete });
    const deadline = Date.now() + start.expires_in * 1000;
    for (;;) {
      await new Promise((r) => setTimeout(r, Math.max(250, start.interval * 1000)));
      const r = await f(`${url}/v1/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: start.device_code }) }).catch(() => null);
      const body = r && r.ok ? ((await r.json()) as { status: string; api_key?: string; project_id?: string; project_name?: string }) : { status: 'pending' };
      if (body.status === 'approved' && body.api_key) {
        apiKey = body.api_key;
        projectId = body.project_id ?? null;
        projectName = body.project_name ?? null;
        say(`${c.green('✓')} Signed in. Project ${c.bold(projectName ?? projectId ?? '')}`);
        break;
      }
      if (body.status === 'denied') throw new CliError('The sign-in was denied in the browser.', EXIT.AUTH, 'Run `npx @hennesey/cli init` again and approve the code.');
      if (body.status === 'expired' || Date.now() > deadline) throw new CliError('The sign-in code expired before it was approved.', EXIT.TIMEOUT, 'Run `npx @hennesey/cli init` again; codes last 10 minutes.');
    }
  }

  // 2. .env.local and .gitignore (the key never goes anywhere else).
  upsertEnv(envFile, { HENNESEY_URL: url, HENNESEY_API_KEY: apiKey });
  const gitignoreUpdated = ensureGitignore(dir, '.env.local');
  say(`${c.green('✓')} Wrote HENNESEY_URL and HENNESEY_API_KEY to .env.local${gitignoreUpdated ? ' (added to .gitignore)' : ''}`);

  // 3. Install the SDK.
  let sdk: InitResult['sdk_installed'] = stack.hasSdk ? 'already' : 'skipped';
  if (!stack.hasSdk && stack.language !== 'unknown' && o.install !== false) {
    const cmd: Record<string, [string, string[]]> = {
      pnpm: ['pnpm', ['add', 'hennesey']],
      yarn: ['yarn', ['add', 'hennesey']],
      bun: ['bun', ['add', 'hennesey']],
      npm: ['npm', ['install', 'hennesey']],
      uv: ['uv', ['add', 'hennesey']],
      pip: ['python', ['-m', 'pip', 'install', 'hennesey']],
    };
    const [bin, args] = cmd[stack.packageManager ?? 'npm'];
    if (await confirm(`Install the SDK with \`${bin} ${args.join(' ')}\`?`, o)) {
      say(c.dim(`  ${bin} ${args.join(' ')}`));
      const r = spawnSync(bin, args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], shell: process.platform === 'win32', encoding: 'utf8' });
      sdk = r.status === 0 ? 'installed' : 'failed';
      say(sdk === 'installed' ? `${c.green('✓')} Installed hennesey` : `${c.yellow('!')} Could not install hennesey (${(r.stderr ?? '').trim().split('\n').pop() ?? 'unknown error'}). Install it yourself, then run init again.`);
    }
  }

  // 4. One example (never overwrites).
  let example: string | null = null;
  if (stack.language === 'node' || stack.language === 'python') {
    const name = stack.language === 'node' ? 'hennesey.example.mjs' : 'hennesey_example.py';
    example = name;
    if (!existsSync(join(dir, name))) {
      writeFileSync(join(dir, name), stack.language === 'node' ? EXAMPLE_JS : EXAMPLE_PY);
      say(`${c.green('✓')} Added ${name}`);
    }
  }

  // 5. Agent instruction files.
  const agentFiles = o.agents ? writeAgentFiles(dir) : [];
  if (agentFiles.length) say(`${c.green('✓')} Wrote Hennesey rules to ${agentFiles.join(', ')}`);

  // 6. First event: run the example when the SDK is there, otherwise one lease call.
  const e0 = Date.now();
  let first: InitResult['first_event'];
  const canRunExample = example && (sdk === 'installed' || sdk === 'already') && stack.language === 'node';
  if (canRunExample) {
    // Async on purpose: never block this process's event loop while the example talks to the control plane.
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [example!], { cwd: dir, env: { ...process.env, HENNESEY_URL: url, HENNESEY_API_KEY: apiKey } });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill(), 60_000);
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });
    const errLine = r.stderr.split('\n').find((l) => /Error|error:/.test(l)) ?? r.stderr.trim().split('\n').pop();
    first = { ok: r.status === 0, via: 'example', ms: Date.now() - e0, detail: (r.status === 0 ? r.stdout.trim().split('\n').pop() : errLine)?.trim() };
  } else {
    try {
      const h = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
      const runId = `init-${Date.now().toString(36)}`;
      const a = await f(`${url}/v1/leases`, { method: 'POST', headers: h, body: JSON.stringify({ sandbox_id: `sbx-${runId}`, provider: 'mock', worker_id: 'hennesey-init', agent_run_id: runId, ttl_ms: 30_000 }) });
      const body = (await a.json()) as { lease?: { lease_id: string; version: number }; error?: { message: string; fix?: string } };
      if (!a.ok || !body.lease) throw new Error(body.error ? `${body.error.message}${body.error.fix ? ` Fix: ${body.error.fix}` : ''}` : `HTTP ${a.status}`);
      await f(`${url}/v1/leases/${body.lease.lease_id}/release`, { method: 'POST', headers: h, body: JSON.stringify({ worker_id: 'hennesey-init', version: body.lease.version }) });
      first = { ok: true, via: 'api', ms: Date.now() - e0 };
    } catch (e) {
      first = { ok: false, via: 'api', ms: Date.now() - e0, detail: (e as Error).message };
    }
  }
  say(first.ok ? `${c.green('✓')} First event sent (${first.ms} ms, via ${first.via === 'example' ? example : 'a lease call'})` : `${c.red('✗')} First event failed: ${first.detail ?? 'unknown error'}`);

  // 7. Dashboard.
  const dashboard = o.local ? null : `${url}/app${projectId ? `?project=${projectId}` : ''}`;
  if (dashboard) {
    say(`  Dashboard: ${dashboard}`);
    if (o.browser !== false && !process.env.CI && keySource === 'device') openBrowser(dashboard);
  } else say(c.dim('  Local mode: start the control plane with `npx @hennesey/cli dev` if it is not running.'));

  const result: InitResult = {
    ok: first.ok,
    stack,
    url,
    project_id: projectId,
    project_name: projectName,
    key_source: keySource,
    env_file: '.env.local',
    gitignore_updated: gitignoreUpdated,
    sdk_installed: sdk,
    example_file: example,
    agent_files: agentFiles,
    first_event: first,
    dashboard_url: dashboard,
    elapsed_ms: Date.now() - t0,
  };
  say(first.ok ? c.green(`\nDone in ${(result.elapsed_ms / 1000).toFixed(1)} s.`) : c.yellow('\nSet up, but the first event did not arrive. Run `npx @hennesey/cli doctor` to see why.'));
  return result;
}
