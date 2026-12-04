// Scenario 6 worker: takes a write lock on src/** and dies in the middle of a write.
import { crash, env, FAST_LEASE, say, workerClient } from './common.js';

const hn = workerClient();
const run = await hn.startRun({ runId: env('RUN_ID'), lease: FAST_LEASE });
const ws = run.workspace(env('WORKSPACE_ID'), { agentId: 'agent-a' });
await ws.lock('src/**', 'write');
say('LOCKED');
await ws.write('src/ok.ts', 'export const ok = true;\n');
say('FIRST_WRITE_DONE');
run.faults.afterExecute = (entry) => {
  if (entry.effect_type === 'fs.write') {
    say('MID_WRITE_CRASH');
    crash();
  }
};
await ws.write('src/half-done.ts', 'export const x = 1; // incomplete');
say('UNREACHABLE');
