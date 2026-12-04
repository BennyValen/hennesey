// Scenario 9 worker: requests a durable approval, then waits (and gets killed while waiting).
import { env, FAST_LEASE, say, workerClient } from './common.js';

const hn = workerClient();
const run = await hn.startRun({ runId: env('RUN_ID'), lease: FAST_LEASE });
const handle = await run.requestApproval('deploy.production', { version: '1.4.2' }, { requestKey: 'deploy-1', watch: false });
say(`WAITING ${handle.id}`);
await handle.wait();
say('UNREACHABLE');
