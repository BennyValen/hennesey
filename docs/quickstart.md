# Quickstart

This walks through Hennesey in local mode (no accounts), then shows how the same code runs against the cloud.

> **In your own project, the fastest way is one command:** `npx @hennesey/cli init`. It signs you in through the browser with a one-time code, writes `HENNESEY_URL` and `HENNESEY_API_KEY` to `.env.local` (and adds it to `.gitignore`), installs the SDK, adds an example and sends a first event (median 10.4 s in our measurement, including the npm install). Add `--local` to skip the account, `--agents` to write rules for coding agents. Working through a coding agent? Paste the [setup prompt](/setup-prompt.md) instead. See [CLI](cli.md) and [For coding agents](agents.md).

## 0. Install

You need Node.js 22.12 or newer and pnpm (`npm install -g pnpm`). For the Python SDK, Python 3.10+.

```bash
git clone https://github.com/BennyValen/hennesey.git
cd hennesey
pnpm install
pnpm build
```

## 1. See it work

```bash
pnpm hennesey demo
```

Worker A (a real separate process) writes an invoice, checkpoints, charges a card through a fake payment API, and is killed with SIGKILL after the charge but before recording it. Worker B claims the lease after it expires, restores the checkpoint, finds the charge's outcome `unknown`, re-sends it with the same idempotency key (the payment API replays the original charge instead of creating a new one), and finishes the job. Result: one charge.

## 2. Start a local control plane

```bash
pnpm hennesey dev
```

This runs the same control plane that runs on Vercel, with PGlite (real Postgres compiled to WebAssembly) instead of Supabase, storing data in `.hennesey/dev`. It prints the URL (`http://127.0.0.1:7070`) and the local API key.

Optional: create a config file with `pnpm hennesey init` (see section 6).

## 3. Your first agent (TypeScript)

```ts
import { Hennesey } from 'hennesey';

const hn = new Hennesey();
const run = await hn.startRun();
await run.writeFile('notes.md', '# plan\n', { idempotencyKey: `${run.id}:notes` });
const res = await run.effect('call-api', { q: 'hello' }, async () => callMyApi('hello'), { idempotencyKey: `${run.id}:call-api` });
await run.checkpoint('after-api');
await run.complete();
```

What happens:

- `startRun()` creates a sandbox with the configured provider (default `local`: a folder) and acquires a **lease**. The SDK heartbeats in the background. If the lease is ever lost, every call throws `LeaseLost` and the `leaseLost` event fires: stop acting.
- `effect(name, params, fn, options)` writes an **intent** to the journal, runs `fn`, then records the outcome. With an `idempotencyKey`, running it again returns the recorded outcome.
- `checkpoint(label)` uploads a portable snapshot of the workspace and records the journal position.

Run `pnpm example` to try the version in `examples/quickstart/agent.mjs`.

## 4. Surviving a crash

Start a run in one process and remember its id. If that process dies, in another process:

```ts
const run = await hn.resumeRun(runId);
console.log(run.resumeInfo);  // previous owner, checkpoint restored, unknown effects reconciled
await myJob(run);              // re-run your code: confirmed effects (same keys) are not executed again
```

`resumeRun` waits until the old lease expires, claims it (first claim wins), marks effects the dead worker left `pending` as `unknown`, restores the latest checkpoint (or fails over if the sandbox is dead), and reconciles unknown effects. Register compensators and reconcilers by name so every worker has them:

```ts
hn.registerEffect('create-invoice', {
  compensate: async (entry) => billing.void(entry.outcome.id),
  reconcile: async (entry) => (await billing.find(entry.params.orderId)) ? 'happened' : 'not_happened',
});
```

## 5. Approvals

In `hennesey.config.yaml`:

```yaml
policies:
  - action: deploy.production
    approvers: [role:admin]
    quorum: 2
    expires_in: 1h
    on_deny:
      compensate: { since_checkpoint: before-deploy }
users:
  alice: { roles: [admin] }
  bob: { roles: [admin] }
```

Push them with `pnpm hennesey policies sync` (`hennesey dev` does it on start). In the agent:

```ts
await run.checkpoint('before-deploy');
await run.requireApproval('deploy.production', { version: '1.4.2' });
```

Votes need an approver token, one per person (the project API key cannot vote). Create them once; each token is printed only once:

```bash
pnpm hennesey approvers create --user alice --roles admin   # prints hka_...
pnpm hennesey approvers create --user bob --roles admin
```

Approve from the CLI: `pnpm hennesey approvals`, then `pnpm hennesey approve <id> --token <alice's hka_ token>` and the same with Bob's token. If someone runs `hennesey deny <id> --token <token>`, the run's effects since `before-deploy` are compensated newest-first and the run ends `halted_by_policy`. Approvers created with `--webhook <url>` also receive signed one-click approve/deny links (single use, expiring) whenever an approval is requested.

## 6. Configuration

`pnpm hennesey init` writes `hennesey.config.yaml`. The same file works in local and cloud mode. Values can use `${ENV_VAR}` and `${ENV_VAR:-default}`. The key settings:

```yaml
control_plane:
  url: ${HENNESEY_URL:-http://127.0.0.1:7070}      # the one setting that switches local <-> cloud
  api_key: ${HENNESEY_API_KEY:-hk_local_dev_key_not_secret}
sandbox:
  provider: local      # local | mock | docker | e2b | fly
failover:
  providers: [local]
lease: { ttl: 20s, heartbeat_interval: 10s, transfer_grace_period: 30s }
workspaces:
  default: { merge_policy: block-and-notify }
```

Check everything with `pnpm hennesey doctor`.

## 7. Python

```bash
pip install -e packages/sdk-py
```

```python
from hennesey import Hennesey

hn = Hennesey()
run = hn.start_run()
run.effect("call-api", {"q": "hello"}, lambda p: call_my_api(p["q"]), idempotency_key=f"{run.id}:call-api")
run.checkpoint("after-api")
run.complete()
```

Everything above has a snake_case equivalent: `resume_run`, `require_approval`, `workspace(...).write`, `queue(...)`, `inbox(...)`, `register_effect`, `fan_out` / `fan_in`. The Python SDK ships `LocalAdapter` and `MockAdapter`; for other providers pass any object implementing `hennesey.adapters.SandboxAdapter`.

## 8. The hosted service

Sign up on the [hosted service](https://hennesey-udsr.vercel.app) (or run `npx @hennesey/cli init`, which signs you in and writes these for you). Then, wherever your agents run:

```bash
export HENNESEY_URL=https://hennesey-udsr.vercel.app
export HENNESEY_API_KEY=hk_...       # from the dashboard (Keys) or `hennesey init`
```

No code or config changes. `pnpm hennesey doctor` tells you if anything is wrong.
