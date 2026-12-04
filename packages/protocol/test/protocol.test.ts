import { describe, expect, it } from 'vitest';
import { generate, stale } from '../scripts/build.js';

describe('@hennesey/protocol', () => {
  it('the committed files match the code that serves the protocol', () => {
    expect(stale()).toEqual([]);
  });

  it('marks hosted-only routes, and covers the core protocol routes', () => {
    const api = JSON.parse(generate()['openapi.json']);
    expect(api.info.license.name).toBe('Apache-2.0');
    for (const p of ['/v1/leases', '/v1/journal', '/v1/approvals/{id}/approve', '/v1/workspaces/{ws}/files']) expect(api.paths[p], p).toBeTruthy();
    expect(api.paths['/v1/audit'].get.description).toMatch(/Hosted service only/);
    expect(api.components.schemas.Error.properties.error.properties.code.enum).toContain('HostedOnly');
  });
});
