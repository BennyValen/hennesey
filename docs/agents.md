# For coding agents

Hennesey is designed so a coding agent (Claude Code, Cursor, Codex) can integrate it correctly from one pasted prompt, without a human fixing anything. This page lists everything that makes that work.

## 1. The setup prompt

Copy it from the home page, the docs landing page, the console's setup wizard ("Copy a prompt instead"), the Agents & MCP page, or Ctrl K in the console. It is also served as plain text at [/setup-prompt.md](/setup-prompt.md). It tells the agent to:

1. detect the stack;
2. run `npx @hennesey/cli init --yes`;
3. wrap every external side effect in `run.effect(...)` with a stable idempotency key;
4. hold a lease around sandbox use;
5. add one failure test that simulates a crash and checks the effect ran once;
6. run the tests and `doctor --json`, then report.

The prompt never contains a secret: the key lives in `HENNESEY_API_KEY` in `.env.local`.

## 2. Machine-readable everything

| What | Where |
|---|---|
| Index for language models | [/llms.txt](/llms.txt) |
| All docs in one file | [/llms-full.txt](/llms-full.txt) |
| Any docs page as markdown | add `.md`, e.g. [/docs/quickstart.md](/docs/quickstart.md) |
| OpenAPI 3.1 (generated from the server's own route table) | [/openapi.json](/openapi.json) |
| Error catalog | [/docs/errors](/docs/errors) |
| Sitemap | [/sitemap.xml](/sitemap.xml) |

All of these are generated at build time from the same sources as the website, so they cannot drift.

## 3. Errors an agent can act on

Every API and SDK error has the same shape, `{ code, message, why, fix, retry_safe, docs_url, details }`:

- `retry_safe` says whether sending the same request again can cause harm;
- `fix` says what to do.

See the [error catalog](/docs/errors).

## 4. A CLI built for agents

`--json` on every command, documented exit codes, no prompts with `CI=1` or `--yes`, and idempotent commands. `doctor --json` gives the exact fix command for each problem. See [CLI](/docs/cli).

## 5. Agent instruction files

`npx @hennesey/cli init --agents` writes a managed "Hennesey rules" section to `AGENTS.md`, to `CLAUDE.md` (if you have one) and to `.cursor/rules/hennesey.mdc`. Running it again replaces the section instead of appending a second copy. The rules:

- always wrap external effects;
- always carry the lease version (go through the run, not the provider SDK);
- never retry an effect marked `unknown` without reconciling it;
- stop on `LeaseLost`;
- read the key only from the environment.

## 6. MCP server

`@hennesey/mcp` lets the agent read runs, leases and unknown outcomes. It is read-only by default; it can propose resolutions, which a human approves. See [MCP server](/docs/mcp).

## 7. Ask AI

Every docs page has an "Ask AI" menu that opens Claude or ChatGPT in a new tab with a prompt pointing at that page's markdown. It costs us nothing to run, because the question goes to your own account.

## 8. Agent setup eval

`pnpm eval:agent-setup` gives a headless coding agent only the setup prompt, in a fresh sample project with a local control plane. It then checks:

- that the first Hennesey event arrives;
- that the sample failure test passes.

It needs a coding agent CLI and model credits, so it is optional and never runs in CI. See the script header for cost. **Status: written, not yet run** (it needs credits).
