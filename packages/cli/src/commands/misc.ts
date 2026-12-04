import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startLocalControlPlane } from '@hennesey/local-server/node';
import { CONFIG_FILENAME, Hennesey, loadConfig, type Approval, type JournalEntry, type SandboxLease } from 'hennesey';
import { ago, c, emptyHint, heading, info, ok, stateColor, table, warn, type Out } from '../ui.js';

export const CONFIG_TEMPLATE = `# Hennesey configuration. Works unchanged in local and cloud mode:
# switch by setting HENNESEY_URL (unset = local \`hennesey dev\`).
control_plane:
  url: \${HENNESEY_URL:-http://127.0.0.1:7070}
  api_key: \${HENNESEY_API_KEY:-hk_local_dev_key_not_secret}

sandbox:
  provider: local          # local | mock | docker | e2b | fly
  # workspace_path: /workspace

providers:
  local:
    root: .hennesey/sandboxes
  e2b:
    api_key: \${E2B_API_KEY:-}
  fly:
    token: \${SPRITES_TOKEN:-}

failover:
  providers: [local]       # where to move a run if its sandbox or provider dies
  health_check_interval: 5s
  failures_before_failover: 2

lease:
  ttl: 20s
  heartbeat_interval: 10s
  transfer_grace_period: 30s

workspaces:
  default:
    merge_policy: block-and-notify   # last-write-wins | block-and-notify | three-way-text-merge | custom

policies:
  - action: deploy.production
    approvers: [role:admin]
    quorum: 2
    expires_in: 1h
    on_deny:
      compensate: { since_checkpoint: before-deploy }
  - action: payment.*
    approvers: [alice, role:finance]
    quorum: 1
    expires_in: 30m

users:
  alice: { roles: [admin, finance] }
  bob: { roles: [admin] }

notifications:
  webhook_url: \${HENNESEY_WEBHOOK_URL:-}   # Slack-compatible incoming webhook (optional)

snapshots:
  retain: 5
  max_age: 7d

dev:
  port: 7070
  data_dir: .hennesey/dev
`;

export function runInit(out: Out, dir = process.cwd(), force = false): string {
  const file = resolve(dir, CONFIG_FILENAME);
  if (existsSync(file) && !force) {
    out(warn(`${file} already exists (use --force to overwrite)`));
    return file;
  }
  writeFileSync(file, CONFIG_TEMPLATE);
  out(ok(`Wrote ${file}`));
  return file;
}

export async function runDev(out: Out, o: { config?: string; port?: number; host?: string; dataDir?: string; reset?: boolean; memory?: boolean }) {
  const cfg = loadConfig(o.config);
  const port = o.port ?? cfg.dev.port;
  const host = o.host ?? cfg.dev.host;
  const dataDir = o.memory ? null : resolve(o.dataDir ?? cfg.dev.data_dir);
  let cp;
  try {
    cp = await startLocalControlPlane({ port, host, dataDir, reset: o.reset, apiKey: cfg.control_plane.url.includes('127.0.0.1') || cfg.control_plane.url.includes('localhost') ? cfg.control_plane.api_key : undefined });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error(`Port ${port} is already in use. Is another \`hennesey dev\` running? Use --port to pick another one.`, { cause: e });
    }
    throw e;
  }
  const hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: o.config ?? (cfg.source ? cfg.source : false) });
  let synced = 0;
  if (cfg.policies.length) {
    await hn.syncPolicies();
    synced = cfg.policies.length;
  }
  out();
  out(`${c.bold(c.cyan('HENNESEY'))} local control plane is running`);
  out();
  out(`  URL        ${c.bold(cp.url)}`);
  out(`  API key    ${c.bold(cp.apiKey)} ${c.dim('(local dev key; not a secret)')}`);
  out(`  Database   ${dataDir ? `${dataDir} ${c.dim('(PGlite: real Postgres in WebAssembly)')}` : c.dim('in-memory')}`);
  out(`  Config     ${cfg.source ?? c.dim('defaults (no hennesey.config.yaml)')}`);
  out(`  Policies   ${synced} synced`);
  out();
  out(c.dim('  Point your agents at it (this is the default in local mode):'));
  out(`    HENNESEY_URL=${cp.url}`);
  out();
  out(c.dim('  Try: `hennesey demo` in another terminal (it uses its own in-memory control plane),'));
  out(c.dim('       `hennesey status`, `hennesey doctor`. Press Ctrl+C to stop.'));
  return cp;
}

