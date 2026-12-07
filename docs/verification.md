# Verification: run it yourself

Hennesey shows one label for an integration: **Verified**, with a date. It means four failure scenarios
passed against the real product, in a recorded run with a date, a commit hash and a log. No other label
is used, and an integration whose run failed shows **Failing** instead.

The suite is in this repository: `tests/verification/` (sandbox providers) and
`packages/integrations/test/verify/` (orchestrators and agent frameworks). It runs real processes and
kills them with SIGKILL. Nothing is mocked except the payment API that receives the charges, a small
local server that honours idempotency keys (like Stripe's) and counts how many charges it really
created.

## The four scenarios

| Scenario | What happens | What must be true |
|---|---|---|
| `kill-worker` | The worker process is killed with SIGKILL in the middle of its task. | The next worker takes over the lease on the same sandbox and finishes the task. |
| `stale-fence` | A call carrying the killed (or frozen) worker's old fence arrives late. | The server refuses it (HTTP 409, `LeaseLost`) and the effect never runs. |
| `unknown-outcome` | The worker dies after a side effect ran but before its outcome was recorded. | The next worker asks the real system (the file in the sandbox, the payment API) and records what happened. |
| `duplicate-effect` | The task is retried from the start. | No side effect ran twice: one charge created at the payment API, one file write executed. (This is what the test measured; Hennesey does not promise exactly-once in general, see `docs/limitations.md`.) |

## What runs for each integration

| Integration | Runs against | Paired sandbox (default) |
|---|---|---|
| E2B, Fly Sprites, Daytona | the provider's real API | itself |
| Docker | a real Docker daemon | itself |
| Temporal | Temporal's dev server (Temporal CLI); Temporal Cloud too when its variables are set | E2B |
| Inngest | Inngest's dev server (`inngest dev`) | Daytona |
| LangGraph | a real `StateGraph` with `ToolNode`, scripted model | E2B |
| OpenAI Agents SDK | the SDK's own `Runner`, scripted model | Daytona |

**Scripted model** means the agent's model is replaced by a fixed script (LangChain's
`FakeStreamingChatModel` for LangGraph, the SDK's `Model` interface for the OpenAI Agents SDK). The
framework's runtime, tool calling and tool execution are the real ones; only the model's replies are
fixed, so a run costs nothing and gives the same tool calls on every worker.

Change a pairing with `VERIFY_PAIR_TEMPORAL`, `VERIFY_PAIR_INNGEST`, `VERIFY_PAIR_LANGGRAPH` or
`VERIFY_PAIR_OPENAI_AGENTS` (values: `e2b`, `fly-sprites`, `daytona`, `docker`).

Inngest Cloud is not part of the suite: Inngest Cloud has to reach your app over the internet, and a
verification run has no public address.

## Environment variables

Put them in your shell or in `.env` at the repository root (it is git-ignored). Each integration runs
only when what it needs is present, and is reported as "not run" otherwise. Before a sandbox
integration runs, the suite creates and destroys one sandbox: if the provider refuses for account
reasons (free credit used up, no payment method, quota), the integration is "not run" with that
reason, because it says nothing about Hennesey. Any other error fails the scenarios.

| Variable | Needed for |
|---|---|
| `E2B_API_KEY` | E2B, and Temporal and LangGraph with their default pairing |
| `SPRITES_TOKEN` | Fly Sprites |
| `DAYTONA_API_KEY` | Daytona, and Inngest and the OpenAI Agents SDK with their default pairing |
| a running Docker daemon | Docker |
| `TEMPORAL_CLOUD_ADDRESS`, `TEMPORAL_CLOUD_NAMESPACE`, `TEMPORAL_CLOUD_API_KEY` | optional: also run Temporal against Temporal Cloud |
| `HENNESEY_VERIFY` | optional: `all` (default for `pnpm verify`) or a comma list, e.g. `e2b,temporal` |

No model API key is needed.

## Run it

```bash
pnpm install
pnpm verify                         # everything you have keys for
HENNESEY_VERIFY=docker pnpm verify  # one integration
```

It prints a line per integration and writes two files to `.verify/`:

- `verification.json`: for each integration, its status (`verified`, `failing` or `not_run`), the date,
  the commit, the pairing, what it ran against, and each scenario with its result and duration;
- a run log (`<date>-local-<time>.txt`) with what each worker did. Secret values are removed from it.

Provider error messages are published without links or local paths, since they can carry account
names. `pnpm verify --merge <earlier verification.json>` keeps the last passing result of an
integration that could not run this time; `--report-only` rebuilds the files from what a run left in
`--out`, without running anything.

The exit code is 1 if any scenario failed. A full run takes about five minutes and creates a handful of
short-lived sandboxes. Each test destroys what it created, and `hennesey doctor --cleanup` is the
backstop.

## Cost

The suite uses no model API. On the providers it creates about three sandboxes per sandbox integration
and one per paired integration, each alive for a few seconds to a minute. Our own runs use free accounts
and trial credit; check your provider's pricing before running it on a paid plan.
