#!/usr/bin/env node
/**
 * hennesey-mcp: stdio MCP server. Configure with environment variables:
 *   HENNESEY_URL       control plane (default http://127.0.0.1:7070, i.e. `hennesey dev`)
 *   HENNESEY_API_KEY   project API key (never put it in the agent's prompt)
 *   HENNESEY_MCP_SCOPE read (default) | propose (adds propose_resolution: pending approvals only)
 */
import { createMcpServer, serveStdio } from './index.js';

const url = process.env.HENNESEY_URL ?? 'http://127.0.0.1:7070';
const apiKey = process.env.HENNESEY_API_KEY ?? (/127\.0\.0\.1|localhost/.test(url) ? 'hk_local_dev_key_not_secret' : '');
if (!apiKey) {
  process.stderr.write('hennesey-mcp: set HENNESEY_API_KEY (a project API key) in the MCP server environment.\n');
  process.exit(3);
}
const scope = process.env.HENNESEY_MCP_SCOPE === 'propose' ? 'propose' : 'read';
process.stderr.write(`hennesey-mcp: ${url} (${scope === 'read' ? 'read-only' : 'read + propose'})\n`);
serveStdio(createMcpServer({ url, apiKey, scope }));