function client(o: { config?: string }): Hennesey {
  return new Hennesey({ config: o.config });
}

export async function runStatus(out: Out, o: { config?: string }) {
  const hn = client(o);
  const h = await hn.health();
  const me = await hn.whoami();
  const leases = await hn.leases({ state: 'active' });
  const runs = (await hn.http.request<{ runs: Array<{ run_id: string; status: string; updated_at: string }> }>('GET', '/v1/runs', { query: { limit: 10 } })).runs;
  const approvals = await hn.listApprovals({ state: 'pending' });
  out(`${c.bold('Control plane')}  ${hn.http.baseUrl}  ${h.ok ? c.green('healthy') : c.red('unhealthy')}  ${c.dim(`project ${me.project_id} · protocol ${me.protocol}`)}`);
  out(`${c.bold('Active leases')}  ${leases.length}    ${c.bold('Pending approvals')}  ${approvals.length}`);
  out();
  out(c.bold('Recent runs'));
  out(table(runs.map((r) => [r.run_id, stateColor(r.status), ago(r.updated_at)]), ['RUN', 'STATUS', 'UPDATED']));
  if (approvals.length) {
    out();
    out(c.bold('Waiting for approval'));
    out(approvalTable(approvals));
  }
  return { url: hn.http.baseUrl, healthy: h.ok, health: h, project_id: me.project_id, protocol: me.protocol, active_leases: leases, recent_runs: runs, pending_approvals: approvals };
}

export function leaseTable(leases: SandboxLease[]): string {
  return table(
    leases.map((l) => [l.lease_id, `${l.provider}/${l.sandbox_id}`, l.owner.agent_run_id, l.owner.worker_id, stateColor(l.state), `v${l.version}`, l.state === 'active' ? ago(l.owner.expires_at) : '-']),
    ['LEASE', 'SANDBOX', 'RUN', 'WORKER', 'STATE', 'VER', 'EXPIRES'],
  );
}

export async function runLeases(out: Out, o: { config?: string; run?: string; state?: string }) {
  const leases = await client(o).leases({ runId: o.run, state: o.state });
  const active = leases.filter((l) => l.state === 'active' || l.state === 'transferring').length;
  out(heading('Leases', `${active} active · ${leases.length} total`));
  out(leases.length ? leaseTable(leases) : emptyHint('No leases yet.', 'A lease appears while a worker owns a sandbox: when your agent calls startRun().', 'https://hennesey-udsr.vercel.app/docs/quickstart'));
  return { leases };
}

export function journalTable(entries: JournalEntry[]): string {
  return table(
    entries.map((e) => [
      String(e.seq),
      e.name.length > 40 ? `${e.name.slice(0, 39)}…` : e.name,
      e.effect_type,
      stateColor(e.state) + (e.irreversible ? c.red(' irreversible') : ''),
      e.idempotency_key ?? c.dim('-'),
      e.resolved_by ?? c.dim('-'),
      String(e.attempts),
    ]),
    ['#', 'EFFECT', 'TYPE', 'STATE', 'IDEMPOTENCY KEY', 'RESOLVED BY', 'TRIES'],
  );
}

