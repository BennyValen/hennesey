// LangGraph verification worker: a real LangGraph StateGraph (agent node + ToolNode), its model a
// scripted chat model built on LangChain's own FakeStreamingChatModel (no API calls, no cost). Both
// tools go through Hennesey (langChainTool): the lease, the journal, a real sandbox.
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { FakeStreamingChatModel } from '@langchain/core/utils/testing';
import { END, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { langChainTool } from '../../../src/index.js';
import { FILE, FINAL, fileKey, finish, invoiceKey, ORDER, PROMPT, sendInvoiceTool, startOrResume, writeFileTool } from './common.js';

/** Scripted model: answer N is the reply after N tool results (the same script on every worker). */
class ScriptedChatModel extends FakeStreamingChatModel {
  override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const turn = messages.filter((m) => m.getType() === 'tool').length;
    const message = this.responses[Math.min(turn, this.responses.length - 1)];
    return { generations: [{ message, text: typeof message.content === 'string' ? message.content : '' }] };
  }
}

const run = await startOrResume();
const model = new ScriptedChatModel({
  responses: [
    new AIMessage({ content: '', tool_calls: [{ id: 'call_1', name: 'write_file', args: FILE, type: 'tool_call' }] }),
    new AIMessage({ content: '', tool_calls: [{ id: 'call_2', name: 'send_invoice', args: ORDER, type: 'tool_call' }] }),
    new AIMessage(FINAL),
  ],
});

const tools = [
  tool(langChainTool(run, 'write_file', writeFileTool(run), { idempotencyKey: (i: { name: string }) => fileKey(run, i.name) }), {
    name: 'write_file',
    description: 'Write a file into the sandbox',
    schema: z.object({ name: z.string(), content: z.string() }),
  }),
  tool(langChainTool(run, 'send_invoice', sendInvoiceTool(run), { idempotencyKey: (i: { orderId: string }) => invoiceKey(run, i.orderId), effectType: 'invoice', irreversible: true }), {
    name: 'send_invoice',
    description: 'Send the invoice for an order',
    schema: z.object({ orderId: z.string(), amount: z.number() }),
  }),
];

const graph = new StateGraph(MessagesAnnotation)
  .addNode('agent', async (state) => ({ messages: [await model.invoke(state.messages)] }))
  .addNode('tools', new ToolNode(tools))
  .addEdge(START, 'agent')
  .addConditionalEdges('agent', toolsCondition, ['tools', END])
  .addEdge('tools', 'agent')
  .compile();

const out = await graph.invoke({ messages: [new HumanMessage(PROMPT)] }, { recursionLimit: 10 });
const last = out.messages[out.messages.length - 1];
await finish(run, typeof last.content === 'string' ? last.content : JSON.stringify(last.content));
