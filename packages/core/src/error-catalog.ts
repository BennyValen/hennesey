/**
 * The error catalog: for every error code, why it happens, what to do, and whether retrying the same
 * request is safe. Every error that crosses HTTP carries these fields
 * ({ code, message, why, fix, retry_safe, docs_url, details }), so a coding agent can act on an error
 * without a human. The public catalog page (/docs/errors) and /docs/errors.md are generated from this.
 */
import type { ErrorCode } from './errors.js';

export interface ErrorInfo {
  title: string;
  status: number;
  why: string;
  fix: string;
  /** True when sending the same request again (after waiting, if `fix` says so) cannot cause harm. */
  retry_safe: boolean;
}

export const ERROR_DOCS_BASE = 'https://hennesey-udsr.vercel.app/docs/errors';

export const ERROR_CATALOG: Record<ErrorCode, ErrorInfo> = {
  LeaseConflict: {
    title: 'Another worker holds the lease',
    status: 409,
    why: 'The sandbox already has an active owner (or one in its transfer grace period). Only one worker may own a sandbox at a time.',
    fix: 'Wait until details.expires_at and try again, or claim the run with resumeRun(runId) if the other worker is dead. Use a different sandbox for parallel work.',
    retry_safe: true,
  },
  LeaseLost: {
    title: 'You no longer own this lease',
    status: 409,
    why: 'Your lease expired, was transferred or claimed by another worker, or you sent a stale version. Another worker may now be acting on the sandbox.',
    fix: 'Stop acting on this sandbox immediately. Do not retry. Let the new owner continue, or resume the run from a fresh worker with resumeRun(runId).',
    retry_safe: false,
  },
  LeaseNotFound: {
    title: 'No such lease',
    status: 404,
    why: 'The lease id does not exist in this project.',
    fix: 'Check the lease id and the project API key. List leases with GET /v1/leases or `hennesey leases --json`.',
    retry_safe: false,
  },
  LeaseNotClaimable: {
    title: 'The lease cannot be claimed yet',
    status: 409,
    why: 'The current owner is still alive (its lease has not expired) or the lease is already released.',
    fix: 'Wait until the lease expires (resumeRun waits for you), or start a new run if the old one is finished.',
    retry_safe: true,
  },
  LeaseTampered: {
    title: 'Lease signature mismatch',
    status: 500,
    why: 'The lease row in the database does not match its signature: it was modified outside Hennesey, or the signing secret changed.',
    fix: 'If you rotated HENNESEY_SIGNING_SECRET, set it to "new,old" until old leases are gone. Otherwise inspect the database for manual edits.',
    retry_safe: false,
  },
  WriteConflict: {
    title: 'The file changed since you read it',
    status: 409,
    why: 'Another agent wrote this workspace file after the version your write was based on.',
    fix: 'Read the file again (details.current_version), merge your change, and write with the new base version. Or choose a merge policy for the workspace.',
    retry_safe: false,
  },
  ResourceLocked: {
    title: 'Another agent holds an overlapping lock',
    status: 409,
    why: 'A lock you asked for overlaps a lock held by another agent (glob patterns overlap).',
    fix: 'Wait and try again, narrow your lock pattern, or coordinate through the task queue. Locks of dead owners are released when their lease expires.',
    retry_safe: true,
  },
  AuthorityRevoked: {
    title: 'The run was halted by policy',
    status: 403,
    why: 'An approval this run depends on was denied, expired or revoked, so the run is halted_by_policy.',
    fix: 'Do not retry. Let compensation finish (the SDK runs it), then start a new run once the humans agree.',
    retry_safe: false,
  },
  ApprovalDenied: {
    title: 'The approval was denied',
    status: 403,
    why: 'An authorized approver denied the action.',
    fix: 'Do not perform the action. Read the reason in the approval, change the plan, and request a new approval with a new request_key.',
    retry_safe: false,
  },
  ApprovalExpired: {
    title: 'The approval expired',
    status: 403,
    why: 'Nobody decided before the policy’s expires_in.',
    fix: 'Request the approval again (new request_key), or change the policy’s expiry or escalation.',
    retry_safe: false,
  },
  TaskLost: {
    title: 'You no longer own this task',
    status: 409,
    why: 'The task’s visibility timeout passed and another worker claimed it.',
    fix: 'Stop working on it. Extend tasks that take long with POST /v1/tasks/:id/extend before the timeout.',
    retry_safe: false,
  },
  IdempotencyConflict: {
    title: 'Idempotency key reused with different parameters',
    status: 409,
    why: 'The same idempotency key was used before with different parameters (or by another run). Hennesey refuses to guess which one you meant.',
    fix: 'Derive the key from the work item and include everything that makes the effect different (for example order id + amount). Never reuse a key for a different action.',
    retry_safe: false,
  },
  OutcomeUnknown: {
    title: 'The effect’s outcome is unknown',
    status: 409,
    why: 'The effect started but its result was never recorded (the worker died in between). It may or may not have happened.',
    fix: 'Do not retry blindly. Reconcile it: register a reconciler, call run.reconcile(), or resolve it in the dashboard (happened / did not happen / retry with the same key / compensate).',
    retry_safe: false,
  },
  ProviderUnavailable: {
    title: 'Sandbox provider or control plane unreachable',
    status: 503,
    why: 'A network call to the sandbox provider or the control plane failed or timed out.',
    fix: 'Retry with backoff. If it persists, run `hennesey doctor --json`, check provider status, or fail over to another provider.',
    retry_safe: true,
  },
  InvalidTransition: {
    title: 'Not allowed in the current state',
    status: 409,
    why: 'The object is in a state where this action is not allowed (for example completing a run that is already halted).',
    fix: 'Read the object again to see its current state, then pick an action that state allows (see the state machines in the protocol spec).',
    retry_safe: false,
  },
  NotFound: {
    title: 'Not found',
    status: 404,
    why: 'The thing you asked for does not exist, or it belongs to a project or organization you cannot see.',
    fix: 'Check the id, the API key and (in the dashboard) the selected project.',
    retry_safe: false,
  },
  ValidationError: {
    title: 'The request is not valid',
    status: 400,
    why: 'A field is missing, has the wrong type, or is too long; or the body is too large (HTTP 413).',
    fix: 'Fix the fields listed in details.issues and send again. Bodies are limited to 1 MiB (raw snapshot uploads 64 MiB, 4 MiB on Vercel).',
    retry_safe: false,
  },
  Unauthorized: {
    title: 'Missing or invalid credentials',
    status: 401,
    why: 'No Authorization header, or the key or token is unknown or revoked.',
    fix: 'Send "Authorization: Bearer $HENNESEY_API_KEY". Create a key in the dashboard or with `npx @hennesey/cli init`. Never paste the key into code.',
    retry_safe: false,
  },
  Forbidden: {
    title: 'Not allowed with these credentials',
    status: 403,
    why: 'You are authenticated but this credential may not do this (for example a project key voting on an approval, or a role that is too low).',
    fix: 'Use the right credential: approver tokens vote, project keys run agents, dashboard roles are set on the Team page.',
    retry_safe: false,
  },
  RateLimited: {
    title: 'Too many requests',
    status: 429,
    why: 'This key or organization sent requests faster than the rate limit.',
    fix: 'Wait details.retry_after_ms (or the retry-after header) and retry. The SDKs do this automatically.',
    retry_safe: true,
  },
  PlanLimitExceeded: {
    title: 'The plan does not allow this new work',
    status: 402,
    why: 'A monthly limit of the organization’s plan is used up, or the feature is not in the plan. Work already running is never refused for this.',
    fix: 'Upgrade at details.upgrade_url, wait for the monthly reset, or delete unused projects or snapshots.',
    retry_safe: false,
  },
  HostedOnly: {
    title: 'Part of the hosted service, not the local server',
    status: 501,
    why: 'The open-source local server (hennesey dev) runs the protocol for one developer. This feature (details.feature), such as approver identities, quorum approvals, escalation, approval webhooks or the audit log, is part of Hennesey Cloud.',
    fix: 'Use the hosted control plane for this feature (set HENNESEY_URL and HENNESEY_API_KEY from your project), or remove it from local runs. Locally, the project key is the single approver.',
    retry_safe: false,
  },
  InternalError: {
    title: 'Something went wrong on our side',
    status: 500,
    why: 'An unexpected error in the control plane.',
    fix: 'Retry once. If it repeats, report it with the request time (errors are logged with secrets removed).',
    retry_safe: true,
  },
};