export async function runJournal(out: Out, runId: string, o: { config?: string; state?: string }) {
  const entries = await client(o).journal(runId, { state: o.state });
  out(heading(`Journal for ${runId}`, `${entries.length} effect${entries.length === 1 ? '' : 's'}`));
  out(entries.length ? journalTable(entries) : emptyHint('No effects in this run yet.', 'Effects appear when the agent calls run.effect(); each is recorded before and after it runs.'));
  const unknown = entries.filter((e) => e.state === 'unknown');
  if (unknown.length) out(`\n${warn(`${unknown.length} effect(s) with unknown outcome. A worker resuming this run will reconcile them.`)}`);
  return { run_id: runId, entries, unknown_count: unknown.length };
}

export function approvalTable(approvals: Approval[]): string {
  return table(
    approvals.map((a) => [a.approval_id, a.action, a.run_id, stateColor(a.state), `${a.approvals.length}/${a.quorum}`, a.approvers.join(', '), a.state === 'pending' ? ago(a.expires_at) : '-']),
    ['APPROVAL', 'ACTION', 'RUN', 'STATE', 'VOTES', 'APPROVERS', 'EXPIRES'],
  );
}

export async function runApprovals(out: Out, o: { config?: string; state?: string; run?: string }) {
  const approvals = await client(o).listApprovals({ state: o.state, runId: o.run });
  out(heading('Approvals', `${approvals.filter((a) => a.state === 'pending').length} waiting`));
  out(approvals.length ? approvalTable(approvals) : emptyHint('No approvals.', 'When an agent asks for an action a policy covers, it appears here.'));
  return { approvals };
}

export async function runVote(out: Out, kind: 'approve' | 'deny' | 'revoke', id: string, o: { config?: string; token?: string; reason?: string }) {
  const token = o.token ?? process.env.HENNESEY_APPROVER_TOKEN;
  if (!token) {
    throw new Error('Votes need a token. On the local server (hennesey dev) pass --token <the project key>: it is the single local approver. On the hosted service set HENNESEY_APPROVER_TOKEN (or pass --token hka_...); an admin creates one with `hennesey approvers create --user <you>`.');
  }
  const hn = client(o);
  const me = await new Hennesey({ url: hn.http.baseUrl, apiKey: token, config: false }).whoami();
  const before = (await new Hennesey({ url: hn.http.baseUrl, apiKey: token, config: false }).http.request<{ approval: Approval }>('GET', `/v1/approvals/${id}`)).approval;
  if (before.action.startsWith('hennesey.reconcile.')) {
    out(info(`This approval asks whether an effect happened: ${c.bold(String((before.context as { question?: string })?.question ?? ''))}`));
    out(c.dim(`  approve = "yes, it happened"   deny = "no, it did not happen"`));
  }
  const a = kind === 'approve' ? await hn.approve(id, token, o.reason) : kind === 'deny' ? await hn.deny(id, token, o.reason) : await hn.revoke(id, token, o.reason);
  const who = (me as { approver?: { user_id: string } }).approver?.user_id ?? 'you';
  out(ok(`${kind === 'approve' ? 'Approved' : kind === 'deny' ? 'Denied' : 'Revoked'} ${c.bold(a.action)} as ${who} (verified): now ${stateColor(a.state)} (${a.approvals.length}/${a.quorum} approvals)`));
  return { approval: a, voter: who };
}

export async function runApproversCreate(out: Out, o: { config?: string; user: string; roles?: string; label?: string; webhook?: string }) {
  const roles = (o.roles ?? '').split(',').map((r) => r.trim()).filter(Boolean);
  const { approver, token } = await client(o).createApprover({ userId: o.user, roles, label: o.label, webhookUrl: o.webhook });
  out(ok(`Created approver ${c.bold(approver.approver_id)} for user ${c.bold(approver.user_id)}${roles.length ? ` with roles ${roles.join(', ')}` : ''}`));
  out(`  Approver token: ${c.bold(token)}`);
  out(c.dim('  Shown ONCE (only a hash is stored). Give it to that person privately; they set HENNESEY_APPROVER_TOKEN.'));
  if (approver.webhook_url) out(c.dim('  Their personal webhook will receive single-use one-click approve/deny links.'));
  return { approver, token };
}

