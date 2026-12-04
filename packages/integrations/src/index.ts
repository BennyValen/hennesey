/**
 * @hennesey/integrations — make agent-framework tool calls durable.
 *
 * Every tool call with an external effect is routed through `run.effect` (intent
 * journal: intent -> execute -> outcome), optionally behind a human-approval policy.
 *
 *   // OpenAI Agents SDK (@openai/agents)
 *   const sendInvoice = tool(openAIAgentsTool(run, { name: 'send_invoice', parameters, execute }, {
 *     idempotencyKey: (input) => `invoice:${input.orderId}`,
 *   }));
 *
 *   // LangGraph / LangChain (@langchain/core/tools)
 *   const search = tool(langChainTool(run, 'search', async ({ q }) => ...), { name: 'search', schema });
 */
import { canonicalJSON, sha256Hex } from '@hennesey/core';
import type { JournalEntry, Run } from 'hennesey';

export interface JournaledToolOptions<I, O> {
  /** Same key = same effect: a repeated call returns the recorded result instead of running again. */
  idempotencyKey?: (input: I) => string | undefined;
  /** Inverse action used if a policy denial (or explicit compensate) rolls the run back. */
  compensate?: (entry: JournalEntry, outcome: O) => Promise<void> | void;
  /** Cannot be undone (email sent, payment made): flagged in the audit trail. */
  irreversible?: boolean;
  /** Reconciler selector after a crash (fs.write | fs.delete | http | generic | custom). */
  effectType?: string;
  /** Require a human approval (policy action name) before the tool runs. */
  requireApproval?: string | ((input: I) => string | null | undefined);
  /** Pure reads: skip the journal (still refuses to run if the lease was lost). */
  readOnly?: boolean;
}

type RunRef = Run | (() => Run);
const resolve = (r: RunRef): Run => (typeof r === 'function' ? r() : r);

/** Wrap any tool function so each call goes through the Hennesey intent journal. */
export function journaled<I, O, R extends unknown[]>(run: RunRef, name: string, execute: (input: I, ...rest: R) => Promise<O> | O, o: JournaledToolOptions<I, O> = {}) {
  return async (input: I, ...rest: R): Promise<O> => {
    const r = resolve(run);
    if (o.readOnly) {
      r.assertActive();
      return execute(input, ...rest);
    }
    const key = o.idempotencyKey?.(input);
    let approvalId: string | undefined;
    const action = typeof o.requireApproval === 'function' ? o.requireApproval(input) : o.requireApproval;
    if (action) {
      const grant = await r.requireApproval(action, { tool: name, input }, { requestKey: `${action}:${key ?? sha256Hex(canonicalJSON(input ?? null)).slice(0, 16)}` });
      approvalId = grant.approvalId ?? undefined;
    }
    return r.effect<O>(`tool:${name}`, input ?? null, () => execute(input, ...rest), {
      idempotencyKey: key,
      compensate: o.compensate,
      irreversible: o.irreversible,
      effectType: o.effectType,
      approvalId,
    });
  };
}

/** OpenAI Agents SDK: wrap the options you pass to `tool({...})` from `@openai/agents`. */
export function openAIAgentsTool<T extends { name: string; execute: (input: any, ...rest: any[]) => any }>(run: RunRef, def: T, o: JournaledToolOptions<Parameters<T['execute']>[0], Awaited<ReturnType<T['execute']>>> = {}): T {
  return { ...def, execute: journaled(run, def.name, def.execute, o) };
}

/** Wrap a list of OpenAI Agents tool definitions with the same options (per-tool options via the map). */
export function openAIAgentsTools<T extends { name: string; execute: (input: any, ...rest: any[]) => any }>(run: RunRef, defs: T[], perTool: Record<string, JournaledToolOptions<any, any>> = {}): T[] {
  return defs.map((d) => openAIAgentsTool(run, d, perTool[d.name] ?? {}));
}

/** LangGraph / LangChain: wrap the function you pass to `tool(fn, { name, schema })` from `@langchain/core/tools`. */
export function langChainTool<I, O, R extends unknown[]>(run: RunRef, name: string, fn: (input: I, ...rest: R) => Promise<O> | O, o: JournaledToolOptions<I, O> = {}) {
  return journaled(run, name, fn, o);
}

/** Alias: LangGraph tools are LangChain tools. */
export const langGraphTool = langChainTool;
