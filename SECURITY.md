# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub: open the repository's **Security** tab and click **Report a vulnerability**. Do not open a public issue.

We will acknowledge a report within 3 working days and tell you what we plan to do. Hennesey is an early-stage project run by a small team, so there is no bug bounty yet. We will credit you in the release notes unless you prefer otherwise.

## Supported versions

Only the latest published version (`0.x`) gets security fixes. Before 1.0, a fix may require upgrading to the next minor version.

## What Hennesey protects, and how

Hennesey is a control plane that decides which worker may touch a sandbox, records side effects, and enforces human approval policies. Its security model:

| Credential | Who holds it | What it can do | How it is stored |
|---|---|---|---|
| Project API key (`hk_…`) | Your workers and operators | Everything in the project except voting on approvals | SHA-256 hash only; shown once at creation |
| Approver token (`hka_…`) | One human approver | Read approvals; approve, deny or revoke the ones their user id or roles are allowed to | SHA-256 hash only; shown once at creation |
| One-click link (`/v1/links/…`) | One approver, for one decision | Cast that one vote, once, before it expires (24 h at most) | Link id stored; the token is HMAC-SHA256 signed with the server's signing secret |
| Signing secret (`HENNESEY_SIGNING_SECRET`) | The server only | Signs lease rows (tamper detection) and links | Environment variable; never in the database |
| Database URL | The server only | Everything | Environment variable |

On the hosted service (the web dashboard), people also have:

| Credential | Who holds it | What it can do | How it is stored |
|---|---|---|---|
| Dashboard login (Supabase Auth session, GitHub or email link) | One person | What their role in each organization allows: owner (everything, billing), admin (keys, approvers, policies, members), member (operate), approver (read and vote) | Held by Supabase; our server only checks it and caches the answer for 60 seconds |
| Invite link (`hki_…`) | The invited email address | Join one organization with one role, once, within 7 days, only when signed in with that same email | SHA-256 hash only |

### We never store your sandbox provider keys

Your E2B, Daytona, Fly Sprites or Docker credentials stay on your machines. The SDK talks to the provider directly from your workers. The control plane only ever sees sandbox ids, lease records and the journal. A breach of Hennesey therefore cannot be used to run code in, read, or delete your sandboxes, or to spend your provider credits.

### Tenant isolation: two layers

1. **Application layer.** Every query names the project or organization it belongs to. A request is tied to exactly one project (by its API key, or by the dashboard's project header after a membership and role check).
2. **Database layer.** Project data is read and written through a restricted PostgreSQL role (`hennesey_tenant`). Row-level security on every project table lets that role see only the rows of the project set for the current transaction. A query that forgot its filter returns nothing instead of another customer's data. Account tables (organizations, members, invites, billing) are not visible to that role at all.

Someone who is not a member of an organization gets "not found", not "forbidden", so the existence of other organizations and projects is not revealed. The hosted service's isolation suite attacks every route as another tenant, both with an API key and as logged-in users of every role. It also uses forged webhooks and links. It checks that nothing of the other tenant is read or changed, and it fails when a new route is added without being covered. It runs on every CI build against real PostgreSQL.

### Payments, deletion and privacy

- **Payments:** card details never reach Hennesey. Checkout and the customer portal are hosted by the payment provider (Polar). Billing webhooks are accepted only with a valid signature and a timestamp no older than 5 minutes. Each event is applied at most once, and replays are ignored.
- **Data deletion:** an owner can delete a project or the whole organization. They type its name to confirm, and the deletion erases its runs, journal, leases, audit trail and snapshots, and revokes its API keys. Old history is deleted on its own after the plan's retention window (7, 30 or 90 days).
- **Error reports** (Sentry, when configured) pass through the same secret redaction as logs, and include no request bodies or user emails.
- **Product analytics** are counted in our own database without cookies, IP addresses or third-party scripts.
- **Development helpers** (a login without a password, and a fake payment provider used by our tests) are refused on every Vercel deployment.

Other protections, each covered by tests in `tests/security/` or the server unit tests:

- **Every request is validated** against a schema (types, lengths, sizes) before it reaches the database. Bad input gets a 400 with the offending field names.
- **Size limits:** JSON bodies 1 MiB, raw snapshot uploads 64 MiB (4 MiB on Vercel). Larger bodies get 413.
- **Rate limiting** per token, per organization (5× the per-token rate) and, for link pages, per IP address (default 50 requests/second with bursts of 200). Over the limit: 429 with `retry-after`.
- **Secrets are redacted from logs and error messages** (API keys, approver tokens, link tokens, database passwords, bearer headers, common provider key formats). A test logs real-looking secrets and checks none appear.
- **Separation of duties:** project keys cannot vote; approver tokens cannot call project endpoints.
- **Key rotation:** `hennesey keys rotate` creates a new key (and with `--revoke-current` revokes the old one); `hennesey approvers revoke` takes effect immediately; `hennesey keys revoke` takes effect immediately on the server instance that handled it and within 10 seconds on any other instance (the key cache lifetime). Revoking the last active key is refused so you cannot lock yourself out.
- **Database:** all Hennesey tables live in a `hennesey` schema with row-level security enabled. The only policies are the tenant policies for the restricted `hennesey_tenant` role described above; Supabase's public roles get no access, so its public Data API cannot read them. History tables (`lease_history`, `audit_events`) are append-only, enforced by database triggers.
- **Landing page email capture:** the public role can only insert an email address into `public.waitlist`. It cannot read, change or delete anything (tested against real PostgreSQL).
- **Link safety:** opening a link only shows a confirmation page (chat apps prefetch links); the vote happens on an explicit POST. Link pages are `no-store` and `noindex`.
- **Secret scanning** runs in the pre-commit hook and in CI.

## Known limitations

These are documented in [docs/limitations.md](docs/limitations.md). The ones that matter for security:

- **No single sign-on.** Approver tokens are bearer credentials; whoever holds one is that approver to Hennesey. There is no Okta, Google or Azure AD integration yet.
- **The project API key is an administrator credential.** It can create approver tokens for any user id. The audit trail records which approver id cast each vote.
- **The rate limiter is in memory per server instance.** On serverless platforms with many instances the effective limit is higher. It stops runaway loops, not a determined attacker.
- **The local adapter is not a sandbox.** It runs commands as your user in a folder, for development only.
- **Fencing covers calls made through Hennesey.** Code that talks to the sandbox provider directly bypasses it.

## Dependency audit (2026-11-23)

`pnpm audit --prod`: **no known vulnerabilities** in the packages users install.

`pnpm audit` (including development tools): 2 moderate advisories (`glob`, `minimatch`), both reached only through `inngest` → OpenTelemetry auto-instrumentation → `gaxios` → `rimraf`. `inngest` is a development dependency and an optional peer dependency of `@hennesey/integrations`; it is not bundled. Eight advisories in `adm-zip` (used by the Inngest dev server installer) were fixed by pinning `adm-zip` to 0.6.1 in `pnpm-workspace.yaml`; the Inngest integration test passes with it.
