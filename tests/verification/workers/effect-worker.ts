// Verification worker: writes a report into the REAL sandbox through the intent journal, then dies
// (SIGKILL) after the write happened but before its outcome is recorded. Each real execution
// appends a line to LEDGER on the host, so the suite can count how often it ran.
import { appendFileSync } from 'node:fs';
import { crash, enc, env, FAST_LEASE, say, sha256Hex, workerClient } from '../../failure-injection/workers/common.js';

const hn = workerClient();
const run = await hn.startRun({ runId: env('RUN_ID'), lease: FAST_LEASE });
say(`RUN_STARTED ${run.id} ${run.sandbox.id}`);
const path = `${run.workspacePath}/report.txt`;
const content = 'quarterly numbers';
run.faults.afterExecute = () => {
  say('EXECUTED_NOW_CRASHING');
  crash();
};
await run.effect(
  'send-report',
  { path, sandbox_path: path, sha256: sha256Hex(enc(content)) },
  async () => {
    appendFileSync(env('LEDGER'), 'send-report\n');
    await run.adapter.writeFile(run.sandbox.id, path, content);
    return { path };
  },
  { idempotencyKey: `${run.id}:send-report`, effectType: 'fs.write' },
);
say('UNREACHABLE');
