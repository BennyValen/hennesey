# MCP server

`@hennesey/mcp` lets a coding agent (Claude Code, Cursor, Codex, or any MCP client) look into your Hennesey project: runs, leases, and side effects whose outcome is unknown. It is **read-only by default**. Anything that would change state goes through Hennesey's human approvals: the agent can *propose* a resolution, and a person approves or denies it.

## Tools

| Tool | What it does | Changes anything? |
|---|---|---|
| `list_runs` | Recent runs with their status | No |
| `get_run` | One run with its journal (every side effect, its state and idempotency key) | No |
| `list_unknown_outcomes` | Effects that started but were never recorded: they may or may not have happened | No |
| `explain_run` | A plain-English account of a run: owners and handoffs, effects, approvals, what needs attention | No |
| `get_lease` | A lease: owner, version (the fence), expiry and history | No |
| `propose_resolution` | Propose `happened`, `not_happened`, `retry` (same idempotency key) or `compensate` for an unknown effect, with your evidence | **No.** It creates a pending approval. Only when a human approves it is the resolution applied. Off unless `HENNESEY_MCP_SCOPE=propose`. |

There is deliberately no tool that releases or transfers a lease, compensates, or resolves directly. Those are human actions in the dashboard.

## Install

The server reads three environment variables: `HENNESEY_URL` (default `http://127.0.0.1:7070`, the local `hennesey dev`), `HENNESEY_API_KEY` (a project key; never paste it into a prompt), and `HENNESEY_MCP_SCOPE` (`read`, the default, or `propose`).

### Claude Code

```bash
claude mcp add hennesey --env HENNESEY_URL=https://hennesey-udsr.vercel.app --env HENNESEY_API_KEY=$HENNESEY_API_KEY -- npx -y @hennesey/mcp
```

### Cursor

`.cursor/mcp.json` in your project:

```json
{
  "mcpServers": {
    "hennesey": {
      "command": "npx",
      "args": ["-y", "@hennesey/mcp"],
      "env": { "HENNESEY_URL": "https://hennesey-udsr.vercel.app", "HENNESEY_API_KEY": "${env:HENNESEY_API_KEY}" }
    }
  }
}
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.hennesey]
command = "npx"
args = ["-y", "@hennesey/mcp"]
env = { HENNESEY_URL = "https://hennesey-udsr.vercel.app", HENNESEY_API_KEY = "hk_..." }
```

To let the agent propose resolutions, add `HENNESEY_MCP_SCOPE=propose` to the environment.

## How a proposal is decided

Proposals are part of the hosted service. Against the local server (`hennesey dev`), `propose_resolution` returns a `HostedOnly` error and changes nothing; the read-only tools work the same.

1. The agent calls `list_unknown_outcomes`, investigates one (for example, asks the payment provider with the entry's idempotency key), and calls `propose_resolution` with what it found.
2. Hennesey records the proposal in the audit trail (`resolution_proposed`) and creates a pending approval. Approvers default to the organization's owners and admins (or the `hennesey.reconcile.proposal` policy, if you define one).
3. A person approves or denies it in the dashboard (Approvals), with an approver token, or with a one-click link.
4. Approved: the server applies the resolution exactly as proposed. Denied: nothing changes. If the entry was resolved some other way in the meantime, the proposal is recorded as not applied.

## Verified

The test `packages/mcp/test/mcp.test.ts` runs against a real local control plane. It covers the protocol handshake, that the default tool list is read-only, the proposal staying pending until an approver token votes, the entry becoming confirmed after approval, and a round trip over the real stdio transport. It has **not** been tried inside Claude Code, Cursor or Codex themselves yet.
