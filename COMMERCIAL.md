# Commercial use

Everything in this repository is Apache-2.0. You may use it, change it and ship it in commercial products without asking us or paying us. The license is the whole agreement; this page only explains what else exists.

## What is open source, and what is the hosted service

**Open source (this repository):** the TypeScript and Python SDKs, the CLI, the protocol specification and its OpenAPI and JSON Schemas, the local development server, the sandbox adapter interface and reference adapters, the framework integrations, the MCP server, the failure-injection suite, and the documentation source.

**Hosted control plane (a paid service, not in this repository):** the multi-tenant control plane on managed Postgres, the dashboard, organizations and teams, sign-in, usage metering and billing, approver identities with quorum, escalation, one-click links and webhooks, the audit log, and operations. Its plans are on the [pricing page](https://hennesey-udsr.vercel.app/pricing): a free plan, and paid plans for teams.

The SDKs work the same against both. The local server is meant for development and tests, not for running a team's production agents.

## Talk to us

If you want to run Hennesey for a team, need something the hosted service does not do yet, or want support, write to us through the [contact page](https://hennesey-udsr.vercel.app/contact). We read every message.

We do not offer a self-hosted license of the hosted control plane today. If you need one, tell us why on the contact page; it helps us decide.
