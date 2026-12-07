// OpenAI Agents SDK verification worker: a real Agent run by the SDK's own Runner, with a scripted
// model plugged in through the SDK's Model interface (no API calls, no cost; tracing off). Both tools
// go through Hennesey (openAIAgentsTool): the lease, the journal, a real sandbox.
import { Agent, run as runAgent, setTracingDisabled, tool, Usage, type Model, type ModelRequest, type ModelResponse } from '@openai/agents';
import { z } from 'zod';
import { openAIAgentsTool } from '../../../src/index.js';
import { FILE, FINAL, fileKey, finish, invoiceKey, ORDER, PROMPT, sendInvoiceTool, startOrResume, writeFileTool } from './common.js';

setTracingDisabled(true);

/** Scripted model: reply N is the reply after N tool results (the same script on every worker). */
class ScriptedModel implements Model {
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const items = Array.isArray(request.input) ? request.input : [];
    const turn = items.filter((i) => (i as { type?: string }).type === 'function_call_result').length;
    const call = (callId: string, name: string, args: unknown) => ({ type: 'function_call' as const, callId, name, arguments: JSON.stringify(args), status: 'completed' as const });
    const output =
      turn === 0
        ? [call('call_1', 'write_file', FILE)]
        : turn === 1
          ? [call('call_2', 'send_invoice', ORDER)]
          : [{ type: 'message' as const, role: 'assistant' as const, status: 'completed' as const, content: [{ type: 'output_text' as const, text: FINAL }] }];
    return { usage: new Usage(), output, responseId: `scripted-${turn}` };
  }
  // eslint-disable-next-line require-yield
  async *getStreamedResponse(): AsyncIterable<never> {
    throw new Error('the scripted model does not stream');
  }
}

const run = await startOrResume();
const agent = new Agent({
  name: 'Billing agent',
  instructions: 'Write the invoice file, then send the invoice.',
  model: new ScriptedModel(),
  tools: [
    tool(
      openAIAgentsTool(
        run,
        { name: 'write_file', description: 'Write a file into the sandbox', parameters: z.object({ name: z.string(), content: z.string() }), execute: writeFileTool(run) },
        { idempotencyKey: (i) => fileKey(run, i.name) },
      ),
    ),
    tool(
      openAIAgentsTool(
        run,
        { name: 'send_invoice', description: 'Send the invoice for an order', parameters: z.object({ orderId: z.string(), amount: z.number() }), execute: sendInvoiceTool(run) },
        { idempotencyKey: (i) => invoiceKey(run, i.orderId), effectType: 'invoice', irreversible: true },
      ),
    ),
  ],
});

const result = await runAgent(agent, PROMPT, { maxTurns: 6 });
await finish(run, String(result.finalOutput));
