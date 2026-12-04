// Scenario 1 worker: runs the 3-step job and hangs inside step 3 until it is killed.
import { env, FAST_LEASE, runJob, say, workerClient } from './common.js';

const hn = workerClient();
const run = await hn.startRun({ runId: env('RUN_ID'), lease: FAST_LEASE });
say(`RUN_STARTED ${run.id} ${run.sandbox.id}`);
await runJob(run, env('LEDGER'), { hangInStep3: true });
