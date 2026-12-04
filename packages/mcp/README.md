# @hennesey/mcp

MCP server for [Hennesey](https://hennesey-udsr.vercel.app). It lets Claude Code, Cursor or Codex read your runs, leases and side effects whose outcome is unknown. It is read-only by default. With `HENNESEY_MCP_SCOPE=propose` it can also propose resolutions, which a human approves before anything changes.

```bash
claude mcp add hennesey --env HENNESEY_URL=https://hennesey-udsr.vercel.app --env HENNESEY_API_KEY=$HENNESEY_API_KEY -- npx -y @hennesey/mcp
```

Tools: `list_runs`, `get_run`, `list_unknown_outcomes`, `explain_run`, `get_lease`, and `propose_resolution` (opt-in; it only creates a pending approval). Full docs: https://hennesey-udsr.vercel.app/docs/mcp

License: Apache-2.0
