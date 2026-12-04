/**
 * @hennesey/cli — the `hennesey` command.
 *
 * Existing orchestrators treat the sandbox as an external side effect. We own the
 * sandbox-to-orchestrator contract. Temporal can't easily absorb this without
 * breaking their abstraction model.
 *
 * Built for people and for coding agents: every command takes --json (one object on stdout with a
 * versioned schema, see exit.ts), exit codes are documented, nothing prompts when CI=1 or --yes is set,
 * and commands are safe to repeat.
 */
import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { isHenneseyError } from 'hennesey';
import { demoWorker, runDemo } from './commands/demo.js';
import { runCleanup, runDoctor } from './commands/doctor.js';
import { runInitProject } from './commands/init.js';
import {
  runApprovals,
  runApproversCreate,
  runApproversList,
  runApproversRevoke,
  runAudit,
  runDev,
  runInit,
  runJournal,
  runKeysList,
  runKeysRevoke,
  runKeysRotate,
  runLeases,
  runPoliciesSync,
  runStatus,
  runVote,
} from './commands/misc.js';
import { startLiveView } from './commands/tui.js';
import { CliError, errorJson, EXIT, exitCodeFor, printJson } from './exit.js';
import { bad, c, stdout, type Out } from './ui.js';

export { runDemo, demoWorker, demoJob, type DemoResult, type DemoOptions } from './commands/demo.js';
export { runDoctor, runCleanup, type DoctorCheck } from './commands/doctor.js';
export { runInit, runDev, CONFIG_TEMPLATE } from './commands/misc.js';
export { runInitProject, detectStack, upsertEnv, ensureGitignore, writeAgentFiles, parseEnv, type InitResult } from './commands/init.js';
export { CLI_SCHEMA, EXIT, CliError, exitCodeFor, errorJson } from './exit.js';
export { formatEvent } from './commands/tui.js';

export const VERSION = '0.5.0';

