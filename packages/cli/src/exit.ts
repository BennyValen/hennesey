/**
 * Exit codes and the --json output contract. Both are part of the CLI's public interface: scripts
 * and coding agents depend on them, so they only change with a new schema version.
 *
 * Every --json command prints exactly one JSON object on stdout:
 *   { "schema": "hennesey.cli/1", "command": "<name>", "ok": true,  "data": { ... } }
 *   { "schema": "hennesey.cli/1", "command": "<name>", "ok": false, "error": { code, message, why, fix, retry_safe, docs_url } }
 * Human-readable progress goes to stderr when --json is set.
 */
import { isHenneseyError } from 'hennesey';

export const CLI_SCHEMA = 'hennesey.cli/1';

export const EXIT = {
  OK: 0,
  /** The command ran but found problems (doctor failures, a failed first event, a failed demo). */
  FAILED: 1,
  /** Bad arguments. */
  USAGE: 2,
  /** Not signed in, key rejected, sign-in denied, or not allowed. */
  AUTH: 3,
  /** A conflict or limit: lease held by someone else, plan limit, write conflict. */
  CONFLICT: 4,
  /** The control plane or a provider could not be reached. */
  NETWORK: 5,
  /** Waited too long (sign-in code expired, approval not decided). */
  TIMEOUT: 6,
} as const;

export class CliError extends Error {
  constructor(
    message: string,
    public exitCode: number = EXIT.FAILED,
    public fix?: string,
    public code = 'CliError',
  ) {
    super(message);
  }
}

const BY_HENNESEY_CODE: Record<string, number> = {
  Unauthorized: EXIT.AUTH,
  Forbidden: EXIT.AUTH,
  LeaseConflict: EXIT.CONFLICT,
  LeaseLost: EXIT.CONFLICT,
  WriteConflict: EXIT.CONFLICT,
  ResourceLocked: EXIT.CONFLICT,
  IdempotencyConflict: EXIT.CONFLICT,
  PlanLimitExceeded: EXIT.CONFLICT,
  RateLimited: EXIT.CONFLICT,
  ValidationError: EXIT.USAGE,
  NotFound: EXIT.USAGE,
  ProviderUnavailable: EXIT.NETWORK,
  ApprovalExpired: EXIT.TIMEOUT,
};

export function exitCodeFor(e: unknown): number {
  if (e instanceof CliError) return e.exitCode;
  if (isHenneseyError(e)) return BY_HENNESEY_CODE[e.code] ?? EXIT.FAILED;
  const msg = (e as Error)?.message ?? '';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|ETIMEDOUT|network/i.test(msg)) return EXIT.NETWORK;
  return EXIT.FAILED;
}

export function errorJson(e: unknown): Record<string, unknown> {
  if (isHenneseyError(e)) return { code: e.code, message: e.message, why: e.why, fix: e.fix, retry_safe: e.retrySafe, docs_url: e.docsUrl, details: e.details };
  if (e instanceof CliError) return { code: e.code, message: e.message, why: e.message, fix: e.fix ?? '', retry_safe: e.exitCode === EXIT.NETWORK || e.exitCode === EXIT.TIMEOUT, docs_url: 'https://hennesey-udsr.vercel.app/docs/cli#exit-codes' };
  const msg = (e as Error)?.message ?? String(e);
  const net = exitCodeFor(e) === EXIT.NETWORK;
  return {
    code: net ? 'ProviderUnavailable' : 'CliError',
    message: msg,
    why: net ? 'The control plane could not be reached.' : msg,
    fix: net ? 'Check HENNESEY_URL and your network, or start a local control plane with `npx @hennesey/cli dev`. Then run `npx @hennesey/cli doctor --json`.' : 'Run `npx @hennesey/cli doctor --json` for a diagnosis.',
    retry_safe: net,
    docs_url: 'https://hennesey-udsr.vercel.app/docs/cli#exit-codes',
  };
}

export function printJson(command: string, payload: { ok: boolean; data: unknown } | { ok: false; error: unknown }): void {
  process.stdout.write(`${JSON.stringify({ schema: CLI_SCHEMA, command, ...payload })}\n`);
}
