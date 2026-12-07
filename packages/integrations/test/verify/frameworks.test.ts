/**
 * Verification: LangGraph and the OpenAI Agents SDK, each with a real sandbox (defaults: LangGraph +
 * E2B, OpenAI Agents SDK + Daytona; VERIFY_PAIR_LANGGRAPH / VERIFY_PAIR_OPENAI_AGENTS to change).
 * The framework's real runtime runs an agent with a scripted model (no model API, no cost). Its two
 * tools go through Hennesey. The worker process is killed (SIGKILL) inside the second tool call,
 * right after the invoice went out; a new worker process claims the lease and runs the same agent
 * again from the start.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey } from 'hennesey';
import { spawnWorker } from '../../../../tests/failure-injection/helpers.js';
import { fenceFrom, lateCall, log, meta, pairingFor, requested, sandboxBlocker, SANDBOXES, startPayments, sweepSandboxes } from '../../../../tests/verification/harness.js';

const SLOW = 600_000;
const FRAMEWORKS = [
  { id: 'langgraph' as const, name: 'LangGraph', worker: './frameworks/langgraph-worker.ts', runtime: 'LangGraph StateGraph + ToolNode (@langchain/langgraph), scripted model (LangChain FakeStreamingChatModel)' },
  { id: 'openai-agents' as const, name: 'OpenAI Agents SDK', worker: './frameworks/openai-worker.ts', runtime: 'OpenAI Agents SDK Runner (@openai/agents), scripted model (SDK Model interface)' },
];

for (const fw of FRAMEWORKS) {
  const pair = pairingFor(fw.id);
  const sandbox = SANDBOXES[pair];
  const WORKER = fileURLToPath(new URL(fw.worker, import.meta.url));

  describe.skipIf(!requested(fw.id))(`verify ${fw.id}`, () => {
    let cp: LocalControlPlane;
    let payments: Awaited<ReturnType<typeof startPayments>>;
    let blocked: string | null = null;
    const st: { late?: { status: number; code: string | null }; runId?: string; sandboxA?: string; done?: { final: string; file: string | null; sandboxId: string }; reconciled?: string[]; ledger?: string; created?: number } = {};

    beforeAll(async () => {
      blocked = await sandboxBlocker(pair);
      meta(fw.id, { pairing: `${fw.name} + ${sandbox.name}`, runtime: fw.runtime, model: 'scripted model', blocked });
      if (blocked) return log(fw.id, `blocked: ${blocked}`);
      cp = await startLocalControlPlane({ dataDir: null });
      payments = await startPayments();
    }, 120_000);

    afterAll(async () => {
      await sweepSandboxes(cp, fw.id);
      payments?.close();
      await cp?.close();
    }, SLOW);

    const need = (ctx: { skip: (note?: string) => void }) => {
      if (blocked) ctx.skip(`not run: ${blocked}`);
    };

    it(`kill-worker: the ${fw.name} worker is killed mid-tool-call; a new worker takes over the lease on the same sandbox and the agent finishes`, async (ctx) => {
      need(ctx);
      const ledger = join(mkdtempSync(join(tmpdir(), 'hennesey-ledger-')), 'ledger.txt');
      writeFileSync(ledger, '');
      const go = join(mkdtempSync(join(tmpdir(), 'hennesey-go-')), 'go');
      st.runId = `verify-${fw.id}-${Date.now()}`;
      const shared = { HENNESEY_URL: cp.url, HENNESEY_API_KEY: cp.apiKey, PROVIDER: sandbox.provider, PAYMENTS_URL: payments.url, LEDGER: ledger, RUN_ID: st.runId };
      const before = payments.created();
      const a = spawnWorker(WORKER, { ...shared, WORKER_ID: `${fw.id}-a`, CRASH: '1' });
      st.sandboxA = (await a.waitFor(/RUN \S+ sandbox=(\S+)/, SLOW))[1];
      log(fw.id, `worker a started the agent; lease on ${sandbox.name} sandbox ${st.sandboxA}`);
      await a.waitFor(/INVOICE_SENT_NOW_CRASHING/, SLOW);
      await a.exited;
      const fence = fenceFrom(a.lines);
      log(fw.id, 'worker a wrote the file, sent the invoice and was killed (SIGKILL) inside the send_invoice tool call');

      const b = spawnWorker(WORKER, { ...shared, WORKER_ID: `${fw.id}-b`, RESUME: '1', GO_FILE: go });
      const rec = await b.waitFor(/RECONCILED (.*)/, SLOW);
      st.reconciled = JSON.parse(rec[1]) as string[];
      await b.waitFor(/CLAIMED/, SLOW);
      log(fw.id, `worker b claimed the lease and reconciled: ${st.reconciled.join(', ') || 'nothing'}`);
      st.late = await lateCall(cp, fence, st.runId);
      log(fw.id, `late call with worker a's fence (version ${fence.version}): HTTP ${st.late.status} ${st.late.code}`);
      writeFileSync(go, 'go');
      const done = await b.waitFor(/DONE (.*)/, SLOW);
      st.done = JSON.parse(done[1]) as typeof st.done;
      await b.exited;
      st.ledger = ledger;
      st.created = payments.created() - before;
      log(fw.id, `worker b ran the agent again from the start; final answer "${st.done!.final}"; file read back from the sandbox`);
      expect(st.done!.final).toBe('Invoice o-77 written and sent.');
      expect(st.done!.sandboxId).toBe(st.sandboxA);
      expect(st.done!.file).toBe('invoice o-77: 4200');
    }, SLOW);

    it("stale-fence: a late call carrying the killed worker's fence is refused while the new worker holds the lease", (ctx) => {
      need(ctx);
      expect(st.late?.status).toBe(409);
      expect(st.late?.code).toBe('LeaseLost');
    });

    it('unknown-outcome: the invoice cut off by the crash is reconciled with the payment API', async (ctx) => {
      need(ctx);
      const entry = (await new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false }).journal(st.runId!)).find((e) => e.name === 'tool:send_invoice')!;
      log(fw.id, `tool:send_invoice journal entry: ${entry.state}, resolved by ${entry.resolved_by}`);
      expect(st.reconciled).toEqual(['happened']);
      expect(entry.state).toBe('confirmed');
      expect(entry.resolved_by).toBe('reconciler');
    });

    it('duplicate-effect: one invoice and one file write, although the agent ran its tools twice', (ctx) => {
      need(ctx);
      const lines = readFileSync(st.ledger!, 'utf8').split('\n');
      const writes = lines.filter((x) => x === 'write_file').length;
      const sends = lines.filter((x) => x === 'send_invoice').length;
      log(fw.id, `invoices created: ${st.created}; send_invoice executed ${sends} time(s); write_file executed ${writes} time(s)`);
      expect(st.created).toBe(1);
      expect(sends).toBe(1);
      expect(writes).toBe(1);
    });
  });
}
