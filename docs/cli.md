# CLI

`npx @hennesey/cli <command>` (or `pnpm hennesey <command>` inside this repository). Built for people and for coding agents: every command takes `--json`, exit codes are documented, nothing prompts when `CI=1` or `--yes` is set, and commands are safe to repeat.

## Start

```bash
npx @hennesey/cli init            # sign in, write .env.local, install the SDK, add an example, send a first event
npx @hennesey/cli init --local    # no account: use `hennesey dev` on your machine
npx @hennesey/cli init --agents   # also write Hennesey rules to AGENTS.md, CLAUDE.md and .cursor/rules
npx @hennesey/cli dev             # local control plane with a live event view (press k to kill a worker)
npx @hennesey/cli doctor --json   # what is wrong, and the exact fix command for each problem
```

`init` signs you in with a one-time code: it prints a code like `BCDF-GHJK` and opens the browser, where you approve it once. The key goes into `.env.local` (added to `.gitignore`), never into your code or your terminal history. Running `init` again reuses that key.

## Commands

| Command | What it does |
|---|---|
| `init` | Set up this project (see above). Options: `--local`, `--agents`, `--url`, `--no-install`, `--no-browser`, `--config-only` (only write `hennesey.config.yaml`) |
| `dev` | Local control plane (Postgres in WebAssembly) with a live view of lease, journal and approval events. Keys: `k` kill a worker mid-payment, `s` status, `q` quit. `--no-tui` for just the server |
| `demo` | A worker dies mid-payment; another recovers it; the card is charged once |
| `doctor` | Checks Node, config, connectivity, the key, migrations, policies, clock and providers. `--cleanup` removes sandboxes Hennesey created that nothing uses |
| `status` | Health, active leases, recent runs, pending approvals |
| `leases`, `journal <run>`, `approvals` | Read state. `audit` reads the hosted audit log |
| `approve`, `deny`, `revoke <approval>` | Vote: with your approver token on the hosted service, or with the project key on the local server (the single local approver) |
| `approvers create/list/revoke` | Approver tokens (hosted service) |
| `keys list/rotate/revoke` | API keys of your hosted project |
| `policies sync` | Push policies from `hennesey.config.yaml` |

## `--json`

Every command prints exactly one JSON object on stdout. Progress text goes to stderr.

```json
{ "schema": "hennesey.cli/1", "command": "leases", "ok": true, "data": { "leases": [] } }
{ "schema": "hennesey.cli/1", "command": "leases", "ok": false,
  "error": { "code": "Unauthorized", "message": "…", "why": "…", "fix": "…", "retry_safe": false, "docs_url": "…/docs/errors#unauthorized" } }
```

`doctor --json` returns `data.checks`, a list of `{ status: "pass" | "fail" | "warn", message, fix, fix_command }`. `fix_command` is the exact command to run when there is one.

The schema name changes (`hennesey.cli/2`) before any field is removed or renamed.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | The command ran but found problems (doctor failures, the first event did not arrive, the demo failed) |
| 2 | Bad arguments or unknown command |
| 3 | Not signed in, key rejected, sign-in denied, or not allowed |
| 4 | A conflict or limit: lease held by someone else, write conflict, plan limit, rate limit |
| 5 | The control plane or a provider could not be reached |
| 6 | Waited too long (sign-in code expired, approval not decided) |

## Environment

`HENNESEY_URL`, `HENNESEY_API_KEY` (read from the environment, `.env.local`, then `.env`), `HENNESEY_APPROVER_TOKEN` (votes), `CI=1` (never prompt), `NO_COLOR=1` (plain text).