export async function runApproversList(out: Out, o: { config?: string }) {
  const list = await client(o).listApprovers();
  out(table(list.map((a) => [a.approver_id, a.user_id, a.roles.join(',') || c.dim('-'), `${a.token_prefix}…`, a.webhook_url ? 'yes' : c.dim('no'), a.revoked_at ? c.red('revoked') : c.green('active')]), ['APPROVER', 'USER', 'ROLES', 'TOKEN', 'LINKS', 'STATE']));
  return { approvers: list };
}

export async function runApproversRevoke(out: Out, id: string, o: { config?: string }) {
  const hn = client(o);
  const list = await hn.listApprovers();
  const targets = list.filter((a) => (a.approver_id === id || a.user_id === id) && !a.revoked_at);
  if (targets.length === 0) throw new Error(`No active approver matches "${id}" (use an approver id or user id).`);
  for (const t of targets) {
    await hn.revokeApprover(t.approver_id);
    out(ok(`Revoked ${t.approver_id} (${t.user_id}). Their token and any links they hold stop working now.`));
  }
  return { revoked: targets.map((t) => t.approver_id) };
}

export async function runKeysList(out: Out, o: { config?: string }) {
  const keys = await client(o).listKeys();
  out(table(keys.map((k) => [k.key_id, `${k.key_prefix}…`, k.label ?? c.dim('-'), k.created_at.slice(0, 19).replace('T', ' '), k.revoked_at ? c.red('revoked') : c.green('active')]), ['KEY ID', 'PREFIX', 'LABEL', 'CREATED (UTC)', 'STATE']));
  return { keys };
}

export async function runKeysRotate(out: Out, o: { config?: string; label?: string; revokeCurrent?: boolean }) {
  const hn = client(o);
  const current = hn.config.control_plane.api_key;
  const { key } = await hn.createKey(o.label ?? 'rotated');
  let revokedOld: string | null = null;
  out(ok('Created a new API key:'));
  out(`  ${c.bold(key)}`);
  out(c.dim('  Shown ONCE. Put it in HENNESEY_API_KEY everywhere your agents run (and in Vercel if you use it there).'));
  if (o.revokeCurrent) {
    const prefix = current.slice(0, 7);
    const mine = (await hn.listKeys()).filter((k) => !k.revoked_at && k.key_prefix === prefix);
    if (mine.length === 1) {
      await new Hennesey({ url: hn.http.baseUrl, apiKey: key, config: false }).revokeKey(mine[0].key_id);
      revokedOld = mine[0].key_id;
      out(ok(`Revoked the old key ${mine[0].key_id} (${prefix}…). It stops working within about 10 seconds.`));
    } else out(info(`Could not uniquely identify the current key; revoke it yourself with \`hennesey keys revoke <key id>\`.`));
  } else {
    out(info('When everything uses the new key, revoke the old one: `hennesey keys list`, then `hennesey keys revoke <key id>`.'));
  }
  return { key, revoked_old_key_id: revokedOld };
}

export async function runKeysRevoke(out: Out, id: string, o: { config?: string }) {
  const k = await client(o).revokeKey(id);
  out(ok(`Revoked ${k.key_id} (${k.key_prefix}…). It stops working within about 10 seconds.`));
  return { key: k };
}

export async function runAudit(out: Out, o: { config?: string; run?: string }) {
  const events = await client(o).audit(o.run);
  out(table(events.map((e) => [e.created_at.replace('T', ' ').slice(0, 19), e.type, e.actor ?? c.dim('-'), e.run_id ?? c.dim('-')]), ['TIME (UTC)', 'EVENT', 'ACTOR', 'RUN']));
  return { events };
}

export async function runPoliciesSync(out: Out, o: { config?: string }) {
  const hn = client(o);
  const r = (await hn.syncPolicies()) as { version: number; policies: Array<{ name: string }> };
  out(ok(`Synced ${r.policies.length} polic${r.policies.length === 1 ? 'y' : 'ies'} (version ${r.version})`));
  return r;
}

