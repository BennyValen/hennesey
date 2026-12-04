/** Errors agents can act on: every code has why / fix / retry_safe / docs_url, and the shape is stable. */
import { describe, expect, it } from 'vitest';
import { ERROR_CATALOG, errorCatalogMarkdown, errorDocsUrl, errorFromJSON, HenneseyError, LeaseLost, OutcomeUnknown, RateLimited, type ErrorCode } from '../src/index.js';

const CODES = Object.keys(ERROR_CATALOG) as ErrorCode[];

describe('error catalog', () => {
  it('covers every error code with a non-empty why and fix, and the HTTP status the server uses', () => {
    expect(CODES.length).toBeGreaterThanOrEqual(22);
    for (const code of CODES) {
      const info = ERROR_CATALOG[code];
      expect(info.why.length, code).toBeGreaterThan(20);
      expect(info.fix.length, code).toBeGreaterThan(20);
      expect(new HenneseyError(code, 'x').status, code).toBe(info.status);
    }
  });

  it('serializes { code, message, why, fix, retry_safe, docs_url, details } and survives a round trip', () => {
    const json = new LeaseLost('stale version', { current_version: 4 }).toJSON();
    expect(Object.keys(json.error).sort()).toEqual(['code', 'details', 'docs_url', 'fix', 'message', 'retry_safe', 'why']);
    expect(json.error.retry_safe).toBe(false);
    expect(json.error.docs_url).toBe(errorDocsUrl('LeaseLost'));
    expect(json.error.docs_url).toMatch(/\/docs\/errors#lease-lost$/);
    const back = errorFromJSON(JSON.parse(JSON.stringify(json)), 409);
    expect(back).toBeInstanceOf(LeaseLost);
    expect(back.fix).toBe(ERROR_CATALOG.LeaseLost.fix);
    expect(back.details).toEqual({ current_version: 4 });
  });

  it('marks only waiting-type errors as safe to retry', () => {
    expect(new RateLimited('slow').retrySafe).toBe(true);
    expect(new OutcomeUnknown('?').retrySafe).toBe(false);
    expect(CODES.filter((c) => ERROR_CATALOG[c].retry_safe).sort()).toEqual(['InternalError', 'LeaseConflict', 'LeaseNotClaimable', 'ProviderUnavailable', 'RateLimited', 'ResourceLocked']);
  });

  it('renders the public catalog page as markdown with one section per code', () => {
    const md = errorCatalogMarkdown();
    for (const code of CODES) expect(md).toContain(`## ${code}`);
    expect(md).not.toMatch(/exactly-once/i);
  });
});