/** The anchor on /docs/errors for a code, e.g. https://…/docs/errors#lease-lost */
export function errorDocsUrl(code: string, base = ERROR_DOCS_BASE): string {
  return `${base}#${code.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()}`;
}

/** The catalog as markdown (served at /docs/errors.md and rendered on /docs/errors). */
export function errorCatalogMarkdown(base = ERROR_DOCS_BASE): string {
  const lines = [
    '# Error catalog',
    '',
    'Every Hennesey API and SDK error has the same shape, so code and coding agents can act on it without a human:',
    '',
    '```json',
    '{ "error": { "code": "LeaseLost", "message": "…", "why": "…", "fix": "…", "retry_safe": false, "docs_url": "' + errorDocsUrl('LeaseLost', base) + '", "details": {} } }',
    '```',
    '',
    '`retry_safe: true` means sending the same request again (after waiting, if the fix says so) cannot cause harm. The SDKs raise a typed error per code (`LeaseLost`, `OutcomeUnknown`, …) with the same fields.',
    '',
  ];
  for (const [code, info] of Object.entries(ERROR_CATALOG)) {
    lines.push(`## ${code}`, '', `**${info.title}** · HTTP ${info.status} · retry safe: ${info.retry_safe ? 'yes' : 'no'}`, '', `**Why:** ${info.why}`, '', `**Fix:** ${info.fix}`, '');
  }
  return lines.join('\n');
}
