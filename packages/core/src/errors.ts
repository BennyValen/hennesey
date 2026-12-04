/**
 * Hennesey error model. Every error that crosses the HTTP boundary is serialized as
 * `{ error: { code, message, why, fix, retry_safe, docs_url, details } }` and re-hydrated into the
 * matching class by the SDKs (see `errorFromJSON`). why/fix/retry_safe come from ERROR_CATALOG.
 */
import { ERROR_CATALOG, errorDocsUrl } from './error-catalog.js';

export type ErrorCode =
  | 'LeaseConflict'
  | 'LeaseLost'
  | 'LeaseNotFound'
  | 'LeaseNotClaimable'
  | 'LeaseTampered'
  | 'WriteConflict'
  | 'ResourceLocked'
  | 'AuthorityRevoked'
  | 'ApprovalDenied'
  | 'ApprovalExpired'
  | 'TaskLost'
  | 'IdempotencyConflict'
  | 'OutcomeUnknown'
  | 'ProviderUnavailable'
  | 'InvalidTransition'
  | 'NotFound'
  | 'ValidationError'
  | 'Unauthorized'
  | 'Forbidden'
  | 'RateLimited'
  | 'PlanLimitExceeded'
  | 'HostedOnly'
  | 'InternalError';

const STATUS: Record<ErrorCode, number> = {
  LeaseConflict: 409,
  LeaseLost: 409,
  LeaseNotFound: 404,
  LeaseNotClaimable: 409,
  LeaseTampered: 500,
  WriteConflict: 409,
  ResourceLocked: 409,
  AuthorityRevoked: 403,
  ApprovalDenied: 403,
  ApprovalExpired: 403,
  TaskLost: 409,
  IdempotencyConflict: 409,
  OutcomeUnknown: 409,
  ProviderUnavailable: 503,
  InvalidTransition: 409,
  NotFound: 404,
  ValidationError: 400,
  Unauthorized: 401,
  Forbidden: 403,
  RateLimited: 429,
  PlanLimitExceeded: 402,
  HostedOnly: 501,
  InternalError: 500,
};

export class HenneseyError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = code;
    this.code = code;
    this.status = STATUS[code] ?? 500;
    this.details = details;
  }

  /** Why this happens (from the error catalog). */
  get why(): string {
    return ERROR_CATALOG[this.code]?.why ?? '';
  }
  /** What to do about it. */
  get fix(): string {
    return ERROR_CATALOG[this.code]?.fix ?? '';
  }
  /** True when sending the same request again cannot cause harm. */
  get retrySafe(): boolean {
    return ERROR_CATALOG[this.code]?.retry_safe ?? false;
  }
  /** Link to this code in the public error catalog. */
  get docsUrl(): string {
    return errorDocsUrl(this.code);
  }

  toJSON(): { error: { code: ErrorCode; message: string; why: string; fix: string; retry_safe: boolean; docs_url: string; details: Record<string, unknown> } } {
    return { error: { code: this.code, message: this.message, why: this.why, fix: this.fix, retry_safe: this.retrySafe, docs_url: this.docsUrl, details: this.details } };
  }
}

function make(code: ErrorCode) {
  return class extends HenneseyError {
    constructor(message: string, details: Record<string, unknown> = {}) {
      super(code, message, details);
    }
  };
}

/** Another worker holds the lease. `details.expires_at` says when it could become free. */
export class LeaseConflict extends make('LeaseConflict') {}
/** You no longer own this lease (expired, transferred, claimed, or stale version). Stop acting. */
export class LeaseLost extends make('LeaseLost') {}
export class LeaseNotFound extends make('LeaseNotFound') {}
export class LeaseNotClaimable extends make('LeaseNotClaimable') {}
export class LeaseTampered extends make('LeaseTampered') {}
/** The file changed since the version you based your write on. */
export class WriteConflict extends make('WriteConflict') {}
/** A resource lock you asked for overlaps a lock held by another agent. */
export class ResourceLocked extends make('ResourceLocked') {}
/** The run was halted by policy, or the approval you act under was revoked or expired. */
export class AuthorityRevoked extends make('AuthorityRevoked') {}
export class ApprovalDenied extends make('ApprovalDenied') {}
export class ApprovalExpired extends make('ApprovalExpired') {}
/** You no longer own this task (visibility timeout passed and someone else claimed it). */
export class TaskLost extends make('TaskLost') {}
/** The idempotency key was reused with different parameters. */
export class IdempotencyConflict extends make('IdempotencyConflict') {}
/** The effect's outcome is unknown and must be reconciled before it can be retried. */
export class OutcomeUnknown extends make('OutcomeUnknown') {}
export class ProviderUnavailable extends make('ProviderUnavailable') {}
export class InvalidTransition extends make('InvalidTransition') {}
export class NotFound extends make('NotFound') {}
export class ValidationError extends make('ValidationError') {}
export class Unauthorized extends make('Unauthorized') {}
/** Authenticated, but not allowed to do this (e.g. a project key trying to vote on an approval). */
export class Forbidden extends make('Forbidden') {}
/** Too many requests for this key; retry after `details.retry_after_ms`. */
export class RateLimited extends make('RateLimited') {}
/**
 * The organization's plan does not allow this (a monthly limit is used up, or a feature is not in
 * the plan). `details`: { metric | feature, limit, used, plan, upgrade_url }. Work already running
 * is never refused for billing reasons; this error only stops NEW work.
 */
export class PlanLimitExceeded extends make('PlanLimitExceeded') {}
/** The local server does not provide this: it is part of the hosted service (Hennesey Cloud). `details`: { feature }. */
export class HostedOnly extends make('HostedOnly') {}
export class InternalError extends make('InternalError') {}

const CLASSES: Record<ErrorCode, new (message: string, details?: Record<string, unknown>) => HenneseyError> = {
  LeaseConflict,
  LeaseLost,
  LeaseNotFound,
  LeaseNotClaimable,
  LeaseTampered,
  WriteConflict,
  ResourceLocked,
  AuthorityRevoked,
  ApprovalDenied,
  ApprovalExpired,
  TaskLost,
  IdempotencyConflict,
  OutcomeUnknown,
  ProviderUnavailable,
  InvalidTransition,
  NotFound,
  ValidationError,
  Unauthorized,
  Forbidden,
  RateLimited,
  PlanLimitExceeded,
  HostedOnly,
  InternalError,
};

export function errorFromJSON(body: unknown, fallbackStatus = 500): HenneseyError {
  const err = (body as { error?: { code?: string; message?: string; details?: Record<string, unknown> } })?.error;
  if (err && typeof err.code === 'string' && err.code in CLASSES) {
    const Cls = CLASSES[err.code as ErrorCode];
    return new Cls(err.message ?? err.code, err.details ?? {});
  }
  const e = new InternalError(
    err?.message ?? `Unexpected response from control plane (HTTP ${fallbackStatus})`,
    { body: body as Record<string, unknown> },
  );
  return e;
}

export function isHenneseyError(e: unknown, code?: ErrorCode): e is HenneseyError {
  return e instanceof HenneseyError && (code === undefined || e.code === code);
}
