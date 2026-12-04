// The 5-minute quickstart agent. Run `pnpm hennesey dev` in one terminal, then `pnpm example` in another.
import { Hennesey } from 'hennesey';

const hn = new Hennesey(); // local mode by default (http://127.0.0.1:7070); set HENNESEY_URL for cloud mode
const run = await hn.startRun(); // creates a local sandbox and takes a durable lease on it
console.log(`run ${run.id} holds lease ${run.lease.lease_id} on sandbox ${run.sandbox.provider}/${run.sandbox.id}`);

// A journaled file write: if this worker dies mid-write, the next worker checks the file's hash.
await run.writeFile('hello.txt', 'hello from my agent\n', { idempotencyKey: `${run.id}:hello` });

// Any external side effect goes through the intent journal. The idempotency key makes repeats safe:
// calling this again with the same key returns the recorded result instead of sending twice.
const email = await run.effect(
  'send-welcome-email',
  { to: 'ada@example.com' },
  async () => ({ messageId: `msg_${Date.now()}` }), // your real email call goes here
  { idempotencyKey: `${run.id}:welcome-email`, irreversible: true },
);
const again = await run.effect('send-welcome-email', { to: 'ada@example.com' }, async () => { throw new Error('not called'); }, {
  idempotencyKey: `${run.id}:welcome-email`,
});
console.log(`email sent once: ${email.messageId === again.messageId}`);

// A checkpoint stores a portable snapshot of the workspace plus the journal position.
await run.checkpoint('after-email');

console.table((await hn.journal(run.id)).map((e) => ({ effect: e.name, state: e.state, key: e.idempotency_key })));
await run.complete();
console.log(`done. Inspect it with: pnpm hennesey journal ${run.id}`);
