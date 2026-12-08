# Honest limitations

Hennesey makes specific, tested promises. This page lists what it does **not** promise, so nobody is surprised in production.

## 1. No exactly-once execution of external actions

Hennesey does not and cannot guarantee that an arbitrary external action (an email, a payment, an API call) happens exactly once. Nobody can, if the action's provider gives no way to ask "did this happen?".

What Hennesey does give you:

- **A tracked unknown-outcome window.** The intent is recorded *before* the action runs and the outcome *after*. If the worker dies in between, the entry is never silently lost: it becomes `unknown` and must be resolved.
- **Lost answers are your code's call to report.** If your effect function sent a request and got no answer (a timeout, a reset connection), throw `EffectUncertain` (Python: `raise EffectUncertain`). The entry becomes `unknown` and its reconciler decides. If you throw an ordinary error instead, the entry is recorded as `failed` and a retry runs the action again: with an API that charges every request, that is a second charge. (The chaos suite found exactly this; see `bench/chaos/regressions.json`.)
- **The zombie window.** A worker can freeze (a long GC pause, a suspended VM) after its fenced intent was accepted and before its request leaves. If it wakes up after another worker took over, it still sends that request: Hennesey fences every call to the control plane and the sandbox, but it cannot stop a request to an outside API. Against an API that dedupes by idempotency key, or that checks the fence number Hennesey gives you (`run.fence.version`), this is harmless; against one that does neither, it can cause a duplicate. The chaos suite measures how often (`bench/results`).
  - **With a fence-checking API, the reconciler must show the API the new fence before it looks.** An API that refuses fences lower than the highest it has seen only knows about the new owner once the new owner has sent it something. If the reconciler just asks "did it happen?", gets "no", and the frozen worker's request arrives a moment later, the API accepts it and a retry charges again. Our chaos suite found this (a duplicate in 10 of the 3,999 trials against a fence-checking API, 2026-12-08; seeds in `bench/chaos/regressions.json`). The fix: pass the reconcile context's `fence` (TypeScript: the second argument, `ctx.fence`; Python: `run.fence`) with the lookup, so the API raises its fence first and refuses the late request.
  - **Against an API that neither dedupes nor checks fences, the journal can also be wrong after the fact:** the reconciler says "not happened", then the frozen worker's request arrives. The suite counts these as zombie-window cases, separately from violations.
