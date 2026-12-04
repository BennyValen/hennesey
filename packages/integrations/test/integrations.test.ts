import { tool as langchainTool } from '@langchain/core/tools';
import { RunContext, tool as openaiTool } from '@openai/agents';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MockAdapter } from '@hennesey/adapters';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey, LeaseLost, type Run } from 'hennesey';
import { langChainTool, openAIAgentsTool } from '../src/index.js';

let cp: LocalControlPlane;
let hn: Hennesey;
let run: Run;
beforeAll(async () => {
  cp = await startLocalControlPlane({ dataDir: null });
  hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false, adapter: new MockAdapter(), pollIntervalMs: 50 });
  run = await hn.startRun({ lease: { ttlMs: 5000, heartbeatIntervalMs: 1000, transferGracePeriodMs: 5000 } });
});
afterAll(async () => {
  run?.stop();
  await cp?.close();
});

describe('OpenAI Agents SDK integration (real @openai/agents tool())', () => {
  it('journals tool calls and de-duplicates by idempotency key', async () => {
    let sent = 0;
    const sendInvoice = openaiTool(
      openAIAgentsTool(
        run,
        {
          name: 'send_invoice',
          description: 'Send an invoice to a customer',
          parameters: z.object({ orderId: z.string(), customer: z.string() }),
          execute: async ({ orderId, customer }: { orderId: string; customer: string }) => {
            sent++;
            return `invoice for ${orderId} sent to ${customer}`;
          },
        },
        { idempotencyKey: (i) => `invoice:${i.orderId}`, irreversible: true },
      ),
    );
    const ctx = new RunContext({});
    const first = await sendInvoice.invoke(ctx, JSON.stringify({ orderId: 'o-1', customer: 'acme' }));
    const second = await sendInvoice.invoke(ctx, JSON.stringify({ orderId: 'o-1', customer: 'acme' }));
    expect(first).toBe('invoice for o-1 sent to acme');
    expect(second).toBe(first);
    expect(sent).toBe(1);
    const entry = (await hn.journal(run.id)).find((e) => e.name === 'tool:send_invoice')!;
    expect(entry).toMatchObject({ state: 'confirmed', idempotency_key: 'invoice:o-1', irreversible: true });
  });

  it('can require a human approval before the tool runs', async () => {
    await hn.syncPolicies([{ action: 'payment.refund', approvers: ['alice'], quorum: 1 }], { alice: {} });
    const refund = openaiTool(
      openAIAgentsTool(
        run,
        { name: 'refund', description: 'Refund', parameters: z.object({ amount: z.number() }), execute: async ({ amount }: { amount: number }) => `refunded ${amount}` },
        { requireApproval: 'payment.refund', idempotencyKey: (i) => `refund:${i.amount}` },
      ),
    );
    const pending = refund.invoke(new RunContext({}), JSON.stringify({ amount: 12 }));
    let approval;
    for (let i = 0; i < 50 && !approval; i++) {
      approval = (await hn.listApprovals({ state: 'pending', runId: run.id })).find((a) => a.action === 'payment.refund');
      if (!approval) await new Promise((r) => setTimeout(r, 50));
    }
    await hn.approve(approval!.approval_id, cp.apiKey); // the local approver
    expect(await pending).toBe('refunded 12');
    expect((await hn.journal(run.id)).find((e) => e.name === 'tool:refund')!.approval_id).toBe(approval!.approval_id);
  });
});

describe('LangGraph / LangChain integration (real @langchain/core tool())', () => {
  it('journals tool calls made through tool.invoke', async () => {
    const search = langchainTool(langChainTool(run, 'web_search', async ({ q }: { q: string }) => `results for ${q}`, { idempotencyKey: (i) => `search:${i.q}` }), {
      name: 'web_search',
      description: 'Search the web',
      schema: z.object({ q: z.string() }),
    });
    expect(await search.invoke({ q: 'durable agents' })).toBe('results for durable agents');
    expect((await hn.journal(run.id)).find((e) => e.name === 'tool:web_search')!.state).toBe('confirmed');
  });

  it('refuses to run tools after the lease is lost', async () => {
    const other = await hn.startRun({ lease: { ttlMs: 600, heartbeatIntervalMs: 200, transferGracePeriodMs: 5000 } });
    other.__freezeForTest();
    await new Promise((r) => setTimeout(r, 800));
    await new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false, adapter: new MockAdapter(), workerId: 'rescuer' }).resumeRun(other.id, { restore: 'none' }).then((r) => r.stop());
    other.__thawForTest();
    const t = langchainTool(langChainTool(other, 'write', async () => 'nope'), { name: 'write', description: 'x', schema: z.object({}) });
    await expect(t.invoke({})).rejects.toBeInstanceOf(LeaseLost);
  });
});
