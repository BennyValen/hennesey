/**
 * Baseline: Temporal alone (no Hennesey). A real Temporal worker process; the harness starts the
 * workflow and kills or freezes workers. Env: TEMPORAL_ADDRESS, TASK_QUEUE, plus the common ones.
 */
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import * as activities from './activities.js';
import { env, say } from '../common.js';

const connection = await NativeConnection.connect({ address: env('TEMPORAL_ADDRESS') });
// The harness bundles the workflow once (WORKFLOW_BUNDLE) so each worker starts in about a second.
const bundle = process.env.WORKFLOW_BUNDLE;
const worker = await Worker.create({
  connection,
  namespace: 'default',
  taskQueue: env('TASK_QUEUE'),
  ...(bundle ? { workflowBundle: { codePath: bundle } } : { workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)) }),
  activities,
});
say('READY');
await worker.run();
