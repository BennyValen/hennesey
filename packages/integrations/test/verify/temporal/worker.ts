// A real Temporal worker process (killed for real by the suite). Connects to the dev server, or to
// Temporal Cloud when TEMPORAL_API_KEY is set (TLS + API key).
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import * as activities from './activities.js';

const apiKey = process.env.TEMPORAL_API_KEY || undefined;
const connection = await NativeConnection.connect({ address: process.env.TEMPORAL_ADDRESS!, tls: Boolean(apiKey), apiKey });
const worker = await Worker.create({
  connection,
  namespace: process.env.TEMPORAL_NAMESPACE || 'default',
  taskQueue: process.env.TASK_QUEUE!,
  workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)),
  activities,
});
process.stdout.write('WORKER_READY\n');
await worker.run();