const stderr: Out = (line = '') => process.stderr.write(`${line}\n`);
const silent: Out = () => {};

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('hennesey')
    .description('Durable sandbox leases, an intent journal, workspace conflict control and human approvals for AI agents.')
    .version(VERSION)
    .option('-c, --config <path>', 'path to hennesey.config.yaml')
    .option('--json', 'print one JSON object (schema hennesey.cli/1) on stdout; progress goes to stderr')
    .option('-y, --yes', 'never prompt (also implied by CI=1)')
    .showHelpAfterError('(run `hennesey --help` for usage; exit code 2)')
    .exitOverride((err) => {
      if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version') process.exit(0);
      throw new CliError(err.message.replace(/^error: /, ''), EXIT.USAGE, 'Check the command and options with `hennesey <command> --help`.', 'UsageError');
    });
  const cfg = () => program.opts().config as string | undefined;
  const json = () => Boolean(program.opts().json);

  /**
   * Run a command. Human mode prints tables to stdout. JSON mode suppresses them and prints the returned
   * data (or the error, with why/fix/retry_safe) as one object; the exit code says what happened.
   */
  async function act<T>(command: string, fn: (out: Out) => Promise<T> | T, exit: (data: T) => number = () => EXIT.OK, jsonOut: Out = silent): Promise<void> {
    if (!json()) {
      const data = await fn(stdout);
      process.exitCode = exit(data);
      return;
    }
    try {
      const data = await fn(jsonOut);
      printJson(command, { ok: exit(data) === EXIT.OK, data });
      process.exitCode = exit(data);
    } catch (e) {
      printJson(command, { ok: false, error: errorJson(e) });
      process.exitCode = exitCodeFor(e);
    }
  }

  program
    .command('init')
    .description('set up Hennesey in this project: sign in, write .env.local, install the SDK, add an example, send a first event')
    .option('--local', 'no account: use a local control plane (`hennesey dev`) at http://127.0.0.1:7070')
    .option('--agents', 'also write Hennesey rules to AGENTS.md, CLAUDE.md (if present) and .cursor/rules')
    .option('--url <url>', 'control plane URL (default: HENNESEY_URL or the hosted service)')
    .option('--no-install', 'do not install the SDK')
    .option('--no-browser', 'do not open a browser (print the sign-in link instead)')
    .option('--config-only', 'only write hennesey.config.yaml (the old `init`)')
    .option('--force', 'with --config-only: overwrite an existing file')
    .action(async (o) => {
      if (o.configOnly) return act('init', (out) => ({ file: runInit(out, process.cwd(), o.force) }));
      await act(
        'init',
        (out) => runInitProject({ dir: process.cwd(), yes: Boolean(program.opts().yes), local: o.local, agents: o.agents, install: o.install, browser: o.browser, url: o.url, out }),
        (r) => (r.ok ? EXIT.OK : EXIT.FAILED),
        stderr,
      );
    });

  program
    .command('dev')
    .description('start a local control plane (PGlite + local files) with a live event view. Zero accounts.')
    .option('-p, --port <port>', 'port (default 7070)', (v) => Number(v))
    .option('--host <host>', 'bind address (default 127.0.0.1)')
    .option('--data-dir <dir>', 'where to keep the local database (default .hennesey/dev)')
    .option('--memory', 'keep everything in memory (lost on exit)')
    .option('--reset', 'start from an empty database')
    .option('--no-tui', 'no live event view (just the server)')
    .action(async (o) => {
      const cp = await runDev(json() ? stderr : stdout, { config: cfg(), port: o.port, host: o.host, dataDir: o.dataDir, reset: o.reset, memory: o.memory });
      if (json()) printJson('dev', { ok: true, data: { url: cp.url, api_key: cp.apiKey } });
      const stopView = o.tui && !json() && process.stdout.isTTY ? await startLiveView({ url: cp.url, apiKey: cp.apiKey }, stdout) : () => {};
      await new Promise<void>((resolve) => {
        const stop = async () => {
          stopView();
          stdout(c.dim('\nstopping...'));
          await cp.close();
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });

  program
    .command('demo')
    .description('watch a worker die mid-payment and another recover it (no accounts needed)')
    .option('--fast', 'shorter lease timings')
    .action((o) =>
      act(
        'demo',
        async (out) => {
          const r = await runDemo({ out, fast: o.fast, animate: Boolean(process.stdout.isTTY) && !json() });
          return { charges: r.charges, emails: r.emails, zombie_rejected: r.zombieRejected, lease_events: r.leaseEvents };
        },
        (r) => (r.charges === 1 && r.zombie_rejected ? EXIT.OK : EXIT.FAILED),
      ),
    );

  program
    .command('demo-worker', { hidden: true })
    .requiredOption('--url <url>')
    .requiredOption('--key <key>')
    .requiredOption('--run <id>')
    .requiredOption('--root <dir>')
    .requiredOption('--payments <url>')
    .requiredOption('--outbox <file>')
    .requiredOption('--ttl <ms>', '', (v) => Number(v))
    .action(async (o) => {
      await demoWorker({ url: o.url, key: o.key, run: o.run, root: o.root, payments: o.payments, outbox: o.outbox, ttl: o.ttl });
    });

  program
    .command('doctor')
    .description('check config and connectivity; every problem comes with the exact fix (and fix_command in --json)')
    .option('--deep', 'also create and destroy a real sandbox with your provider')
    .option('--cleanup', 'destroy sandboxes Hennesey created that no active lease uses (all providers you have keys for)')
    .option('--dry-run', 'with --cleanup: only list what would be destroyed')
    .option('--include-active', 'with --cleanup: also destroy sandboxes that have an active lease')
    .option('--force', 'with --cleanup: proceed even if the control plane is unreachable')
    .option('--older-than <minutes>', 'with --cleanup: keep sandboxes younger than this (default 10)')
    .option('--provider <name>', 'with --cleanup: only this provider (repeatable)', (v: string, acc: string[] = []) => [...acc, v])
    .action(async (o) => {
      if (o.cleanup) {
        return act(
          'doctor',
          (out) =>
            runCleanup({ config: cfg(), dryRun: o.dryRun, includeActive: o.includeActive, force: o.force, olderThanMinutes: o.olderThan !== undefined ? Number(o.olderThan) : undefined, providers: o.provider, out }),
          (r) => (r.failed ? EXIT.FAILED : EXIT.OK),
        );
      }
      await act('doctor', (out) => runDoctor({ config: cfg(), deep: o.deep, out }), (r) => (r.ok ? EXIT.OK : EXIT.FAILED));
    });

  program.command('status').description('control plane health, active leases, recent runs, pending approvals').action(() => act('status', (out) => runStatus(out, { config: cfg() })));
  program
    .command('leases')
    .description('list sandbox leases')
    .option('--run <id>', 'only this agent run')
    .option('--state <state>', 'active | transferring | expired | released')
    .action((o) => act('leases', (out) => runLeases(out, { config: cfg(), run: o.run, state: o.state })));
  program
    .command('journal <runId>')
    .description('show the intent journal of a run')
    .option('--state <state>', 'pending | confirmed | failed | unknown | compensated')
    .action((runId, o) => act('journal', (out) => runJournal(out, runId, { config: cfg(), state: o.state })));
  program
    .command('approvals')
    .description('list approval requests')
    .option('--state <state>', 'pending | approved | denied | expired | revoked')
    .option('--run <id>')
    .action((o) => act('approvals', (out) => runApprovals(out, { config: cfg(), state: o.state, run: o.run })));
  for (const kind of ['approve', 'deny', 'revoke'] as const) {
    program
      .command(`${kind} <approvalId>`)
      .description(kind === 'approve' ? 'approve a pending request' : kind === 'deny' ? 'deny a pending request (runs the policy compensation)' : 'revoke an approval (halts the run)')
      .option('--token <hka_...>', 'your approver token (or set HENNESEY_APPROVER_TOKEN)')
      .option('--reason <text>', 'comment / reason')
      .action((id, o) => act(kind, (out) => runVote(out, kind, id, { config: cfg(), token: o.token, reason: o.reason })));
  }
  const approversCmd = program.command('approvers').description('verified approver identities (admin: uses the project API key)');
  approversCmd
    .command('create')
    .description('issue an approver token bound to a user id and roles (shown once)')
    .requiredOption('--user <id>', 'the person\'s user id, e.g. alice')
    .option('--roles <list>', 'comma-separated roles, e.g. admin,finance')
    .option('--label <text>', 'note for yourself')
    .option('--webhook <url>', 'their personal Slack-compatible webhook for one-click approval links')
    .action((o) => act('approvers create', (out) => runApproversCreate(out, { config: cfg(), user: o.user, roles: o.roles, label: o.label, webhook: o.webhook })));
  approversCmd.command('list').description('list approvers (tokens are never shown again)').action(() => act('approvers list', (out) => runApproversList(out, { config: cfg() })));
  approversCmd
    .command('revoke <approverIdOrUser>')
    .description('revoke an approver token (and their outstanding links)')
    .action((id) => act('approvers revoke', (out) => runApproversRevoke(out, id, { config: cfg() })));
  program
    .command('audit')
    .description('show the append-only audit trail')
    .option('--run <id>')
    .action((o) => act('audit', (out) => runAudit(out, { config: cfg(), run: o.run })));
  program
    .command('policies')
    .description('manage approval policies')
    .command('sync')
    .description('push policies from hennesey.config.yaml to the control plane')
    .action(() => act('policies sync', (out) => runPoliciesSync(out, { config: cfg() })));
  const keysCmd = program.command('keys').description('API keys of the hosted project you are signed in to');
  keysCmd.command('list').description('list this project\'s API keys').action(() => act('keys list', (out) => runKeysList(out, { config: cfg() })));
  keysCmd
    .command('rotate')
    .description('create a new API key (shown once); optionally revoke the current one')
    .option('--label <text>', 'label for the new key')
    .option('--revoke-current', 'revoke the key you are using now, after creating the new one')
    .action((o) => act('keys rotate', (out) => runKeysRotate(out, { config: cfg(), label: o.label, revokeCurrent: o.revokeCurrent })));
  keysCmd.command('revoke <keyIdOrPrefix>').description('revoke an API key').action((id) => act('keys revoke', (out) => runKeysRevoke(out, id, { config: cfg() })));
  return program;
}

/** Load KEY=value lines from a dotenv file into process.env (existing variables win). */
export function loadDotEnv(file = '.env'): void {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined && value !== '') process.env[m[1]] = value;
  }
}

export async function main(argv = process.argv): Promise<void> {
  loadDotEnv('.env.local'); // written by `hennesey init`
  loadDotEnv();
  const wantsJson = argv.includes('--json');
  try {
    await buildProgram().parseAsync(argv);
  } catch (e) {
    process.exitCode = exitCodeFor(e);
    if (wantsJson) {
      printJson(argv.slice(2).find((a) => !a.startsWith('-')) ?? 'hennesey', { ok: false, error: errorJson(e) });
      return;
    }
    const err = errorJson(e);
    stdout(bad(isHenneseyError(e) ? `${e.code}: ${e.message}` : (e as Error).message));
    if (err.fix) stdout(`  ${c.dim('Fix:')} ${String(err.fix)}`);
  }
}