- **Idempotency-key enforcement.** An effect with an idempotency key is recorded once. Calling it again returns the recorded outcome instead of running it again. Reusing a key with different parameters is rejected (`IdempotencyConflict`). For HTTP providers that honour idempotency keys (Stripe and many others), the built-in reconciler re-sends with the same key, so the provider itself de-duplicates.
- **Reconciliation.** Built-in reconcilers for file writes and deletes (compare the file's hash in the sandbox) and HTTP calls with an idempotency key (re-send). Anything else falls back to asking a human (an approval request: approve = "it happened", deny = "it did not").
- **Compensation.** Effects can declare an inverse. Compensation runs inverses newest-first. Effects marked `irreversible` (or with no inverse) are skipped and flagged in the audit trail with a warning.

## 2. Snapshots: portable means files

- **Provider-native snapshots are not portable.** An E2B pause or a Sprites checkpoint can only be restored on that provider.
- **Hennesey-portable snapshots** are a tar.gz of the workspace directory plus a manifest with a SHA-256 per file. They can be restored on any sandbox on any provider (tested: mock to local, E2B to E2B, E2B to local).
- **Snapshot speed depends on the sandbox having `tar`.** On E2B and Fly Sprites the sandbox builds the archive itself (100 files: 1.6 to 2.2 s). Where that is not available (no `tar`, or the Docker adapter, which does not use it yet), the snapshot is built file by file, one network call per file; that took 98 s for 100 files on E2B.
- **Process state, memory, open network connections and browser sessions are not in a portable snapshot.** After a cross-provider failover, those start fresh. On the same provider, Hennesey tries the provider-native snapshot first (best-effort; failures are logged and ignored).
- **Restoring a checkpoint rolls back workspace file effects recorded after it.** Those journal entries are marked `compensated` (or `not_happened` if their outcome was unknown) so that re-running the code re-executes them. Effects outside the workspace (HTTP calls, emails) are not rolled back by a restore.
- **Size.** Snapshots upload through the control plane unless Supabase Storage is configured. Vercel rejects request bodies over about 4.5 MB, so larger workspaces need Supabase Storage (direct upload with a signed URL). Supabase's free plan allows 1 GB of storage in total and 50 MB per file. Retention keeps the newest few snapshots per run (default 3 in the cloud, 5 locally).

## 3. Lazy expiry

Free tiers have no background jobs. A lease's expiry time is exact, but the lease is only *marked* expired (and a `LeaseExpired` event emitted) when something looks at it: any API call touching it, a `LeaseWatcher` poll (every 2 s by default), `hennesey status`, or a claim. Workers that want prompt notification run a watcher. Supabase Realtime push is supported as an optional extra (see "Unverified" below).

A worker that cannot reach the control plane stops itself once its lease's expiry time passes on its own clock ("self-fencing"), so a partitioned worker does not keep acting. Large clock skew between machines weakens this; `hennesey doctor` warns about skew over 3 seconds.

## 4. What fencing covers

Every call that goes through the Hennesey SDK carries the lease id, worker id and version, and the control plane rejects stale ones (`LeaseLost`). Journaled file writes and commands go through that check. **Calls your code makes to the sandbox provider directly (outside Hennesey) cannot be fenced**; the provider knows nothing about Hennesey's leases. Reads through the SDK fail fast once the SDK knows the lease is lost but do not round-trip to the server.

## 5. Human authority

- **Approvers are identified by their own token, but there is no single sign-on.** Each approver gets a personal token (`hennesey approvers create`), and only approver tokens can vote. Hennesey does not connect to Okta, Google Workspace, Azure AD or any other identity provider. Whoever holds an approver's token *is* that approver as far as Hennesey knows, so tokens must be handed out and stored like passwords. Revoke a lost token with `hennesey approvers revoke`.
- **One-click links are bearer credentials.** Anyone who has the link can cast that one vote until it is used or expires (at most 24 hours, and never after the approval itself expires). Send links only to the approver's own channel. Opening a link never votes; the click on the confirmation page does.
- **Approver tokens never expire on their own.** Rotate them by revoking and creating again.
- **The project API key can still manage approvers.** Whoever holds the project key can create a new approver token for any user id. The key is an administrator credential; the audit trail records which approver id cast each vote, so a vote cast with a freshly created token is visible.
- **One deny vetoes.** A single authorized denial denies the request (quorum applies to approvals only).
- **Notifications:** a webhook (Slack-compatible JSON) for any approver. On the hosted service, approvers who are members of the organization also get an email on plans with web approvals (Pro and Team); the email links to the dashboard, it does not vote.
- **Revocation halts the whole run**, not just the one action.

## 6. Multi-agent workspaces

- Locks and file versions are enforced for writes made through `run.workspace(...)`. Agents writing to the sandbox some other way bypass them.
- Three-way merge is line-based text merge. Binary files cannot be merged; use `block-and-notify` or a custom resolver.
- Merge bases are stored for text files up to 256 KB per version; above that, three-way merge falls back to a conflict.
- After a checkpoint restore, file versions keep counting up (they are not rewound). Optimistic concurrency still works because versions only increase.

## 7. Operations

- **Cloud calls cost about 130–140 ms each; more if the function runs far from the database.** On the live Vercel + Supabase deployment, with the functions in the database's region, a lease acquire took 138 ms (p50) and a release 132 ms, against about 3 ms locally. With Vercel's default region on another continent, the same acquire took 2152 ms. Put the Vercel function region next to the Supabase region. Journal calls (an effect makes two: intent and outcome) were not measured separately on the live deployment. See docs/benchmarks.md.
- **The rate limit is per server instance.** It is kept in memory, so with several serverless instances the effective limit is higher than configured. It protects against runaway loops, not against a determined attacker; put a CDN or firewall rule in front for that.
- **Vercel Hobby is non-commercial.** Use it for development and demos. A paying product needs Vercel Pro (about $20/month) or another Node host; the control plane is a plain `(Request) => Response` handler.
- **Supabase free projects may be paused after 7 days of low activity** and have a 500 MB database quota. Un-pausing is a click in the dashboard.
- **Rotating the signing secret** invalidates the signatures of existing leases unless you list the old secret too (`HENNESEY_SIGNING_SECRET=new,old`).
- **The local adapter is not a security boundary.** It runs commands as your user in a folder. Use it for development and tests.

## 8. The hosted service: accounts, plans and billing

- **Tenant isolation is enforced twice:**
  - Every query is filtered by project or organization.
  - PostgreSQL row-level security applies to a restricted database role.
  - A test suite attacks every route as another tenant, on PGlite and on real PostgreSQL.
  
  Account tables (organizations, members, invites, billing) and the API key lookup run on the owner connection, so for those only the first layer applies; the suite covers them too.
- **Notes on limits:**
  - **Limits refuse new work, never running work.** At a plan limit, new leases, approval requests, snapshots, projects and seats are refused with `PlanLimitExceeded` (HTTP 402). Heartbeats, fenced calls and journal writes always go through, so an agent that is already running can always finish.
  - **Usage counters can be slightly behind for lease-hours.** Lease time is counted when the lease is written (acquire, heartbeat, release), so a long lease with rare heartbeats is counted in steps.
  - **Overage on paid plans is counted but not charged.** Pro and Team keep working up to 3× their limits; nothing bills the extra automatically yet.
- **Retention is applied lazily.** Finished history older than the plan's window (7, 30 or 90 days) is deleted at most once a day per organization, when someone opens the dashboard. An organization nobody looks at keeps its history until the next visit. Audit search never shows events older than the window.
- **Billing:**
  - **Test mode only so far.** The Polar integration is tested against Polar's documented formats, using signed test events. It has not been run against Polar's sandbox with a real account yet.
  - **A failed payment** keeps the paid plan for 7 days, then the organization falls back to Free. Nothing is deleted.
  - **Cancellation** keeps the plan until the paid period ends.
- **Rate limits are per server instance:**
  - Per API key: 50 requests/second.
  - Per organization: 5× that.
  
  They are kept in memory, so many serverless instances together allow more.
- **The live dashboard updates through a Supabase Realtime ping with polling underneath.** The ping is unverified against a live Supabase project. Without it, pages refresh every few seconds.
- **The Terms of Service and Privacy Policy are drafts written without a lawyer.** They must be reviewed by one before taking real money.
- **Single sign-on for the dashboard** (Okta, Google Workspace, SAML) is not offered. Sign-in is GitHub or an emailed link.

## 9. Unverified (written against docs, not run against live services)

See PROGRESS.md and docs/provider-notes.md for the authoritative list. In short:

- **Supabase:** Storage uploads, Realtime push (the SDK's LeaseExpired events and the dashboard's change pings), and sign-in through Supabase Auth on the live project. The sign-in code is tested with a stand-in verifier.
- **Payments and email:** Polar's sandbox with a real account, and Resend and Sentry deliveries. Their request formats are tested against recorded examples, not live accounts.
- **Docker** runs only in CI. The E2B, Fly Sprites and Daytona adapters are verified live (contract suites, failure scenarios 1, 2, 4, 6, and E2B → Sprites failover); Sprites only on a trial account, which allows 3 sprites at a time. Sprites command output that itself contains the bytes 0x01–0x03 cannot be decoded reliably (its stream format has no lengths). The control plane itself runs live on Vercel + Supabase (health, doctor and a latency benchmark ran against it), and the Temporal and Inngest integrations are tested against those projects' local dev servers, not their cloud services.
